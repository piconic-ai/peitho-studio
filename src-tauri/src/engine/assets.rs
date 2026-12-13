//! Resolve explicit front-matter assets, deck-adjacent directories, then built-in defaults.

use std::path::{Path, PathBuf};

use peitho_core::highlight::Highlighter;
use peitho_core::{parse_layout, CssFile, Layouts};

use peitho_core::{AssetPath, ParsedFrontmatter};
use peitho_core::error::{BuildError, ErrorKind};
use super::pipeline::RenderError;
use super::builtin;
use super::default_highlighter;

/// `Highlighter` has no `Clone` impl, so a deck with no custom `syntaxes/`
/// borrows the one shared, lazily-built-once instance (`default_highlighter`)
/// instead of paying for another `Highlighter::defaults()` call (itself
/// cheap once warm, but not free — it re-clones the cached `SyntaxSet`).
pub enum DeckHighlighter {
    Shared(&'static Highlighter),
    Custom(Highlighter),
}

impl DeckHighlighter {
    pub fn get(&self) -> &Highlighter {
        match self {
            Self::Shared(h) => h,
            Self::Custom(h) => h,
        }
    }
}

pub struct ResolvedAssets {
    pub layouts: Layouts,
    pub css: Vec<CssFile>,
    pub highlighter: DeckHighlighter,
    pub fonts_source: Option<PathBuf>,
}

enum AssetSource {
    Explicit(PathBuf),
    DeckAdjacent(PathBuf),
    Builtin,
}

impl AssetSource {
    fn path(&self) -> Option<&Path> {
        match self {
            Self::Explicit(path) | Self::DeckAdjacent(path) => Some(path),
            Self::Builtin => None,
        }
    }

    fn files(&self, ext: &str) -> Result<Option<Vec<PathBuf>>, String> {
        let Some(path) = self.path() else { return Ok(None) };
        if path.is_file() {
            return Ok(Some(vec![path.to_owned()]));
        }
        let files = collect_files(path, ext)?;
        if files.is_empty() && matches!(self, Self::Explicit(_)) {
            return Err(format!("no *.{ext} files in {}", path.display()));
        }
        Ok(Some(files))
    }
}

fn asset_source(dir: &Path, fm: &ParsedFrontmatter, key: &str, value: Option<&AssetPath>) -> Result<AssetSource, BuildError> {
    if let Some(value) = value {
        let path = dir.join(value.as_path());
        let exists = path.try_exists().map_err(|err| BuildError::new(ErrorKind::Parse, fm.key_line(key),
            format!("{key} path could not be checked: {} ({err})", path.display()),
            format!("check filesystem permissions for the {key}: value in the frontmatter")))?;
        if !exists {
            return Err(BuildError::new(ErrorKind::Parse, fm.key_line(key),
                format!("{key} path does not exist: {}", path.display()),
                format!("check the {key}: value in the frontmatter, or remove the key to use deck-adjacent {key}/")));
        }
        return Ok(AssetSource::Explicit(path));
    }
    let path = dir.join(key);
    Ok(if path.is_dir() { AssetSource::DeckAdjacent(path) } else { AssetSource::Builtin })
}

fn collect_files(dir: &Path, ext: &str) -> Result<Vec<PathBuf>, String> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(|err| format!("failed to read {}: {err}", dir.display()))?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && path.extension().and_then(|e| e.to_str()) == Some(ext))
        .collect();
    files.sort();
    Ok(files)
}

fn load_layouts(source: AssetSource) -> Result<Layouts, String> {
    let layouts = if let Some(files) = source.files("html")? {
        let mut layouts = Vec::new();
        for file in files {
            let name = file
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("layout")
                .to_string();
            let html = std::fs::read_to_string(&file).map_err(|err| err.to_string())?;
            layouts.push(parse_layout(&name, &html).map_err(|err| err.to_string())?);
        }
        Layouts::new(layouts).map_err(|err| err.to_string())?
    } else {
        let layout = parse_layout("title-body-code", builtin::LAYOUT_HTML).map_err(|err| err.to_string())?;
        Layouts::new(vec![layout]).map_err(|err| err.to_string())?
    };

    Ok(layouts)
}

fn load_css(source: AssetSource) -> Result<Vec<CssFile>, String> {
    let css = if let Some(paths) = source.files("css")? {
        let mut files = Vec::new();
        for file in paths {
            let name = file
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| file.display().to_string());
            files.push(CssFile { name, content: std::fs::read_to_string(&file).map_err(|err| err.to_string())? });
        }
        files
    } else {
        vec![CssFile { name: "base.css (built-in)".to_string(), content: builtin::BASE_CSS.to_string() }]
    };

    Ok(css)
}

/// Refuses a layout write when the front matter points `layouts:` or `css:`
/// elsewhere: Studio writes into the deck-adjacent `layouts/` and `css/`,
/// which an explicit path overrides, so the new files would never be read.
pub fn refuse_explicit_layout_write(source: &str) -> Result<(), String> {
    let fm = peitho_core::parse_frontmatter(source).map_err(|err| err.to_string())?;
    let settings = fm.settings();
    match (settings.layouts(), settings.css()) {
        (None, None) => Ok(()),
        _ => Err("this deck's front matter sets layouts: or css: to another folder, and Peitho Studio can't edit layouts there yet; edit those files directly, or remove the key to use the deck's own layouts/ and css/".to_string()),
    }
}

pub fn resolve(deck_dir: &Path, fm: &ParsedFrontmatter) -> Result<ResolvedAssets, RenderError> {
    let settings = fm.settings();
    let source = |key, value| asset_source(deck_dir, fm, key, value);
    let layouts = source("layouts", settings.layouts())?;
    let css = source("css", settings.css())?;
    let syntaxes = source("syntaxes", settings.syntaxes())?;
    let fonts = source("fonts", settings.fonts())?;
    let layouts = load_layouts(layouts)?;
    let css = load_css(css)?;
    let highlighter = match syntaxes.files("sublime-syntax")? {
        Some(files) => DeckHighlighter::Custom(Highlighter::with_user_files(&files)?),
        None => DeckHighlighter::Shared(default_highlighter()),
    };
    if let AssetSource::Explicit(path) = &fonts {
        if path.is_symlink() || !(path.is_dir() || path.is_file()) {
            return Err(format!("unsupported fonts: source {}", path.display()).into());
        }
    }
    Ok(ResolvedAssets { layouts, css, highlighter, fonts_source: fonts.path().map(Path::to_owned) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{layout_preview, pipeline};
    use std::fs;

    fn settings(key_values: &str) -> ParsedFrontmatter {
        peitho_core::parse_frontmatter(&format!("---\n{key_values}\n---\n# Intro\n")).unwrap()
    }

    #[test]
    fn css_defaults_to_builtin_then_uses_adjacent_files_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let fm = peitho_core::parse_frontmatter("").unwrap();
        assert_eq!(resolve(dir.path(), &fm).unwrap().css[0].content, builtin::BASE_CSS);
        let css = dir.path().join("css");
        fs::create_dir(&css).unwrap();
        assert!(resolve(dir.path(), &fm).unwrap().css.is_empty());
        for name in ["b.css", "z.txt", "a.css"] {
            fs::write(css.join(name), name).unwrap();
        }
        let files = resolve(dir.path(), &fm).unwrap().css;
        assert_eq!(files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["a.css", "b.css"]);
    }

    #[test]
    fn absolute_css_file_wins_over_adjacent_css_regardless_of_extension() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("css")).unwrap();
        let file = dir.path().join("theme.txt");
        let rule = ".peitho-slide { background: #eef5ff; }";
        fs::write(&file, rule).unwrap();
        let source = format!("---\ncss: {}\n---\n# Intro\n", file.display());
        let output = pipeline::render_source(&dir.path().join("deck.md"), &source).unwrap();
        assert!(output.css.contains(rule));
        assert!(!output.css.contains("theme-fonts/Inter-Regular.woff2"));
    }

    #[test]
    fn missing_paths_preserve_key_line_and_help() {
        let dir = tempfile::tempdir().unwrap();
        for key in ["css", "layouts", "syntaxes", "fonts"] {
            fs::create_dir(dir.path().join(key)).unwrap();
            let fm = settings(&format!("lang: ja\n{key}: absent"));
            let err = resolve(dir.path(), &fm).err().unwrap().into_payload();
            assert_eq!(err.kind, "Parse");
            assert_eq!(err.line, Some(3));
            assert!(err.message.contains(&format!("{key} path does not exist:")));
            assert!(err.help.contains(&format!("deck-adjacent {key}/")));
        }
    }

    #[test]
    fn explicit_dot_directory_requires_matching_files_and_empty_path_is_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let fm = settings("css: .");
        let err = resolve(dir.path(), &fm).err().unwrap().to_string();
        assert!(err.contains("no *.css files"));
        fs::write(dir.path().join("deck.css"), "/* local */").unwrap();
        assert_eq!(resolve(dir.path(), &fm).unwrap().css[0].name, "deck.css");
        assert!(peitho_core::parse_frontmatter("---\ncss: ''\n---\n# Intro").is_err());
    }

    #[test]
    fn layout_writes_are_refused_only_when_front_matter_moves_layouts_or_css() {
        for key in ["layouts", "css"] {
            let source = format!("---\n{key}: ../shared\n---\n# Intro\n");
            let err = refuse_explicit_layout_write(&source).unwrap_err();
            assert!(err.contains("layouts: or css:"), "{err}");
        }
        for source in ["# Intro\n", "---\nlang: ja\nsyntaxes: ../s\nfonts: ../f\n---\n# Intro\n"] {
            assert!(refuse_explicit_layout_write(source).is_ok(), "{source}");
        }
        assert!(refuse_explicit_layout_write("---\ncss: ''\n---\n# Intro\n").is_err());
    }

    #[test]
    fn add_image_layout_writes_nothing_for_an_explicit_layouts_folder() {
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir(&shared).unwrap();
        fs::write(shared.join("title-body-code.html"), builtin::LAYOUT_HTML).unwrap();
        let path = dir.path().join("deck.md");
        let source = "---\nlayouts: shared\n---\n# Intro\n";
        let err = crate::engine::image_layout::add_image_layout(&path, source, 0).unwrap_err();
        assert!(err.contains("can't edit layouts there yet"), "{err}");
        assert!(!dir.path().join("layouts").exists() && !dir.path().join("css").exists());
    }

    #[test]
    fn deck_and_picker_use_external_layout_theme_and_custom_grammar() {
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir(&shared).unwrap();
        fs::write(shared.join("conference.html"), builtin::LAYOUT_HTML).unwrap();
        fs::write(shared.join("theme.css"), ".peitho-slide { color: teal; }").unwrap();
        fs::write(shared.join("demo.sublime-syntax"), "name: Demo\nfile_extensions: [demo257]\nscope: source.demo\ncontexts:\n  main: []\n").unwrap();
        let path = dir.path().join("deck.md");
        let source = "---\nlayouts: shared\ncss: shared\nsyntaxes: shared\n---\n# Intro\n\n```demo257\ntest\n```\n";
        let parsed = pipeline::parse_source(&path, source).unwrap();
        let layout = parsed.assets.layouts.iter().next().unwrap();
        let preview = layout_preview::render_preview(&path, layout, &parsed.assets).unwrap();
        assert!(preview.fragments.contains_key(layout_preview::PREVIEW_KEY));
        assert!(preview.css.contains("color: teal"));
        let deck = pipeline::render_parsed(&path, parsed).unwrap();
        assert!(deck.slide_layouts.values().any(|name| name == "conference"));
    }
}
