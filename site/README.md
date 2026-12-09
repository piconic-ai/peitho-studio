# Peitho Studio site

The landing page for Peitho Studio: what it does, Homebrew installation and downloads from GitHub Releases. A separate Bun project
from the app (its own `package.json` and lockfile), living in `site/`.

## Stack

- One static `index.html`, styled by `public/site.css` (light only):
  - a hero with the app icon, "Peitho Studio", "Write HTML slides with Peitho."
    above a recording of the real Studio UI demonstrating Markdown editing and an Agent-assisted HTML layout change;
  - a "Built on Peitho" card: Peitho's one-line description and a small
    Markdown-to-slide illustration, linking to
    [peitho.gosu.ke](https://peitho.gosu.ke);
  - a Download section with a Homebrew installation command and every build listed as an accordion.
  It reads without JavaScript, with plain links to GitHub Releases.
- [BarefootJS](https://barefootjs.dev) (CSR adapter, compiled by
  `@barefootjs/vite`): `src/components/DownloadPanel.tsx`, mounted in the Download section
  from `src/main.ts`.
  - Shows one native `<details>` per platform, the visitor's own platform open.
  - Fetches release metadata from GitHub's latest-release API. Failed requests explain that release downloads could not be loaded; releases with no downloadable files explain that those files are not listed. Both link to GitHub Releases and keep the Homebrew instructions available.
- `src/domain/releases.ts` holds the pure rules (asset classification,
  platform detection) and their `bun test` specs, following the app's
  `.ts` = pure / `.tsx` = stateful convention.
- Deployed as [Cloudflare Workers static
  assets](https://developers.cloudflare.com/workers/static-assets/) at
  [peitho-studio.piconic.ai](https://peitho-studio.piconic.ai/): no Worker
  script runs. `cf deploy ./dist` uploads `dist/` as an assets-only Worker
  whose settings, including the host, come from `cloudflare.config.ts`. `public/_headers` sets a strict Content-Security-Policy (scripts,
  styles and images from the site itself, `fetch` only to `api.github.com`)
  and long-lived caching for Vite's hashed `/assets/*`; `public/404.html` is
  served for unknown paths (`notFoundHandling: "404-page"`).

## Hero demo

The hero embeds `public/studio-demo.mp4`, recorded from the **unchanged Studio frontend**, with its real editor, preview, panel controls and comments UI. The sample deck introduces Peitho Studio itself: write in Markdown, see changes instantly, and refine with an AI Agent.

1. The editor and preview show a simple introductory slide. Typing a new Markdown title changes the preview.
2. The comments panel opens and a comment names **Swiss Style** as its reference, and asks for bold typography, an asymmetric grid and a strong color accent. The wording must stay, but the layout is free to move beyond a bullet list. No color codes, font names or pixel measurements are needed.
   The [Swiss Style reference](https://www.aboutswitzerland.eda.admin.ch/en/swiss-style-forever-the-story-of-a-graphic-design-tradition) describes its restrained use of color, sans-serif type and asymmetric layouts.
3. The editor is folded using Studio's own panel control. The Agent's example result changes the slide to a Swiss-style HTML layout: a large two-line title, three feature statements aligned on a grid, and a red color field behind the last statement. The words are unchanged; JavaScript animates their reveal.

`site/scripts/demo-deck.ts` supplies the sample Markdown and before/after slide fragments. Only the slide's layout metadata changes in the simulated Agent result; an assertion checks that the Markdown content remains unchanged. The e2e Tauri IPC mock and fake crit session provide backend responses; the Studio UI itself is not recreated or restyled. No live agent runs during capture.

Regenerate the MP4 and WebP posters from the repository root, with Chrome and ffmpeg installed:

```sh
bun run build
PORT=3013 bun server.ts
# In another terminal:
bun site/scripts/capture-hero.ts
```

Capture asserts the edited preview, sent comment, light background, unchanged feature text, grid layout without bullet markers, contrasting accent-panel text, running slide animation and Agent reply, and fails on page errors. The site uses native video controls without autoplay.

## Brand

The logo and icons are the app's own, from [`brand/`](../brand/README.md)
(generated at the repository root by `bun run icons`):

- `index.html` references `../brand/logo-wordmark.svg` (nav),
  `../brand/app-icon.svg` (hero), `../brand/app-icon-small.svg` (favicon) and
  `../src-tauri/icons/32x32.png` (PNG favicon) directly; Vite copies them
  into the build with hashed names, so a brand change reaches the site on
  the next build. The dev server can't serve paths outside the site root
  on its own (`/brand/x.svg` would fall through to index.html), so
  `vite/outOfRootAssets.ts` rewrites those references to Vite's `/@fs/`
  endpoint in dev only.
- Headings use Charis SIL, the wordmark's face (`@fontsource/charis-sil`,
  pinned to the same version as the app, SIL Open Font License).
- The rasters that can't be SVG — `public/apple-touch-icon.png`,
  `public/og.png` and `public/favicon-32.png` (for `404.html`) — are
  rendered from `brand/` by a script; rerun it after a brand change:

```sh
bun site/scripts/build-brand-assets.ts   # from the repository root
```

## Hostname

The site lives at <https://peitho-studio.piconic.ai/>. `cloudflare.config.ts`
declares it in `domains`, so a production deploy creates the DNS record and
certificate on the `piconic.ai` zone itself. `workersDev` is off, while
`previewUrls` is on so uploaded versions can have preview URLs.
`index.html` spells the host out in `<link rel="canonical">`, `og:url` and
`og:image` (most link previewers ignore a relative `og:image`), so changing the hostname means
updating both files.

## Commands

```sh
cd site
bun install
bun run dev        # vite dev server
bun run test       # bun test (domain rules)
bun run typecheck  # tsc --noEmit
bun run build      # dist/
bun run preview    # build, then serve dist/ through Wrangler exactly as production would
bun run deploy     # build, then cf deploy ./dist (needs a Cloudflare login)
bun run deploy:preview # build, then upload a version without deploying to production
```

## Deploying

[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)
is connected to this repository. Its saved settings are:

| Setting | Production | Previews Base |
| --- | --- | --- |
| Branch | `main` | Non-production branches |
| Root directory | `/site` | `/site` |
| Build command | None | None |
| Deploy command | `bun run deploy` | `bun run deploy:preview` |
| Include paths | `site/*`, `brand/*`, `src-tauri/icons/*` | Same as Production |
| Exclude paths | None | None |

The deploy commands build the site themselves. Production deploys to
`peitho-studio.piconic.ai`; preview builds upload a version without deploying
it to the production hostname.

Watch paths are relative to the repository root. The site uses assets from
`brand/` and `src-tauri/icons/`, so those directories must also trigger builds.
Set the include paths in both **Production** and **Previews Base**. Existing
preview branches can retain their own settings. Cloudflare documents
[path matching and its exceptions](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/).

`deploy:preview` unsets `WRANGLER_CI_MATCH_TAG` and
`CLOUDFLARE_CI_MATCH_WORKER_TAG` to work around
[a Workers Builds issue](https://github.com/cloudflare/developer-platform/issues/100)
where non-production builds pass a tag that matches no Worker. cf runs the
same identity check as Wrangler did. With the check bypassed, the account ID
and Worker name come from `cloudflare.config.ts`. Production keeps the normal
check.

Some existing preview branches still invoke `bun run preview`. In
`WORKERS_CI=1`, `scripts/preview.sh` forwards that command to `deploy:preview`;
locally it builds and starts `cf-wrangler dev`, the Wrangler entry point that
reads `cloudflare.config.ts` (`wrangler.config.ts` points it at `dist/`).

## Release assets

The download panel classifies assets by file extension, matching what
Tauri's bundler emits: `.dmg` / `.app.tar.gz` (macOS), `.msi` / `.exe`
(Windows), `.AppImage` / `.deb` / `.rpm` (Linux), and `aarch64`/`arm64`,
`x64`/`x86_64`/`amd64` or `universal` in the name for the architecture.
`.sig` files and `latest.json` are ignored. Nothing on the site needs to
change when a release is published; it only needs the assets to exist on
the GitHub Release (see `src/domain/releases.test.ts` for the exact names it
was tested against).
