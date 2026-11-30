// Pure string-level readers of a slide fragment's HTML: absolutizing its
// asset URLs (first half of this file) and reading its root `<section>`'s
// `data-canvas` opt-out (`hasFixedCanvas`, at the bottom).
//
// A slide fragment's only relative references are `<img src="assets/...">`,
// a `<video poster="assets/...">`/`<source src="assets/...">`, and a layout
// author's own `<script src="assets/...">` — a Shadow root has no
// `<base href>` to resolve any of these against, unlike the iframe
// `srcdoc` documents this replaces. (peitho-core resolves every other
// asset reference — theme `url()`s, etc. — into that same `assets/` form
// itself; see `engine::pipeline`.)

import { EDIT_MARKER_PREFIX, formatEditMarker, parseEditMarker } from './editMarker'

// The leading `\s` keeps this to a real `src`/`poster` attribute: a bare
// `\b` also matches the tail of `data-src="…"`, which is not part of that
// contract.
const FRAGMENT_ASSET_SRC_PATTERN = /(\s)(src|poster)="(assets\/[^"]*)"/g

// Consume each token whole so marker-looking text in a script, comment or
// quoted attribute stays part of that token. Input is peitho-core's rendered HTML.
const FRAGMENT_TOKEN = /<!--[\s\S]*?-->|<(script|style|textarea|title)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*?>[\s\S]*?<\/\1\s*>|<[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^'">])*>/gi
const RAW_TEXT_TAG = /^<(?:script|style|textarea|title)(?=[\s/>])/i
const OPEN_TAG = /^<[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^'">])*>/i

function absolutizeSrcAttributes(text: string, baseUrl: string): string {
  return text.replace(FRAGMENT_ASSET_SRC_PATTERN, (_match, space: string, attr: string, path: string) => `${space}${attr}="${new URL(path, baseUrl).href}"`)
}

/** An empty `baseUrl` (no asset server resolved yet) is a no-op — there's
 * nothing to resolve against, and `new URL` would throw on it.
 *
 * A `<script>` element's body is arbitrary JS source, not HTML attributes
 * — rewriting it with the same attribute-shaped pattern used for the rest
 * of the fragment risks corrupting a string literal that happens to look
 * like `src="assets/…"` (e.g. a script that itself builds an `<img>` tag
 * as a string). Only a `<script>` tag's own `src` attribute is a real
 * reference this function is responsible for; everything between its
 * `<script>` and `</script>` is left byte-for-byte alone. */
export function absolutizeFragmentUrls(html: string, baseUrl: string): string {
  if (!baseUrl || !html.includes('assets/')) return html
  return html.replace(FRAGMENT_TOKEN, token => {
    if (token.startsWith('<!--')) return token
    if (RAW_TEXT_TAG.test(token)) return token.replace(OPEN_TAG, tag => absolutizeSrcAttributes(tag, baseUrl))
    return absolutizeSrcAttributes(token, baseUrl)
  })
}

// A slide opts out of the preview's phone-shaped canvas with
// `data-canvas="fixed"` on its root `<section>` (a layout authored in
// absolute 16:9 coordinates). The attribute is a convention of the barefootjs
// overview deck (its `narration.ts` honors it) that Studio also honors;
// peitho-core itself does not define it. Only that one start tag is read: a
// layout's leading comment often documents the attribute in prose, and a
// child element may carry the same attribute for its own reasons — neither
// is the slide's own opt-out.
//
// Scope: the fragment is expected to open with its root `<section>` after any
// comments, as every built-in layout and the barefootjs overview's do
// (peitho-core itself only requires a layout to hold exactly one
// `<section>`, so a layout that puts a `<style>` or wrapper element before
// it is not detected). The start tag is read as well-formed HTML, without
// entity decoding: malformed tags may be read differently than a browser
// would.

/** Whitespace and HTML comments a fragment may open with (peitho-core keeps
 * a layout's leading `<!-- ... -->` block ahead of its root element). */
const LEADING_TRIVIA_PATTERN = /^(?:\s|<!--[\s\S]*?-->)*/

/** The root `<section>`'s start tag, capturing its attribute text. A quoted
 * value may contain `>`, so quotes are consumed as units. The lookahead
 * keeps `<section-x>` and `<sections>` from matching. */
const SECTION_START_TAG_PATTERN = /^<section(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/i

/** One attribute: name, then an optional double-quoted, single-quoted or
 * unquoted value. Read left to right, so a quoted value is never mistaken
 * for further attributes. */
const ATTRIBUTE_PATTERN = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

/** The attribute text of the fragment's root `<section>` start tag, or null
 * when the fragment does not open with one. */
function rootSectionAttributes(fragmentHtml: string): string | null {
  const body = fragmentHtml.replace(LEADING_TRIVIA_PATTERN, '')
  return SECTION_START_TAG_PATTERN.exec(body)?.[1] ?? null
}

/** An attribute's value ('' when it has none), or null when absent. Names
 * are case-insensitive and the first of a duplicated name wins, as in an
 * HTML parser. */
function attributeValue(attributes: string, name: string): string | null {
  for (const match of attributes.matchAll(ATTRIBUTE_PATTERN)) {
    if (match[1].toLowerCase() === name) return match[2] ?? match[3] ?? match[4] ?? ''
  }
  return null
}

/** Whether the slide's root `<section>` carries `data-canvas="fixed"`. The
 * value is matched exactly (`FIXED` is not `fixed`), as the CSS selector
 * `section[data-canvas="fixed"]` (the barefootjs overview's own check)
 * would. */
export function hasFixedCanvas(fragmentHtml: string): boolean {
  const attributes = rootSectionAttributes(fragmentHtml)
  return attributes !== null && attributeValue(attributes, 'data-canvas') === 'fixed'
}

// peitho-core's edit annotations (`EditAnnotations::On`, see
// `src-tauri/src/engine/pipeline.rs`), exactly as it writes them: a space,
// the byte span, a space, the Markdown with every `"` encoded.
const EDIT_ANNOTATION_SPAN_PATTERN = / data-peitho-src="(\d+)-(\d+)"( data-peitho-md="[^"]*")/g

type ByteSpan = { start: number; end: number }
type MapSpan = (span: ByteSpan) => ByteSpan | null

function rewriteEditAnnotations(html: string, map?: MapSpan): string {
  if (!html.includes('data-peitho-src') && !html.includes('<!--' + EDIT_MARKER_PREFIX)) return html
  return html.replace(FRAGMENT_TOKEN, token => {
    if (token.startsWith('<!--' + EDIT_MARKER_PREFIX)) {
      if (!map) return ''
      const marker = parseEditMarker(token.slice(4, -3))
      const span = marker && map({ start: marker.start, end: marker.end })
      return '<!--' + formatEditMarker(marker && span ? { ...span, md: marker.md } : null) + '-->'
    }
    if (token.startsWith('<!--') || RAW_TEXT_TAG.test(token)) return token
    return token.replace(EDIT_ANNOTATION_SPAN_PATTERN, (_match, start: string, end: string, markdown: string) => {
      const span = map?.({ start: Number(start), end: Number(end) })
      return span ? ` data-peitho-src="${span.start}-${span.end}"${markdown}` : ''
    })
  })
}

/** Strip source-dependent metadata so thumbnails stay stable across preceding edits. */
export function stripEditAnnotations(html: string): string {
  return rewriteEditAnnotations(html)
}

/** Restore original offsets after draft recovery. Keep a null marker where a
 * range cannot be mapped so its content stays outside the preceding heading. */
export function mapEditAnnotations(html: string, map: MapSpan): string {
  return rewriteEditAnnotations(html, map)
}
