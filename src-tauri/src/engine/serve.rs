//! Minimal in-process static server for what a rendered deck's HTML/CSS
//! references by relative URL: `peitho.css`, `theme-fonts/*`, `katex-fonts/*`
//! (only when the deck uses math), and `assets/<hash>-<name>` (resolved
//! images). Replaces fetching these from a `peitho preview` subprocess.
//!
//! The frontend renders slides into shadow roots, which have no
//! `<base href>` to resolve those relative URLs against, so it rewrites
//! them to absolute URLs under this server's base itself (see
//! `domain/slideCss.ts` and `domain/slideFragment.ts`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tiny_http::{Header, Response, Server};

use super::pipeline::RenderOutput;

pub struct AssetServer {
    pub base_url: String,
    state: Arc<Mutex<ServedState>>,
}

#[derive(Default)]
struct ServedState {
    css: String,
    has_math: bool,
    image_assets: HashMap<String, PathBuf>,
    /// Files only an unsaved layout draft names (the layout screen's live
    /// preview, `layout_files::preview_layout_draft`), by the same
    /// `assets/<hash>-<name>` path. Only ever added to, and looked up after
    /// `image_assets`: a draft can't replace or remove what the saved deck
    /// serves, and `update` (a deck render) leaves these alone, so a draft
    /// preview and a deck render running at once can't undo each other.
    /// The hash in the path is the file's own, so an entry never goes
    /// stale; the map lives as long as the deck window.
    draft_assets: HashMap<String, PathBuf>,
    fonts_source: Option<PathBuf>,
    /// Whether the deck's folder is trusted: only then are fonts from a
    /// `fonts:` source outside the deck served (see `local_font`).
    fonts_trusted: bool,
    deck_dir: PathBuf,
}

impl ServedState {
    /// Adds `assets` to the draft assets, skipping a path the saved deck
    /// already serves.
    fn add_draft_assets(&mut self, assets: &HashMap<String, PathBuf>) {
        for (path, source) in assets {
            if !self.image_assets.contains_key(path) {
                self.draft_assets.insert(path.clone(), source.clone());
            }
        }
    }

    /// The file served at `path` (`assets/<hash>-<name>`): the saved
    /// deck's, else a draft's.
    fn asset_source(&self, path: &str) -> Option<&PathBuf> {
        self.image_assets.get(path).or_else(|| self.draft_assets.get(path))
    }

    fn local_font(&self, name: &str) -> Result<(Vec<u8>, &'static str), u16> {
        if name.contains("..") || !is_font_file_name(name) {
            return Err(404);
        }
        let source = self.fonts_source.as_ref().ok_or(404u16)?;
        // A source outside the deck is outside what opening it approved.
        if !self.fonts_trusted && !self.is_inside_deck(source) {
            return Err(404);
        }
        let path = if source.is_dir() {
            // `join` would replace the directory with an absolute name.
            if std::path::Path::new(name).is_absolute() { return Err(404); }
            if self.is_inside_deck(source) {
                source.join(name)
            } else {
                // A `fonts:` folder outside the deck serves only what really
                // lies inside it, symlinks resolved.
                let root = source.canonicalize().map_err(|_| 404u16)?;
                let path = root.join(name).canonicalize().map_err(|_| 404u16)?;
                if !path.starts_with(&root) { return Err(404); }
                path
            }
        } else if source.file_name() == Some(std::ffi::OsStr::new(name)) {
            source.clone()
        } else {
            return Err(404);
        };
        let bytes = std::fs::read(path).map_err(|_| 404u16)?;
        Ok((bytes, font_content_type(name)))
    }

    fn is_inside_deck(&self, path: &std::path::Path) -> bool {
        match (path.canonicalize(), self.deck_dir.canonicalize()) {
            (Ok(path), Ok(deck)) => path.starts_with(deck),
            _ => false,
        }
    }

    fn deck_asset(&self, path: &str, name: &str) -> Result<(Vec<u8>, &'static str), u16> {
        // Keyed by the full `assets/<hash>-<name>` dist path (see
        // `RenderOutput::image_assets`), not by `name` alone. A missing
        // resolved file must not fall through to a same-named deck file.
        if let Some(source) = self.asset_source(path) {
            let bytes = std::fs::read(source).map_err(|_| 404u16)?;
            return Ok((bytes, asset_content_type(name)));
        }
        // Fall back to the deck's assets/ directory for files such as a
        // chunk imported relatively by a layout's hashed module script.
        // Canonicalization permits paths and symlinks within the deck,
        // while rejecting ones that escape it (as DraftImageResolver does).
        if self.deck_dir.as_os_str().is_empty() {
            return Err(404);
        }
        let deck_abs = std::fs::canonicalize(&self.deck_dir).map_err(|_| 404u16)?;
        let candidate_abs = std::fs::canonicalize(deck_abs.join("assets").join(name)).map_err(|_| 404u16)?;
        if !candidate_abs.starts_with(&deck_abs) {
            return Err(404);
        }
        let bytes = std::fs::read(candidate_abs).map_err(|_| 404u16)?;
        Ok((bytes, asset_content_type(name)))
    }
}

impl AssetServer {
    pub fn start() -> std::io::Result<Self> {
        let server = Server::http("127.0.0.1:0")
            .map_err(|err| std::io::Error::other(format!("failed to bind asset server: {err}")))?;
        let port = match server.server_addr() {
            tiny_http::ListenAddr::IP(addr) => addr.port(),
            #[allow(unreachable_patterns)]
            _ => return Err(std::io::Error::other("unexpected listen address kind")),
        };
        let base_url = format!("http://127.0.0.1:{port}/");

        let state = Arc::new(Mutex::new(ServedState::default()));
        let worker_state = state.clone();
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                let response = respond(&worker_state, request.url());
                // The frontend (http://localhost:3003 in dev, a Tauri
                // asset: origin in prod) and this server (its own random
                // 127.0.0.1 port) are always different origins, so every
                // response needs CORS allowed on it — not just images/CSS,
                // which the browser never gate-keeps on Access-Control-
                // Allow-Origin for plain display, but a `<script
                // type="module" src="...">` load does: without this
                // header present, the module is refused outright instead
                // of executing (confirmed on-device — a layout's own
                // <script type="module" src="assets/...">` 200'd but
                // still never ran, until this was added). `*` is safe: no
                // credentials/cookies flow through this server, and it
                // only ever serves the currently-open deck's own public
                // assets.
                let cors_header = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..])
                    .expect("static CORS header is valid ASCII");
                let accept_ranges_header = Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..])
                    .expect("static Accept-Ranges header is valid ASCII");
                let _ = match response {
                    Ok((bytes, content_type)) => {
                        let header = Header::from_bytes(&b"Content-Type"[..], content_type.as_bytes())
                            .expect("static content-type header is valid ASCII");
                        // WebKit's <video> (unlike Chromium's) refuses to
                        // initialize playback at all — confirmed on-device,
                        // `networkState` stuck at `NETWORK_NO_SOURCE` —
                        // against a server that never honors a Range
                        // request, always returning the whole body with a
                        // plain 200. A cover layout's `autoplay` looping
                        // clip depends on this.
                        let range = request
                            .headers()
                            .iter()
                            .find(|candidate| candidate.field.equiv("Range"))
                            .and_then(|candidate| parse_range_header(candidate.value.as_str(), bytes.len()));
                        match range {
                            Some((start, end)) => {
                                let total = bytes.len();
                                let content_range = Header::from_bytes(
                                    &b"Content-Range"[..],
                                    format!("bytes {start}-{end}/{total}").into_bytes(),
                                )
                                .expect("computed Content-Range header is valid ASCII");
                                let slice = bytes[start..=end].to_vec();
                                request.respond(
                                    Response::from_data(slice)
                                        .with_status_code(206)
                                        .with_header(header)
                                        .with_header(cors_header)
                                        .with_header(accept_ranges_header)
                                        .with_header(content_range),
                                )
                            }
                            None => request.respond(
                                Response::from_data(bytes)
                                    .with_header(header)
                                    .with_header(cors_header)
                                    .with_header(accept_ranges_header),
                            ),
                        }
                    }
                    Err(status) => request.respond(Response::empty(status).with_header(cors_header)),
                };
            }
        });

        Ok(Self { base_url, state })
    }

    pub fn update(&self, output: &RenderOutput) {
        if let Ok(mut state) = self.state.lock() {
            state.css = output.css.clone();
            state.has_math = output.has_math;
            state.image_assets = output.image_assets.clone();
            state.fonts_source = output.fonts_source.clone();
            state.deck_dir = output.deck_dir.clone();
        }
    }

    /// Whether the deck's folder is trusted, which lets a `fonts:` source
    /// outside the deck be served. Kept across renders; set on open and when
    /// the user trusts the folder.
    pub fn set_fonts_trusted(&self, trusted: bool) {
        if let Ok(mut state) = self.state.lock() {
            state.fonts_trusted = trusted;
        }
    }

    /// Serves the files a layout draft's preview references, beside the
    /// saved deck's (see `ServedState::draft_assets`). Additive only, so it
    /// is safe to call from a command running alongside `render_draft`.
    pub fn add_draft_assets(&self, assets: &HashMap<String, PathBuf>) {
        if let Ok(mut state) = self.state.lock() {
            state.add_draft_assets(assets);
        }
    }
}

fn respond(state: &Mutex<ServedState>, url: &str) -> Result<(Vec<u8>, &'static str), u16> {
    let path = url.split('?').next().unwrap_or(url).trim_start_matches('/');
    let state = state.lock().map_err(|_| 500u16)?;

    if path == "peitho.css" {
        return Ok((state.css.clone().into_bytes(), "text/css; charset=utf-8"));
    }

    if let Some(name) = path.strip_prefix("theme-fonts/") {
        if let Some(asset) = peitho_core::theme_fonts().iter().find(|a| a.file_name() == name) {
            return Ok((asset.bytes().to_vec(), font_content_type(name)));
        }
        return Err(404);
    }

    if let Some(name) = path.strip_prefix("katex-fonts/") {
        if state.has_math {
            let math = peitho_core::MathAssets::katex();
            if let Some(asset) = math.fonts().iter().find(|a| a.file_name() == name) {
                return Ok((asset.bytes().to_vec(), font_content_type(name)));
            }
        }
        return Err(404);
    }

    if let Some(name) = path.strip_prefix("fonts/") {
        return state.local_font(name);
    }

    if let Some(name) = path.strip_prefix("assets/") {
        return state.deck_asset(path, name);
    }

    Err(404)
}

/// Whether `name` is a font file by extension: the font route serves nothing else.
fn is_font_file_name(name: &str) -> bool {
    let extension = name.rsplit_once('.').map(|(_, extension)| extension.to_ascii_lowercase());
    matches!(extension.as_deref(), Some("woff2" | "woff" | "ttf" | "otf" | "ttc" | "eot"))
}

fn font_content_type(name: &str) -> &'static str {
    if name.ends_with(".woff2") {
        "font/woff2"
    } else if name.ends_with(".woff") {
        "font/woff"
    } else {
        "application/octet-stream"
    }
}

fn image_content_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        extension if extension.eq_ignore_ascii_case("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// Beyond `image_content_type`'s images: video (a layout's own
/// `<video>`/`<source>`) and JS (a layout's own `<script src>`) — for
/// both the hashed assets a render resolved and the `assets/` fallback. A
/// `type="module"` script in particular fails to load at all under an
/// incorrect MIME type — browsers enforce a strict JavaScript-MIME check
/// for those, unlike a classic script.
fn asset_content_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mjs" | "js" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        _ => image_content_type(name),
    }
}

/// Parses a single-range `Range: bytes=...` request header (the only form
/// a `<video>` element ever sends) against a resource of `len` bytes, into
/// an inclusive `(start, end)` byte range. Anything this server isn't
/// prepared to honor exactly — a multi-range request (`bytes=0-1,2-3`), a
/// unit other than `bytes`, a malformed number, an inverted or
/// out-of-bounds range, an empty resource — returns `None` so the caller
/// falls back to an ordinary full-body response instead of guessing.
fn parse_range_header(value: &str, len: usize) -> Option<(usize, usize)> {
    if len == 0 {
        return None;
    }
    let spec = value.strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_str, end_str) = spec.split_once('-')?;
    let last = len - 1;
    let (start, end) = if start_str.is_empty() {
        // Suffix form: `bytes=-500` means "the last 500 bytes".
        let suffix_len: usize = end_str.parse().ok()?;
        if suffix_len == 0 {
            return None;
        }
        (last.saturating_sub(suffix_len.saturating_sub(1)), last)
    } else {
        let start: usize = start_str.parse().ok()?;
        let end = if end_str.is_empty() { last } else { end_str.parse().ok()? };
        (start, end)
    };
    if start > end || end > last {
        return None;
    }
    Some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn state_for(deck_dir: PathBuf, image_assets: HashMap<String, PathBuf>) -> Mutex<ServedState> {
        Mutex::new(ServedState { deck_dir, image_assets, ..ServedState::default() })
    }

    #[test]
    fn respond_spec_serves_a_layout_drafts_own_asset_beside_the_saved_decks() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("logo.png"), b"draft logo").unwrap();
        std::fs::write(dir.path().join("photo.png"), b"saved photo").unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::from([("assets/aaaa-photo.png".to_string(), dir.path().join("photo.png"))]));

        state.lock().unwrap().add_draft_assets(&HashMap::from([("assets/bbbb-logo.png".to_string(), dir.path().join("logo.png"))]));

        assert_eq!(respond(&state, "/assets/bbbb-logo.png").unwrap().0, b"draft logo");
        assert_eq!(respond(&state, "/assets/aaaa-photo.png").unwrap().0, b"saved photo");
    }

    #[test]
    fn adversarial_a_draft_asset_never_replaces_the_saved_decks_and_survives_a_deck_render() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("saved.png"), b"saved").unwrap();
        std::fs::write(dir.path().join("other.png"), b"other").unwrap();
        let mut state = ServedState { deck_dir: dir.path().to_path_buf(), ..ServedState::default() };
        state.image_assets.insert("assets/aaaa-x.png".to_string(), dir.path().join("saved.png"));

        state.add_draft_assets(&HashMap::from([
            ("assets/aaaa-x.png".to_string(), dir.path().join("other.png")),
            ("assets/cccc-y.png".to_string(), dir.path().join("other.png")),
        ]));
        assert_eq!(state.asset_source("assets/aaaa-x.png"), Some(&dir.path().join("saved.png")));

        // A later deck render replaces the saved map; the draft's stays.
        state.image_assets = HashMap::new();
        assert_eq!(state.asset_source("assets/cccc-y.png"), Some(&dir.path().join("other.png")));
        assert_eq!(state.asset_source("assets/aaaa-x.png"), None);
        state.add_draft_assets(&HashMap::new());
        assert_eq!(state.asset_source("assets/zzzz-nope.png"), None);
    }

    #[test]
    fn respond_spec_falls_back_to_the_deck_directorys_assets_folder() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/deck.js"), b"console.log(1)").unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::new());

        let (bytes, content_type) = respond(&state, "/assets/deck.js").unwrap();

        assert_eq!(bytes, b"console.log(1)");
        assert_eq!(content_type, "text/javascript; charset=utf-8");
    }

    #[test]
    fn respond_spec_video_and_json_get_their_own_content_type() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/hero.mp4"), b"fake video bytes").unwrap();
        std::fs::write(dir.path().join("assets/data.json"), b"{}").unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::new());

        assert_eq!(respond(&state, "/assets/hero.mp4").unwrap().1, "video/mp4");
        assert_eq!(respond(&state, "/assets/data.json").unwrap().1, "application/json; charset=utf-8");
    }

    #[test]
    fn respond_serves_svg_images_with_their_image_mime_type() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::new());
        for (name, mime) in [("diagram.svg", "image/svg+xml"), ("diagram.SVG", "image/svg+xml"), ("diagram.svg.txt", "application/octet-stream")] {
            let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"/>"#;
            std::fs::write(dir.path().join("assets").join(name), svg).unwrap();
            assert_eq!(respond(&state, &format!("/assets/{name}")), Ok((svg.to_vec(), mime)));
        }
    }

    #[test]
    fn respond_spec_a_known_image_asset_is_still_read_from_its_own_resolved_path_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        // Deliberately absent from the deck's own assets/ dir — proves this
        // path came from `image_assets`, not the fallback.
        let resolved_source = dir.path().join("elsewhere.png");
        std::fs::write(&resolved_source, b"resolved bytes").unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::from([("assets/abc123-photo.png".to_string(), resolved_source)]));

        let (bytes, content_type) = respond(&state, "/assets/abc123-photo.png").unwrap();

        assert_eq!(bytes, b"resolved bytes");
        assert_eq!(content_type, "image/png");
    }

    #[test]
    fn explicit_font_file_exposes_only_its_name_and_directory_serves_its_files() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("faces");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("custom.woff2"), b"font").unwrap();
        std::fs::write(folder.join("other.woff2"), b"other").unwrap();
        let state = state_for(PathBuf::new(), HashMap::new());
        for value in ["faces", "faces/custom.woff2"] {
            let source = format!("---\nfonts: {value}\n---\n# Intro\n");
            let output = crate::engine::pipeline::render_source(&dir.path().join("deck.md"), &source).unwrap();
            state.lock().unwrap().fonts_source = output.fonts_source;
            state.lock().unwrap().fonts_trusted = true;
            assert_eq!(respond(&state, "/fonts/custom.woff2"), Ok((b"font".to_vec(), "font/woff2")));
            assert_eq!(respond(&state, "/fonts/../faces/other.woff2"), Err(404));
        }
        assert_eq!(respond(&state, "/fonts/other.woff2"), Err(404));
    }

    #[cfg(unix)]
    #[test]
    fn respond_spec_a_fonts_directory_follows_symlinks_as_it_did_before_explicit_fonts() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("linked.woff2"), b"linked").unwrap();
        let deck = tempfile::tempdir().unwrap();
        let fonts = deck.path().join("fonts");
        std::fs::create_dir(&fonts).unwrap();
        std::os::unix::fs::symlink(outside.path().join("linked.woff2"), fonts.join("linked.woff2")).unwrap();
        let state = state_for(deck.path().to_path_buf(), HashMap::new());
        state.lock().unwrap().fonts_source = Some(fonts);
        assert_eq!(respond(&state, "/fonts/linked.woff2"), Ok((b"linked".to_vec(), "font/woff2")));
        assert_eq!(respond(&state, "/fonts/..%2Flinked.woff2"), Err(404));
        assert_eq!(respond(&state, "//fonts//etc/passwd"), Err(404));
    }

    #[cfg(unix)]
    #[test]
    fn respond_adversarial_a_fonts_folder_outside_the_deck_serves_only_font_files_inside_itself() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), b"secret").unwrap();
        std::fs::write(outside.path().join("secret.woff2"), b"secret font").unwrap();
        let shared = tempfile::tempdir().unwrap();
        std::fs::write(shared.path().join("theme.woff2"), b"theme").unwrap();
        std::fs::write(shared.path().join("notes.txt"), b"not a font").unwrap();
        std::fs::write(shared.path().join("UPPER.WOFF2"), b"upper").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.woff2"), shared.path().join("escape.woff2")).unwrap();
        std::os::unix::fs::symlink(outside.path(), shared.path().join("dir")).unwrap();
        let deck = tempfile::tempdir().unwrap();
        let state = state_for(deck.path().to_path_buf(), HashMap::new());
        state.lock().unwrap().fonts_source = Some(shared.path().to_path_buf());
        state.lock().unwrap().fonts_trusted = true;
        assert_eq!(respond(&state, "/fonts/theme.woff2"), Ok((b"theme".to_vec(), "font/woff2")));
        assert_eq!(respond(&state, "/fonts/UPPER.WOFF2"), Ok((b"upper".to_vec(), "application/octet-stream")));
        assert_eq!(respond(&state, "/fonts/notes.txt"), Err(404));
        assert_eq!(respond(&state, "/fonts/escape.woff2"), Err(404));
        assert_eq!(respond(&state, "/fonts/dir/secret.woff2"), Err(404));
        assert_eq!(respond(&state, "/fonts/dir/secret.txt"), Err(404));
    }

    #[test]
    fn respond_adversarial_fonts_outside_the_deck_need_a_trusted_folder() {
        let shared = tempfile::tempdir().unwrap();
        std::fs::write(shared.path().join("theme.woff2"), b"theme").unwrap();
        let deck = tempfile::tempdir().unwrap();
        std::fs::create_dir(deck.path().join("fonts")).unwrap();
        std::fs::write(deck.path().join("fonts/own.woff2"), b"own").unwrap();
        let state = state_for(deck.path().to_path_buf(), HashMap::new());
        state.lock().unwrap().fonts_source = Some(shared.path().to_path_buf());
        assert_eq!(respond(&state, "/fonts/theme.woff2"), Err(404));
        state.lock().unwrap().fonts_source = Some(shared.path().join("theme.woff2"));
        assert_eq!(respond(&state, "/fonts/theme.woff2"), Err(404));
        state.lock().unwrap().fonts_trusted = true;
        assert_eq!(respond(&state, "/fonts/theme.woff2"), Ok((b"theme".to_vec(), "font/woff2")));
        state.lock().unwrap().fonts_trusted = false;
        state.lock().unwrap().fonts_source = Some(deck.path().join("fonts"));
        assert_eq!(respond(&state, "/fonts/own.woff2"), Ok((b"own".to_vec(), "font/woff2")));
    }

    #[test]
    fn respond_adversarial_the_font_route_refuses_a_file_that_is_not_a_font() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("id_rsa"), b"key").unwrap();
        std::fs::write(dir.path().join("fonts.json"), b"{}").unwrap();
        let state = state_for(PathBuf::new(), HashMap::new());
        state.lock().unwrap().fonts_trusted = true;
        state.lock().unwrap().fonts_source = Some(dir.path().join("id_rsa"));
        assert_eq!(respond(&state, "/fonts/id_rsa"), Err(404));
        state.lock().unwrap().fonts_source = Some(dir.path().to_path_buf());
        assert_eq!(respond(&state, "/fonts/fonts.json"), Err(404));
        assert_eq!(respond(&state, "/fonts/"), Err(404));
    }

    #[test]
    fn respond_spec_local_fonts_preserve_query_mime_and_literal_dot_rejection() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_for(PathBuf::new(), HashMap::new());
        assert_eq!(respond(&state, "/fonts/local.woff2"), Err(404));
        state.lock().unwrap().fonts_source = Some(dir.path().to_path_buf());
        state.lock().unwrap().fonts_trusted = true;
        for (name, mime) in [("local.woff2", "font/woff2"), ("local.woff", "font/woff"), ("local.ttf", "application/octet-stream")] {
            std::fs::write(dir.path().join(name), b"font bytes").unwrap();
            assert_eq!(respond(&state, &format!("///fonts/{name}?v=1")), Ok((b"font bytes".to_vec(), mime)));
        }
        std::fs::write(dir.path().join("two..dots.woff"), b"not served").unwrap();
        assert_eq!(respond(&state, "/fonts/two..dots.woff"), Err(404));
        assert_eq!(respond(&state, "/fonts/missing.woff"), Err(404));
    }

    #[test]
    fn respond_spec_fallback_can_reach_files_elsewhere_inside_the_deck() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("module.mjs"), b"export default 1").unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::new());

        assert_eq!(respond(&state, "///assets/../module.mjs?v=1"), Ok((b"export default 1".to_vec(), "text/javascript; charset=utf-8")));
    }

    #[cfg(unix)]
    #[test]
    fn respond_spec_fallback_symlinks_must_stay_inside_the_deck() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("inside.css"), b"inside").unwrap();
        std::fs::write(outside.path().join("outside.css"), b"outside").unwrap();
        symlink(dir.path().join("inside.css"), dir.path().join("assets/inside.css")).unwrap();
        symlink(outside.path().join("outside.css"), dir.path().join("assets/outside.css")).unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::new());

        assert_eq!(respond(&state, "/assets/inside.css"), Ok((b"inside".to_vec(), "text/css; charset=utf-8")));
        assert_eq!(respond(&state, "/assets/outside.css"), Err(404));
    }

    // Feeds a real `render_source` output through, rather than a hand-built
    // `image_assets` map, so the key shape the pipeline produces and the one
    // `respond` looks up can't silently drift apart again.
    #[test]
    fn respond_spec_serves_every_image_asset_a_real_render_references() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("photo.png"), b"png bytes").unwrap();
        std::fs::create_dir(dir.path().join("layouts")).unwrap();
        let base = crate::engine::builtin::LAYOUT_HTML;
        let root_end = base.find('>').unwrap() + 1;
        let layout = format!("{}<img src=\"photo.png\" alt=\"\">{}", &base[..root_end], &base[root_end..]);
        std::fs::write(dir.path().join("layouts/photo.html"), layout).unwrap();
        let deck_path = dir.path().join("deck.md");
        let source = "<!-- {\"key\":\"a\"} -->\n# Title\n";
        std::fs::write(&deck_path, source).unwrap();
        let output = crate::engine::pipeline::render_source(&deck_path, source).expect("deck should render");
        assert!(!output.image_assets.is_empty());
        let state = state_for(output.deck_dir.clone(), output.image_assets.clone());

        for dist_rel in output.image_assets.keys() {
            assert!(output.fragments["a"].contains(dist_rel.as_str()), "fragment should reference {dist_rel}");
            let (bytes, content_type) = respond(&state, &format!("/{dist_rel}")).expect("referenced asset should be served");
            assert_eq!(bytes, b"png bytes");
            assert_eq!(content_type, "image/png");
        }
    }

    #[test]
    fn respond_spec_a_resolved_layout_script_is_served_as_javascript() {
        // A `type="module"` script is refused outright under a non-JS MIME
        // type, so a layout's own `<script src>` (resolved to a hashed
        // path like a Markdown image) must not fall into the image table.
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("mount.js");
        std::fs::write(&source, b"export {}").unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::from([("assets/abc123-mount.js".to_string(), source)]));

        assert_eq!(respond(&state, "/assets/abc123-mount.js").unwrap().1, "text/javascript; charset=utf-8");
    }

    #[test]
    fn respond_adversarial_a_name_only_present_in_image_assets_is_never_looked_up_in_the_fallback_dir() {
        // A name resolved by peitho-core but whose backing file went
        // missing must 404, not silently fall through to a same-named
        // file that happens to sit in the deck's own assets/ directory.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/abc123-photo.png"), b"decoy").unwrap();
        let missing_source = dir.path().join("does-not-exist.png");
        let state = state_for(dir.path().to_path_buf(), HashMap::from([("assets/abc123-photo.png".to_string(), missing_source)]));

        assert_eq!(respond(&state, "/assets/abc123-photo.png"), Err(404));
    }

    #[test]
    fn respond_adversarial_rejects_a_path_that_escapes_the_deck_directory() {
        let outer = tempfile::tempdir().unwrap();
        std::fs::write(outer.path().join("secret.txt"), b"nope").unwrap();
        let deck = tempfile::tempdir().unwrap();
        std::fs::create_dir(deck.path().join("assets")).unwrap();
        let state = state_for(deck.path().to_path_buf(), HashMap::new());

        assert_eq!(respond(&state, "/assets/../../secret.txt"), Err(404));
    }

    #[test]
    fn respond_adversarial_a_missing_file_under_a_real_assets_dir_is_404_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::new());

        assert_eq!(respond(&state, "/assets/nope.js"), Err(404));
    }

    #[test]
    fn respond_adversarial_no_deck_dir_known_yet_is_404_not_a_panic() {
        let state = state_for(PathBuf::new(), HashMap::new());

        assert_eq!(respond(&state, "/assets/deck.js"), Err(404));
    }

    #[test]
    fn respond_adversarial_a_path_outside_assets_at_all_is_404() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_for(dir.path().to_path_buf(), HashMap::new());

        assert_eq!(respond(&state, "/not-an-asset-route"), Err(404));
    }

    /// Confirmed on a real device: a `<script type="module" src="...">`
    /// this server served with a plain 200 still refused to run, because
    /// the frontend (a different origin) never got an
    /// `Access-Control-Allow-Origin` header back. No HTTP client crate is
    /// a dependency here, so this speaks raw HTTP/1.1 over a `TcpStream`
    /// directly against the real, running `AssetServer` — every layer
    /// (`respond`'s dispatch AND whatever headers the request-handling
    /// thread actually attaches) has to be right for this to pass, unlike
    /// `respond()`'s own unit tests above, which stop at the body/content-
    /// type it returns and never see the response that reaches a client.
    #[test]
    fn asset_server_spec_every_response_allows_cross_origin_reads() {
        use std::io::{Read, Write};
        use std::net::TcpStream;

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/mount.js"), b"console.log(1)").unwrap();

        let server = AssetServer::start().unwrap();
        server.update(&RenderOutput {
            manifest_json: String::new(),
            fragments: HashMap::new(),
            slide_layouts: HashMap::new(),
            heading_layouts: Vec::new(),
            css: String::new(),
            has_math: false,
            image_assets: HashMap::new(),
            fonts_source: None,
            deck_dir: dir.path().to_path_buf(),
        });
        let addr = server.base_url.trim_start_matches("http://").trim_end_matches('/').to_string();

        let get = |path: &str| -> String {
            let mut stream = TcpStream::connect(&addr).unwrap();
            write!(stream, "GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            response
        };

        let found = get("/assets/mount.js");
        assert!(found.to_lowercase().contains("access-control-allow-origin: *"), "found response headers:\n{found}");

        let missing = get("/assets/does-not-exist.js");
        assert!(missing.starts_with("HTTP/1.1 404"), "missing response:\n{missing}");
        assert!(missing.to_lowercase().contains("access-control-allow-origin: *"), "missing response headers:\n{missing}");
    }

    #[test]
    fn parse_range_header_spec_a_bounded_range_is_parsed() {
        assert_eq!(parse_range_header("bytes=0-3", 16), Some((0, 3)));
        assert_eq!(parse_range_header("bytes=4-15", 16), Some((4, 15)));
    }

    #[test]
    fn parse_range_header_spec_an_open_ended_range_extends_to_the_last_byte() {
        assert_eq!(parse_range_header("bytes=10-", 16), Some((10, 15)));
    }

    #[test]
    fn parse_range_header_spec_a_suffix_range_counts_back_from_the_end() {
        assert_eq!(parse_range_header("bytes=-4", 16), Some((12, 15)));
    }

    #[test]
    fn parse_range_header_adversarial_an_out_of_bounds_end_is_rejected() {
        assert_eq!(parse_range_header("bytes=0-99", 16), None);
    }

    #[test]
    fn parse_range_header_adversarial_an_inverted_range_is_rejected() {
        assert_eq!(parse_range_header("bytes=10-2", 16), None);
    }

    #[test]
    fn parse_range_header_adversarial_a_non_bytes_unit_is_rejected() {
        assert_eq!(parse_range_header("items=0-3", 16), None);
    }

    #[test]
    fn parse_range_header_adversarial_a_multi_range_request_is_rejected() {
        assert_eq!(parse_range_header("bytes=0-3,8-11", 16), None);
    }

    #[test]
    fn parse_range_header_adversarial_an_empty_resource_is_rejected() {
        assert_eq!(parse_range_header("bytes=0-3", 0), None);
    }

    #[test]
    fn parse_range_header_adversarial_garbage_after_bytes_is_rejected() {
        assert_eq!(parse_range_header("bytes=abc-def", 16), None);
        assert_eq!(parse_range_header("bytes=", 16), None);
        assert_eq!(parse_range_header("nonsense", 16), None);
    }

    fn split_headers_and_body(raw: &str) -> (String, String) {
        let idx = raw.find("\r\n\r\n").expect("response has a header/body separator");
        (raw[..idx].to_string(), raw[idx + 4..].to_string())
    }

    /// tiny_http always sends `Transfer-Encoding: chunked` for
    /// `Response::from_data`, even for small in-memory bodies — confirmed
    /// against the real server via `curl` — so a body-content assertion
    /// has to decode chunks rather than assume a plain `Content-Length`.
    fn decode_chunked_body(body: &str) -> String {
        let mut decoded = String::new();
        let mut rest = body;
        while let Some(line_end) = rest.find("\r\n") {
            let size = usize::from_str_radix(rest[..line_end].trim(), 16).unwrap_or(0);
            if size == 0 {
                break;
            }
            let data_start = line_end + 2;
            let data_end = data_start + size;
            decoded.push_str(&rest[data_start..data_end]);
            rest = &rest[data_end + 2..];
        }
        decoded
    }

    /// Confirmed on a real device: WKWebView's `<video>` element never
    /// leaves `networkState: NETWORK_NO_SOURCE` against a server that
    /// answers every request with a plain 200 and the whole body,
    /// ignoring any `Range` header. This speaks raw HTTP/1.1 the same way
    /// as the CORS test above, against the real running `AssetServer`.
    #[test]
    fn asset_server_spec_a_range_request_returns_a_206_with_the_requested_slice() {
        use std::io::{Read, Write};
        use std::net::TcpStream;

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/hero.mp4"), b"0123456789abcdef").unwrap();

        let server = AssetServer::start().unwrap();
        server.update(&RenderOutput {
            manifest_json: String::new(),
            fragments: HashMap::new(),
            slide_layouts: HashMap::new(),
            heading_layouts: Vec::new(),
            css: String::new(),
            has_math: false,
            image_assets: HashMap::new(),
            fonts_source: None,
            deck_dir: dir.path().to_path_buf(),
        });
        let addr = server.base_url.trim_start_matches("http://").trim_end_matches('/').to_string();

        let mut stream = TcpStream::connect(&addr).unwrap();
        write!(
            stream,
            "GET /assets/hero.mp4 HTTP/1.1\r\nHost: {addr}\r\nRange: bytes=0-3\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();

        let (headers, body) = split_headers_and_body(&raw);
        let headers_lower = headers.to_lowercase();
        assert!(headers.starts_with("HTTP/1.1 206"), "headers:\n{headers}");
        assert!(headers_lower.contains("content-range: bytes 0-3/16"), "headers:\n{headers}");
        assert!(headers_lower.contains("accept-ranges: bytes"), "headers:\n{headers}");
        let decoded = if headers_lower.contains("transfer-encoding: chunked") { decode_chunked_body(&body) } else { body };
        assert_eq!(decoded.as_bytes(), b"0123");
    }

    #[test]
    fn asset_server_adversarial_an_out_of_bounds_range_falls_back_to_a_full_200_response() {
        use std::io::{Read, Write};
        use std::net::TcpStream;

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/hero.mp4"), b"0123456789abcdef").unwrap();

        let server = AssetServer::start().unwrap();
        server.update(&RenderOutput {
            manifest_json: String::new(),
            fragments: HashMap::new(),
            slide_layouts: HashMap::new(),
            heading_layouts: Vec::new(),
            css: String::new(),
            has_math: false,
            image_assets: HashMap::new(),
            fonts_source: None,
            deck_dir: dir.path().to_path_buf(),
        });
        let addr = server.base_url.trim_start_matches("http://").trim_end_matches('/').to_string();

        let mut stream = TcpStream::connect(&addr).unwrap();
        write!(
            stream,
            "GET /assets/hero.mp4 HTTP/1.1\r\nHost: {addr}\r\nRange: bytes=0-99999\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();

        let (headers, body) = split_headers_and_body(&raw);
        let headers_lower = headers.to_lowercase();
        assert!(headers.starts_with("HTTP/1.1 200"), "headers:\n{headers}");
        assert!(!headers_lower.contains("content-range"), "headers:\n{headers}");
        let decoded = if headers_lower.contains("transfer-encoding: chunked") { decode_chunked_body(&body) } else { body };
        assert_eq!(decoded.as_bytes(), b"0123456789abcdef");
    }
}
