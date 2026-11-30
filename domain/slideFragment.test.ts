import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { absolutizeFragmentUrls, hasFixedCanvas, mapEditAnnotations, stripEditAnnotations } from './slideFragment'
import { fixedCanvasExamples } from './slideFragment.examples'
import { isExhaustivelyAccountedFor } from './spec'

describe('absolutizeFragmentUrls', () => {
  test('spec: a relative assets/ src is resolved against the base', () => {
    expect(absolutizeFragmentUrls('<img src="assets/abc123-photo.png">', 'http://localhost:1234/'))
      .toBe('<img src="http://localhost:1234/assets/abc123-photo.png">')
  })

  test('spec: multiple img tags are all rewritten', () => {
    const html = '<img src="assets/a.png"><img src="assets/b.png">'
    const result = absolutizeFragmentUrls(html, 'http://localhost/')
    expect(result).toContain('src="http://localhost/assets/a.png"')
    expect(result).toContain('src="http://localhost/assets/b.png"')
  })

  test('spec: a real rendered <img> keeps its surrounding attributes', () => {
    const html = '<section data-slide-key="s1" class="peitho-slide"><div class="slot-hero">'
      + '<img src="assets/0123456789abcdef-hero.png" alt="Hero image"></div></section>'
    expect(absolutizeFragmentUrls(html, 'http://127.0.0.1:1234/')).toBe(
      '<section data-slide-key="s1" class="peitho-slide"><div class="slot-hero">'
      + '<img src="http://127.0.0.1:1234/assets/0123456789abcdef-hero.png" alt="Hero image"></div></section>')
  })

  test('adversarial: a src that does not start with assets/ is left untouched', () => {
    const html = '<img src="https://cdn.example.com/a.png">'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(html)
  })

  test('adversarial: an empty base URL is a no-op', () => {
    const html = '<img src="assets/a.png">'
    expect(absolutizeFragmentUrls(html, '')).toBe(html)
  })

  test('adversarial: an attribute merely ending in "src" is not mistaken for src', () => {
    const html = '<img data-src="assets/a.png" srcset="assets/a.png 1x">'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(html)
  })

  test('adversarial: HTML with no img tags passes through unchanged', () => {
    const html = '<section class="peitho-slide"><p>Hello</p></section>'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(html)
  })

  test('adversarial: an empty fragment stays empty', () => {
    expect(absolutizeFragmentUrls('', 'http://localhost/')).toBe('')
  })

  test('spec: a script tag\'s own src attribute is absolutized, same as an img', () => {
    const html = '<section><script src="assets/deck.js"></script></section>'
    expect(absolutizeFragmentUrls(html, 'http://localhost:1234/')).toBe(
      '<section><script src="http://localhost:1234/assets/deck.js"></script></section>')
  })

  test('spec: a script tag\'s attributes other than src are left in place, in order', () => {
    const html = '<script type="module" src="assets/deck.js" defer></script>'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(
      '<script type="module" src="http://localhost/assets/deck.js" defer></script>')
  })

  test('adversarial: text inside a script body that merely looks like a src attribute is left untouched', () => {
    // A layout script that itself builds an <img> tag as a string must not
    // have that string corrupted — only real HTML attributes are this
    // function's job, never a script's own source text.
    const html = '<script>const img = "<img src=\\"assets/icon.png\\">"</script>'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(html)
  })

  test('adversarial: a script with no src is left untouched, body included', () => {
    const html = '<script>console.log("assets/not-a-url")</script>'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(html)
  })

  test('spec: an img before and after a script tag is still rewritten, the script body is not', () => {
    const html = '<img src="assets/a.png"><script>const s = "assets/b.png"</script><img src="assets/c.png">'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(
      '<img src="http://localhost/assets/a.png"><script>const s = "assets/b.png"</script>'
      + '<img src="http://localhost/assets/c.png">')
  })

  test('adversarial: multiple script tags are each handled independently', () => {
    const html = '<script src="assets/a.js"></script><script src="assets/b.js"></script>'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(
      '<script src="http://localhost/assets/a.js"></script><script src="http://localhost/assets/b.js"></script>')
  })

  test('spec: a video\'s poster attribute is absolutized, same as an img src', () => {
    // Missed in an earlier pass: a <video poster="assets/...">'s poster
    // isn't a `src` attribute at all, so the src-only pattern silently
    // skipped it — confirmed 404ing against the wrong origin (the app's
    // own dev server, not the asset server) on a real device.
    const html = '<video poster="assets/hero.jpg"><source src="assets/hero.mp4" type="video/mp4"></video>'
    expect(absolutizeFragmentUrls(html, 'http://127.0.0.1:1234/')).toBe(
      '<video poster="http://127.0.0.1:1234/assets/hero.jpg"><source src="http://127.0.0.1:1234/assets/hero.mp4" type="video/mp4"></video>')
  })

  test('adversarial: an attribute merely ending in "poster" is not mistaken for poster', () => {
    const html = '<div data-poster="assets/a.png"></div>'
    expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(html)
  })
})

describe('hasFixedCanvas examples', () => {
  test.each(fixedCanvasExamples.automated.map(e => [`${e.id}: Given ${e.given}, when ${e.when}, then ${e.then}`, e] as const))(
    'example: %s',
    (_title, example) => {
      expect(hasFixedCanvas(example.state)).toBe(example.expect)
    },
  )

  test('spec: every example is either automated or carries a manual reason', () => {
    expect(isExhaustivelyAccountedFor(fixedCanvasExamples)).toBe(true)
  })
})

describe('hasFixedCanvas', () => {
  const withAttributes = (attributes: string) => `<section ${attributes}><p>body</p></section>`

  // The typical cases (fixed / ordinary root, leading comment mentioning the
  // attribute, attribute only on a child) are the examples run above.

  test('spec: the attribute may sit anywhere among the root\'s other attributes', () => {
    expect(hasFixedCanvas(withAttributes('data-canvas="fixed" class="a" data-slide-key="k"'))).toBe(true)
    expect(hasFixedCanvas(withAttributes('class="a" data-canvas="fixed" data-slide-key="k"'))).toBe(true)
    expect(hasFixedCanvas(withAttributes('class="a" data-slide-key="k" data-canvas="fixed"'))).toBe(true)
  })

  test('spec: a real rendered arcade fragment (leading comment, script child) is fixed', () => {
    const html = '<!--\n  Full-bleed slide.\n\n  data-canvas="fixed": the play field is authored in 1280x720 coordinates.\n-->\n'
      + '<section class="peitho-slide layout-arcade" data-ground="dark" data-canvas="fixed" data-slide-key="what-arcade">\n'
      + '  <div class="bf-mount arcade-mount" data-bf="Arcade"></div>\n'
      + '  <script type="module" src="assets/mount.js"></script>\n</section>\n'
    expect(hasFixedCanvas(html)).toBe(true)
  })

  test('adversarial: a whitespace-only fragment is not fixed', () => {
    expect(hasFixedCanvas(' \n\t ')).toBe(false)
  })

  test('adversarial: the attribute only on a nested <section> is not fixed', () => {
    expect(hasFixedCanvas('<section class="peitho-slide"><section data-canvas="fixed"></section></section>')).toBe(false)
  })

  test('adversarial: a fragment that does not open with a <section> is not fixed, even if a later tag carries the attribute', () => {
    // The <script> case documents a limit rather than endorsing it: every
    // built-in layout opens with its root <section>, so this shape is not
    // expected from peitho-core.
    for (const html of [
      '<div data-canvas="fixed"></div>',
      '<article data-canvas="fixed"></article>',
      'stray <section data-canvas="fixed"></section>',
      '<script>1</script><section data-canvas="fixed"></section>',
    ]) {
      expect(hasFixedCanvas(html)).toBe(false)
    }
  })

  test('adversarial: single-quoted, unquoted and spaced-out values are the same attribute', () => {
    expect(hasFixedCanvas(withAttributes(`data-canvas='fixed'`))).toBe(true)
    expect(hasFixedCanvas(withAttributes('data-canvas=fixed'))).toBe(true)
    expect(hasFixedCanvas(withAttributes('data-canvas = "fixed"'))).toBe(true)
    expect(hasFixedCanvas(withAttributes(`data-canvas\n=\n'fixed'`))).toBe(true)
  })

  test('adversarial: the tag and attribute names are case-insensitive, like HTML', () => {
    expect(hasFixedCanvas('<SECTION DATA-CANVAS="fixed"></SECTION>')).toBe(true)
    expect(hasFixedCanvas('<Section Data-Canvas="fixed"></Section>')).toBe(true)
  })

  test('adversarial: the value is case-sensitive, like the CSS selector section[data-canvas="fixed"]', () => {
    expect(hasFixedCanvas(withAttributes('data-canvas="FIXED"'))).toBe(false)
    expect(hasFixedCanvas(withAttributes('data-canvas="Fixed"'))).toBe(false)
  })

  test('adversarial: any value other than exactly "fixed" is not fixed', () => {
    for (const value of ['', 'fixed ', ' fixed', 'fixed-ish', 'fixedx', 'true', 'fix']) {
      expect(hasFixedCanvas(withAttributes(`data-canvas="${value}"`))).toBe(false)
    }
  })

  test('adversarial: the attribute with no value, or an empty one, is not fixed', () => {
    expect(hasFixedCanvas('<section data-canvas></section>')).toBe(false)
    expect(hasFixedCanvas('<section data-canvas=""></section>')).toBe(false)
    expect(hasFixedCanvas('<section data-canvas=></section>')).toBe(false)
  })

  test('adversarial: lookalike attribute names are not data-canvas', () => {
    for (const name of ['data-canvasx', 'xdata-canvas', 'data-canvas-mode', 'canvas', 'data_canvas', 'data-canvas:x']) {
      expect(hasFixedCanvas(withAttributes(`${name}="fixed"`))).toBe(false)
    }
  })

  test('adversarial: lookalike tag names are not <section>', () => {
    for (const tag of ['sectionx', 'section-x', 'sections', 'sect']) {
      expect(hasFixedCanvas(`<${tag} data-canvas="fixed"></${tag}>`)).toBe(false)
    }
  })

  test('adversarial: data-canvas="fixed" inside another attribute\'s value is not the attribute', () => {
    expect(hasFixedCanvas(`<section title='data-canvas="fixed"'></section>`)).toBe(false)
    expect(hasFixedCanvas(`<section title="data-canvas='fixed'"></section>`)).toBe(false)
    expect(hasFixedCanvas('<section data-note="x data-canvas=fixed"></section>')).toBe(false)
  })

  test('adversarial: a ">" inside a quoted value does not end the start tag early', () => {
    expect(hasFixedCanvas('<section title="a>b" data-canvas="fixed"></section>')).toBe(true)
    expect(hasFixedCanvas(`<section title='a>b' data-canvas='fixed'></section>`)).toBe(true)
  })

  test('adversarial: with a duplicated attribute the first one wins, as in an HTML parser', () => {
    expect(hasFixedCanvas(withAttributes('data-canvas="fixed" data-canvas="flex"'))).toBe(true)
    expect(hasFixedCanvas(withAttributes('data-canvas="flex" data-canvas="fixed"'))).toBe(false)
  })

  test('adversarial: newlines and tabs between attributes are fine', () => {
    expect(hasFixedCanvas('<section\n  class="peitho-slide"\n\tdata-canvas="fixed"\n>\n</section>')).toBe(true)
  })

  test('adversarial: a self-closing start tag still reads its attributes', () => {
    expect(hasFixedCanvas('<section data-canvas="fixed"/>')).toBe(true)
  })

  test('adversarial: a start tag that never closes is not fixed', () => {
    expect(hasFixedCanvas('<section data-canvas="fixed"')).toBe(false)
    expect(hasFixedCanvas('<section data-canvas="fixed')).toBe(false)
    expect(hasFixedCanvas('<section')).toBe(false)
  })

  test('adversarial: a string inside a <script> that looks like the root tag is not fixed', () => {
    const html = `<section class="peitho-slide"><script>const s = '<section data-canvas="fixed">'</script></section>`
    expect(hasFixedCanvas(html)).toBe(false)
  })

  test('adversarial: several leading comments and blank lines are all skipped', () => {
    const html = '\n<!-- one -->\n\n<!-- two: data-canvas="fixed" -->  \t<!-- three -->\n<section data-canvas="fixed"></section>'
    expect(hasFixedCanvas(html)).toBe(true)
    expect(hasFixedCanvas(html.replace('<section data-canvas="fixed">', '<section>'))).toBe(false)
  })

  test('adversarial: a comment that never closes swallows the rest, so nothing is fixed', () => {
    expect(hasFixedCanvas('<!-- <section data-canvas="fixed"></section>')).toBe(false)
  })

  test('adversarial: a comment after the root tag is irrelevant', () => {
    expect(hasFixedCanvas('<section class="peitho-slide"><!-- data-canvas="fixed" --></section>')).toBe(false)
  })

  test('adversarial: emoji, CJK and other non-ASCII text around the tag does not confuse it', () => {
    expect(hasFixedCanvas('<!-- 日本語のコメント 🎮 --><section data-canvas="fixed" data-title="🎮 ゲーム"></section>')).toBe(true)
  })

  test('adversarial: pathological input finishes quickly instead of backtracking forever', () => {
    const started = performance.now()
    hasFixedCanvas(`<section ${'a="'.repeat(20000)}`)
    hasFixedCanvas(`<section ${`a='`.repeat(20000)}`)
    hasFixedCanvas('<!--'.repeat(20000))
    hasFixedCanvas(' '.repeat(200000))
    hasFixedCanvas(`<section ${'a '.repeat(100000)}`)
    hasFixedCanvas(`<section ${'a="b" '.repeat(50000)}>`)
    // Takes tens of milliseconds; a backtracking regression would take
    // minutes, so the budget only has to be loose enough not to flake on a
    // loaded machine.
    expect(performance.now() - started).toBeLessThan(4000)
  })

  test('property: never throws, whatever string it is handed', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary' }), html => {
      expect(typeof hasFixedCanvas(html)).toBe('boolean')
    }))
  })

  test('property: only the root start tag decides — whatever follows it changes nothing', () => {
    fc.assert(fc.property(
      fc.constantFrom('<section data-canvas="fixed">', '<section class="peitho-slide">'),
      fc.string({ unit: 'binary' }),
      (startTag, tail) => {
        expect(hasFixedCanvas(startTag + tail)).toBe(startTag.includes('data-canvas'))
      },
    ))
  })

  test('property: a leading comment, whatever it says, changes nothing', () => {
    const commentBody = fc.string({ unit: 'binary' }).filter(text => !text.includes('-->'))
    fc.assert(fc.property(
      fc.constantFrom('<section data-canvas="fixed"></section>', '<section></section>'),
      commentBody,
      (slide, body) => {
        expect(hasFixedCanvas(`<!--${body}-->${slide}`)).toBe(hasFixedCanvas(slide))
      },
    ))
  })
})

describe('mapEditAnnotations', () => {
  test('spec: Given annotated elements, Then each span is rewritten and the Markdown kept', () => {
    const html = '<h1><span data-peitho-src="4-9" data-peitho-md="Hello">Hello</span></h1><p data-peitho-src="11-30" data-peitho-md="a &quot;b&quot;">a "b"</p>'
    expect(mapEditAnnotations(html, span => ({ start: span.start + 100, end: span.end + 100 })))
      .toBe('<h1><span data-peitho-src="104-109" data-peitho-md="Hello">Hello</span></h1><p data-peitho-src="111-130" data-peitho-md="a &quot;b&quot;">a "b"</p>')
  })

  test('spec: an annotation mapped to null is removed, as stripEditAnnotations removes them', () => {
    const html = '<p data-peitho-src="11-30" data-peitho-md="x">x</p>'
    expect(mapEditAnnotations(html, () => null)).toBe(stripEditAnnotations(html))
  })

  test('adversarial: a <script> body is left alone', () => {
    const html = '<script>const s = \' data-peitho-src="1-2" data-peitho-md="x"\'</script><p data-peitho-src="1-2" data-peitho-md="x">x</p>'
    expect(mapEditAnnotations(html, span => ({ start: span.start + 1, end: span.end + 1 })))
      .toBe('<script>const s = \' data-peitho-src="1-2" data-peitho-md="x"\'</script><p data-peitho-src="2-3" data-peitho-md="x">x</p>')
  })

  test('adversarial: markup with no annotation comes back unchanged', () => {
    expect(mapEditAnnotations('<p>plain</p>', () => null)).toBe('<p>plain</p>')
    expect(mapEditAnnotations('', () => null)).toBe('')
  })
})

describe('stripEditAnnotations', () => {
  test('spec: Given a slide with annotated elements, Then the annotations are gone and the markup is otherwise the same', () => {
    const html = '<section class="peitho-slide"><h1><span data-peitho-src="4-9" data-peitho-md="Hello">Hello</span></h1>'
      + '<p data-peitho-src="11-30" data-peitho-md="a &quot;b&quot;&#10;c">a "b"\nc</p></section>'
    expect(stripEditAnnotations(html)).toBe('<section class="peitho-slide"><h1><span>Hello</span></h1><p>a "b"\nc</p></section>')
  })

  test('spec: Given two renders that differ only in byte spans, Then their stripped fragments are equal', () => {
    const before = '<p data-peitho-src="10-14" data-peitho-md="text">text</p>'
    const after = '<p data-peitho-src="25-29" data-peitho-md="text">text</p>'
    expect(stripEditAnnotations(before)).toBe(stripEditAnnotations(after))
  })

  test('adversarial: Given no annotations or an empty fragment, Then it is unchanged', () => {
    expect(stripEditAnnotations('<p>plain</p>')).toBe('<p>plain</p>')
    expect(stripEditAnnotations('')).toBe('')
  })

  test('adversarial: Given the attribute names in text or a script, Then only real attributes are removed', () => {
    const html = '<p>data-peitho-src="1-2" data-peitho-md="x" in text</p><script>const a = \' data-peitho-src="1-2" data-peitho-md="x"\'</script>'
    expect(stripEditAnnotations(html)).toBe(html)
  })

  test('adversarial: Given a layout-written data-peitho-src that is not peitho-core\'s shape, Then it is kept', () => {
    expect(stripEditAnnotations('<div data-peitho-src="custom">x</div>')).toBe('<div data-peitho-src="custom">x</div>')
  })
})

test('multiple inline headings retain separate boundaries when draft offsets are restored', () => {
  const first = '<!--peitho-edit {"start":10,"end":14,"md":"猫!"}-->'
  const second = '<!--peitho-edit {"start":20,"end":23,"md":"*B*"}-->'
  const separator = '<!--peitho-edit null-->'
  const rendered = first + '猫!' + separator + ' ' + second + '<em>B</em>'
  expect(mapEditAnnotations(rendered, ({ start, end }) => start === 10 ? { start: start - 2, end: end - 2 } : null))
    .toBe('<!--peitho-edit {"start":8,"end":12,"md":"猫!"}-->猫!' + separator + ' ' + separator + '<em>B</em>')
  expect(stripEditAnnotations(rendered)).toBe('猫! <em>B</em>')
})

test('marker literals in layout scripts, styles and attribute values are preserved', () => {
  const marker = '<!--peitho-edit null-->'
  const layout = `<section title='${marker}'><script>const example = "${marker}"</script><style>p::after { content: "${marker}" }</style><!-- ordinary --></section>`
  expect(stripEditAnnotations(layout)).toBe(layout)
  expect(mapEditAnnotations(layout, () => null)).toBe(layout)
})

test('a literal script tag in heading Markdown cannot hide the next asset from URL resolution', () => {
  const marker = String.raw`<!--peitho-edit {"start":4,"end":12,"md":"<script\u003e"}-->`
  const html = marker + '<code>&lt;script&gt;</code><img src="assets/photo.png"><script></script>'
  expect(absolutizeFragmentUrls(html, 'http://localhost/')).toBe(html.replace('assets/photo.png', 'http://localhost/assets/photo.png'))
})
