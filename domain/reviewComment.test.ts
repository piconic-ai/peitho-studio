import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import type { CritDeckSession, ReviewComment } from './critReview'
import { messagesFor } from './messages'
import type { ManifestSlide } from './render'
import { buildSlideText } from './slides'
import {
  REVIEW_AUTHOR, liveReplies, rewriteUnsent, unsentBody,
  agentCommentBody, annotatedSpan, commentSlideKey, explicitSlideKey, charSpanOfByteSpan, commentCountsBySlide, commentTargetOf, excerpt, lineRangeOf, locateQuote,
  awaitingAgentCount, newReviewComment, pollsForAgent, trimSpan, parseSourceSpan, pinOfQuote, previewPinsOf, pinProjections, regionForPin, reviewProjection, savedPinLocation, relocateTarget, reviewStatusText, sendAvailability, slideIndexOfComment, slideIndexOfLine, slideSpans, targetKindOf, targetLabel,
  utf8OffsetToIndex, editorLinesTarget, targetLines, type CommentTarget, type PendingComment, type PendingReply, type PinSpot,
  fileLinesLabel, layoutAgentLabel, layoutClickTarget, layoutHtmlFile, layoutTargetLabel, layoutTargetOfComment, lineSelectionOf, newLayoutComment, slotAtPoint, slotNameOfClasses, splitLayoutLabel, type LayoutCommentTarget, type PendingLayoutComment,
} from './reviewComment'

const bytes = (text: string) => new TextEncoder().encode(text).length

/** The byte span of the first `quote` in `source`, as peitho-core writes it. */
function byteSpanOf(source: string, quote: string) {
  const at = source.indexOf(quote)
  return { start: bytes(source.slice(0, at)), end: bytes(source.slice(0, at + quote.length)) }
}

describe('parseSourceSpan', () => {
  test('spec: Given "12-34", Then it is the byte span 12 to 34', () => {
    expect(parseSourceSpan('12-34')).toEqual({ start: 12, end: 34 })
  })

  test('spec: Given an empty span "5-5", Then it is kept', () => {
    expect(parseSourceSpan('5-5')).toEqual({ start: 5, end: 5 })
  })

  test.each([
    ['nothing', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['an end before the start', '9-3'],
    ['a negative number', '-1-3'],
    ['spaces', '1 - 3'],
    ['one number', '12'],
    ['a fraction', '1.5-3'],
    ['a number too large to be exact', '99999999999999999999-99999999999999999999'],
    ['trailing text', '1-3x'],
  ])('adversarial: Given %s, Then there is no span', (_label, value) => {
    expect(parseSourceSpan(value)).toBeNull()
  })
})

describe('utf8OffsetToIndex / charSpanOfByteSpan', () => {
  test('spec: Given ASCII only, Then bytes and indices agree', () => {
    expect(utf8OffsetToIndex('# Hello', 2)).toBe(2)
    expect(charSpanOfByteSpan('# Hello', { start: 2, end: 7 })).toEqual({ start: 2, end: 7 })
  })

  test('adversarial: Given Japanese (3 bytes each), Then the byte offset is converted to the character index', () => {
    const source = '見出し\n段落'
    expect(utf8OffsetToIndex(source, 9)).toBe(3)
    expect(charSpanOfByteSpan(source, { start: 10, end: 16 })).toEqual({ start: 4, end: 6 })
  })

  test('adversarial: Given an emoji (a surrogate pair, 4 bytes), Then the index after it counts two UTF-16 units', () => {
    const source = 'a😀b'
    expect(utf8OffsetToIndex(source, 5)).toBe(3)
    expect(source.slice(3)).toBe('b')
  })

  test('adversarial: Given a 2-byte character, Then offsets on either side of it land', () => {
    expect(utf8OffsetToIndex('é!', 2)).toBe(1)
  })

  test('adversarial: Given an offset inside a multibyte character, Then it lands nowhere', () => {
    expect(utf8OffsetToIndex('見', 1)).toBeNull()
    expect(utf8OffsetToIndex('😀', 2)).toBeNull()
  })

  test.each([
    ['past the end', 'abc', 4],
    ['negative', 'abc', -1],
    ['not an integer', 'abc', 1.5],
    ['on an empty string', '', 1],
  ])('adversarial: Given an offset %s, Then it lands nowhere', (_label, source, offset) => {
    expect(utf8OffsetToIndex(source, offset)).toBeNull()
  })

  test('adversarial: Given offset 0 of an empty string, Then it is index 0', () => {
    expect(utf8OffsetToIndex('', 0)).toBe(0)
  })

  test('adversarial: Given a span whose end is outside the source, Then there is no span', () => {
    expect(charSpanOfByteSpan('abc', { start: 1, end: 9 })).toBeNull()
  })
})

describe('annotatedSpan', () => {
  const source = '---\nlang: ja\n---\n\n# 見出し 🎉\n\n段落\n'

  test('spec: Given the byte span peitho-core wrote and its Markdown, Then it is that text in the source (frontmatter included)', () => {
    const span = annotatedSpan(source, byteSpanOf(source, '見出し 🎉'), '見出し 🎉')
    expect(span).not.toBeNull()
    expect(source.slice(span!.start, span!.end)).toBe('見出し 🎉')
  })

  test('adversarial: Given a span whose bytes are not the Markdown (an include-expanded source), Then there is no span', () => {
    expect(annotatedSpan(source, byteSpanOf(source, '段落'), '見出し 🎉')).toBeNull()
  })

  test('adversarial: Given a span in the middle of a character, Then there is no span', () => {
    expect(annotatedSpan(source, { start: 20, end: 22 }, '見')).toBeNull()
  })
})

describe('lineRangeOf', () => {
  const source = 'one\ntwo\nthree\n'

  test('spec: Given a span on the second line, Then it is line 2', () => {
    expect(lineRangeOf(source, { start: 4, end: 7 })).toEqual({ start: 2, end: 2 })
  })

  test('spec: Given a span over two lines, Then both lines are covered', () => {
    expect(lineRangeOf(source, { start: 4, end: 13 })).toEqual({ start: 2, end: 3 })
  })

  test('adversarial: Given a span that ends right after a line break, Then the next line is not included', () => {
    expect(lineRangeOf(source, { start: 0, end: 4 })).toEqual({ start: 1, end: 1 })
  })

  test('adversarial: Given CRLF line endings, Then lines are counted the same', () => {
    expect(lineRangeOf('a\r\nb\r\nc', { start: 3, end: 4 })).toEqual({ start: 2, end: 2 })
    expect(lineRangeOf('a\r\nb\r\nc', { start: 0, end: 3 })).toEqual({ start: 1, end: 1 })
  })

  test('adversarial: Given an empty span, Then it is the line it sits on', () => {
    expect(lineRangeOf(source, { start: 8, end: 8 })).toEqual({ start: 3, end: 3 })
  })

  test('adversarial: Given an empty source, Then it is line 1', () => {
    expect(lineRangeOf('', { start: 0, end: 0 })).toEqual({ start: 1, end: 1 })
  })

  test('adversarial: Given a span outside the source or reversed, Then it is clamped rather than thrown on', () => {
    expect(lineRangeOf(source, { start: 100, end: 200 })).toEqual({ start: 4, end: 4 })
    expect(lineRangeOf(source, { start: 5, end: 2 })).toEqual({ start: 2, end: 2 })
    expect(lineRangeOf(source, { start: -3, end: 2 })).toEqual({ start: 1, end: 1 })
  })

  test('adversarial: Given multibyte text before the span, Then lines still count by line breaks', () => {
    const text = '見出し\n😀 段落\n'
    expect(lineRangeOf(text, { start: text.indexOf('段落'), end: text.indexOf('段落') + 2 })).toEqual({ start: 2, end: 2 })
  })
})

describe('locateQuote', () => {
  const source = '- a\n- b\n- a\n'
  const whole = { start: 0, end: source.length }

  test('spec: Given one occurrence, Then it is found', () => {
    expect(locateQuote(source, 'b', whole, 0)).toEqual({ start: 6, end: 7 })
  })

  test('adversarial: Given the same Markdown twice, Then the occurrence nearest the hint is chosen', () => {
    expect(locateQuote(source, 'a', whole, 0)).toEqual({ start: 2, end: 3 })
    expect(locateQuote(source, 'a', whole, 11)).toEqual({ start: 10, end: 11 })
  })

  test('adversarial: Given a tie, Then the earlier occurrence wins', () => {
    expect(locateQuote(source, 'a', whole, 6)).toEqual({ start: 2, end: 3 })
  })

  test('adversarial: Given a range that excludes the only occurrence, Then nothing is found', () => {
    expect(locateQuote(source, 'b', { start: 8, end: source.length }, 0)).toBeNull()
  })

  test('adversarial: Given a quote that runs past the end of the range, Then it is not taken', () => {
    expect(locateQuote(source, '- b', { start: 0, end: 6 }, 0)).toBeNull()
  })

  test('adversarial: Given an empty quote or a missing one, Then nothing is found', () => {
    expect(locateQuote(source, '', whole, 0)).toBeNull()
    expect(locateQuote(source, 'zzz', whole, 0)).toBeNull()
  })
})

describe('relocateTarget', () => {
  const heading: CommentTarget = { kind: 'heading', text: 'Title', quote: 'Title', offsetInSlide: 2 }

  test('spec: Given lines were added before the slide, When the target is looked up again, Then it still points at its heading', () => {
    const before = '# Title\n'
    const after = 'New intro\n\n---\n\n# Title\n'
    const slide = { start: after.indexOf('# Title'), end: after.length }
    const span = relocateTarget(after, slide, heading)
    expect(after.slice(span!.start, span!.end)).toBe('Title')
    expect(lineRangeOf(after, span!)).toEqual({ start: 5, end: 5 })
    expect(before).not.toBe(after)
  })

  test('adversarial: Given the same Markdown on another slide too, Then the one in its own slide is chosen', () => {
    const source = '# Title\n\n---\n\n# Title\n'
    const second = { start: source.lastIndexOf('# Title'), end: source.length }
    expect(relocateTarget(source, second, heading)).toEqual({ start: second.start + 2, end: second.start + 7 })
  })

  test('adversarial: Given the Markdown is gone from its slide but the same text is on another, Then it is not taken from there', () => {
    const source = '# Other\n\n---\n\n# Title\n'
    const first = { start: 0, end: source.indexOf('---') }
    expect(relocateTarget(source, first, heading)).toBeNull()
  })

  test('adversarial: Given no slide span, Then the whole source is searched', () => {
    const source = '# Other\n\n---\n\n# Title\n'
    expect(relocateTarget(source, null, heading)).toEqual({ start: source.lastIndexOf('Title'), end: source.lastIndexOf('Title') + 5 })
  })

  test('adversarial: Given the Markdown was edited away, Then there is nothing to point at', () => {
    expect(relocateTarget('# Renamed\n', { start: 0, end: 10 }, heading)).toBeNull()
  })

  test('adversarial: Given a whole-slide target, Then there is no element to point at', () => {
    expect(relocateTarget('# Title\n', null, { kind: 'slide', text: '', quote: '', offsetInSlide: 0 })).toBeNull()
  })
})

describe('targetKindOf', () => {
  test.each([
    ['H1', null, 'heading'],
    ['h3', 'SECTION', 'heading'],
    ['SPAN', 'H2', 'heading'],
    ['P', 'DIV', 'paragraph'],
    ['LI', 'UL', 'listItem'],
    ['TD', 'TR', 'tableCell'],
    ['TH', 'TR', 'tableCell'],
  ] as const)('spec: Given a %s inside %p, Then it is a %s', (tag, parent, kind) => {
    expect(targetKindOf(tag, parent)).toBe(kind)
  })

  test.each([
    ['a SPAN outside a heading', 'SPAN', 'P'],
    ['an image', 'IMG', 'P'],
    ['an empty tag name', '', null],
  ])('adversarial: Given %s, Then it counts as the whole slide', (_label, tag, parent) => {
    expect(targetKindOf(tag, parent)).toBe('slide')
  })
})

describe('excerpt / targetLabel', () => {
  test('spec: Given a heading, Then the label names the slide, the kind and its text', () => {
    expect(targetLabel(2, { kind: 'heading', text: 'Markdown is the source' })).toBe('Slide 2 › heading "Markdown is the source"')
  })

  test.each([
    ['paragraph', 'Some text', 'Slide 1 › paragraph "Some text"'],
    ['listItem', 'A point', 'Slide 1 › list item "A point"'],
    ['tableCell', '42', 'Slide 1 › table cell "42"'],
  ] as const)('spec: Given a %s, Then the label reads %p', (kind, text, label) => {
    expect(targetLabel(1, { kind, text })).toBe(label)
  })

  test('spec: Given the whole slide, Then the label is the slide alone', () => {
    expect(targetLabel(3, { kind: 'slide', text: 'ignored' })).toBe('Slide 3')
  })

  test('adversarial: Given long text, Then it is cut with an ellipsis', () => {
    const label = targetLabel(1, { kind: 'paragraph', text: 'x'.repeat(100) })
    expect(label).toBe(`Slide 1 › paragraph "${'x'.repeat(29)}…"`)
  })

  test('adversarial: Given text with line breaks and runs of spaces, Then it is shown on one line', () => {
    expect(excerpt('  one\n two\t\tthree  ')).toBe('one two three')
  })

  test('adversarial: Given emoji at the cut, Then no emoji is split in half', () => {
    const cut = excerpt('😀'.repeat(40), 5)
    expect(cut).toBe('😀😀😀😀…')
  })

  test('adversarial: Given empty text, Then the quotes are empty', () => {
    expect(targetLabel(1, { kind: 'paragraph', text: '' })).toBe('Slide 1 › paragraph ""')
  })

  test('adversarial: Given a maximum of zero, Then only the ellipsis is left', () => {
    expect(excerpt('abc', 0)).toBe('…')
  })
})

describe('agentCommentBody', () => {
  test('spec: Given a label and a comment, Then the agent reads the target first', () => {
    expect(agentCommentBody('Slide 2 › heading "Hi"', 'Make it bigger')).toBe('[Slide 2 › heading "Hi"] Make it bigger')
  })

  test('adversarial: Given surrounding whitespace, Then it is trimmed', () => {
    expect(agentCommentBody('Slide 1', '  Fix\n')).toBe('[Slide 1] Fix')
  })
})

describe('trimSpan', () => {
  test('spec: Given a slide\'s text with blank lines around it, Then only its content is left', () => {
    const source = '---\n\n# Hi\n\ntext\n\n---'
    const span = trimSpan(source, { start: 4, end: source.length - 3 })
    expect(source.slice(span.start, span.end)).toBe('# Hi\n\ntext')
  })

  test('adversarial: Given an all-blank or empty span, Then it shrinks to nothing at its start', () => {
    expect(trimSpan('a \n\n b', { start: 1, end: 5 })).toEqual({ start: 5, end: 5 })
    expect(trimSpan('abc', { start: 2, end: 2 })).toEqual({ start: 2, end: 2 })
  })
})

describe('newReviewComment', () => {
  const source = '---\nlang: en\n---\n\n# Hello\n\nSome text\n\n---\n\n# Second\n'
  const firstSlide = { start: source.indexOf('# Hello'), end: source.indexOf('---', 20) }
  const pending = (target: CommentTarget): PendingComment => ({ id: 'p1', slideKey: 'hello', target, pin: null, body: 'Make it bigger', createdAt: '2026-09-29T00:00:00Z' })

  test('spec: Given a comment on a heading, When it is sent, Then crit gets the heading\'s line, its Markdown and the labelled comment', () => {
    const comment = newReviewComment(pending({ kind: 'heading', text: 'Hello', quote: 'Hello', offsetInSlide: 2 }), source, firstSlide, 1)
    expect(comment).toEqual({
      startLine: 5, endLine: 5, body: '[Slide 1 (heading-v1 2320:) › heading "Hello"] Make it bigger', quote: 'Hello', author: 'Peitho Studio',
    })
  })

  test('spec: Given a comment on the whole slide, When it is sent, Then it covers the slide\'s lines with no quote', () => {
    const comment = newReviewComment(pending({ kind: 'slide', text: '', quote: '', offsetInSlide: 0 }), source, firstSlide, 1)
    expect(comment).toMatchObject({ startLine: 5, endLine: 7, quote: '', body: '[Slide 1] Make it bigger' })
  })

  test('spec: Given a slide that sets its key, When a comment on it is sent, Then its label names the key', () => {
    const text = '<!-- {"key":"hello"} -->\n# Hello\n'
    const comment = newReviewComment(pending({ kind: 'heading', text: 'Hello', quote: 'Hello', offsetInSlide: 2 }), text, { start: 0, end: text.length }, 3)
    expect(comment).toMatchObject({ startLine: 2, endLine: 2, body: '[Slide 3 (key: hello) (heading-v1 2320:) › heading "Hello"] Make it bigger' })
  })

  test('adversarial: Given the commented Markdown was edited away, When it is sent, Then it falls back to its slide', () => {
    const comment = newReviewComment(pending({ kind: 'paragraph', text: 'Gone', quote: 'Gone', offsetInSlide: 0 }), source, firstSlide, 1)
    expect(comment).toMatchObject({ startLine: 5, endLine: 7, quote: '', body: '[Slide 1 › paragraph "Gone"] Make it bigger' })
  })

  test('adversarial: Given its Markdown left its slide for another one, When it is sent, Then its lines stay on its own slide, as its label says', () => {
    const text = '# Other\n\n---\n\n# Title\n'
    const first = { start: 0, end: text.indexOf('---') }
    const comment = newReviewComment(pending({ kind: 'heading', text: 'Title', quote: 'Title', offsetInSlide: 2 }), text, first, 1)
    expect(comment).toMatchObject({ startLine: 1, endLine: 1, quote: '', body: '[Slide 1 › heading "Title"] Make it bigger' })
  })

  test('adversarial: Given its slide and Markdown are both gone, When it is sent, Then it lands on line 1 with its label', () => {
    const comment = newReviewComment(pending({ kind: 'paragraph', text: 'Gone', quote: 'Gone', offsetInSlide: 0 }), source, null, 4)
    expect(comment).toMatchObject({ startLine: 1, endLine: 1, quote: '' })
  })

  test('adversarial: Given a multi-line paragraph, When it is sent, Then both lines are covered', () => {
    const text = '# T\n\nline one\nline two\n'
    const comment = newReviewComment(pending({ kind: 'paragraph', text: 'line one line two', quote: 'line one\nline two', offsetInSlide: 5 }), text, { start: 0, end: text.length }, 1)
    expect(comment).toMatchObject({ startLine: 3, endLine: 4, quote: 'line one\nline two' })
  })
})

describe('explicitSlideKey / commentSlideKey', () => {
  const source = '<!-- {"key":"intro","time":"1m"} -->\n# Hi\n\n---\n\n# Plain\n'
  const keyed = { start: 0, end: source.indexOf('---') }
  const plain = { start: source.indexOf('# Plain'), end: source.length }

  test('spec: Given a slide that sets its key, Then that key is named', () => {
    expect(explicitSlideKey(source, keyed, 'intro')).toBe('intro')
    expect(explicitSlideKey('<!-- { "key" : "a_1" } -->\n# A', { start: 0, end: 30 }, 'a_1')).toBe('a_1')
  })

  test.each([
    ['a slide that sets no key', plain, 'plain'],
    ['a key other than the one the slide sets', keyed, 'other'],
    ['no slide', null, 'intro'],
    ['a placeholder key', keyed, 'placeholder:0'],
    ['an empty key', keyed, ''],
    ['a key that would end the label early', keyed, 'a)b'],
  ])('adversarial: Given %s, Then no key is named', (_label, span, key) => {
    expect(explicitSlideKey(source, span, key)).toBeNull()
  })

  test('spec: Given a label that names a key, Then the key comes back out', () => {
    expect(commentSlideKey('[Slide 4 (key: new-slide-4) › heading "Hi"] Bigger')).toBe('new-slide-4')
    expect(commentSlideKey('[Slide 12 (key: intro)] Bigger')).toBe('intro')
  })

  test.each([
    ['a label without a key', '[Slide 4 › heading "Hi"] Bigger'],
    ['a key in the text, not the label', 'Bigger (key: intro)'],
    ['an empty body', ''],
    ['a key with a character keys never have', '[Slide 4 (key: a b)] x'],
  ])('adversarial: Given %s, Then no key is read', (_label, body) => {
    expect(commentSlideKey(body)).toBeNull()
  })
})

describe('slideIndexOfLine / commentCountsBySlide', () => {
  const source = '# One\n\n---\n\n# Two\ntext\n'
  const slides = [
    { key: 'one', span: { start: 0, end: source.indexOf('---') } },
    { key: 'two', span: { start: source.indexOf('# Two'), end: source.length } },
  ]
  const sent = (start: number, resolved = false): ReviewComment => ({
    id: `c${String(start)}`, place: { kind: 'deck' }, lines: { start, end: start }, body: 'b', quote: null, author: 'Peitho Studio', resolved, replies: [], createdAt: null,
  })

  test('spec: Given line 5 is in the second slide, Then that slide is found', () => {
    expect(slideIndexOfLine(source, slides.map(s => s.span), 5)).toBe(1)
  })

  test.each([
    ['line 0', 0],
    ['a negative line', -2],
    ['a line past the end', 99],
    ['a separator line between slides', 3],
  ])('adversarial: Given %s, Then no slide is found', (_label, line) => {
    expect(slideIndexOfLine(source, slides.map(s => s.span), line)).toBeNull()
  })

  test('spec: Given unsent comments and unresolved ones in crit, Then each slide counts its own', () => {
    expect(commentCountsBySlide(source, slides, [{ slideKey: 'one' }, { slideKey: 'one' }], [sent(5), sent(6)])).toEqual({ one: 2, two: 2 })
  })

  test('adversarial: Given resolved, whole-file and out-of-range comments, Then they are not counted', () => {
    const wholeFile: ReviewComment = { ...sent(1), lines: null }
    expect(commentCountsBySlide(source, slides, [], [sent(5, true), wholeFile, sent(99)])).toEqual({})
  })

  test('spec: Given crit moved a comment\'s lines onto another slide, When its label names its slide\'s key, Then it stays on that slide', () => {
    const moved: ReviewComment = { ...sent(5), body: '[Slide 1 (key: one)] b' }
    expect(slideIndexOfComment(source, slides, moved)).toBe(0)
    expect(commentCountsBySlide(source, slides, [], [moved])).toEqual({ one: 1 })
  })

  test('adversarial: Given a label naming a key no slide has any more, or a whole-file comment, Then its line decides, or nothing does', () => {
    expect(slideIndexOfComment(source, slides, { ...sent(5), body: '[Slide 1 (key: gone)] b' })).toBe(1)
    expect(slideIndexOfComment(source, slides, { ...sent(1), body: '[Slide 1 (key: gone)] b', lines: null })).toBeNull()
    expect(slideIndexOfComment(source, slides, { ...sent(1), body: '[Slide 1 (key: one)] b', lines: null })).toBe(0)
  })

  test('adversarial: Given no slides at all, Then only unsent comments are counted', () => {
    expect(commentCountsBySlide('', [], [{ slideKey: 'x' }], [sent(1)])).toEqual({ x: 1 })
  })
})

const manifestSlide = (key: string, index: number): ManifestSlide => ({
  index, key, src: '', hasNotes: false, skip: false, revealSteps: 1, text: { title: key, body: '', code: '' },
})

describe('slideSpans', () => {
  test('spec: Given two rendered slides, Then each has its manifest key and its text\'s span', () => {
    const source = '---\nlang: en\n---\n# One\n\n---\n\n# Two\n'
    const spans = slideSpans(source, [manifestSlide('one', 0), manifestSlide('two', 1)])
    expect(spans.map(s => s.key)).toEqual(['one', 'two'])
    expect(source.slice(spans[0].span.start, spans[0].span.end)).toBe('# One\n\n')
    expect(source.slice(spans[1].span.start, spans[1].span.end)).toBe('\n# Two\n')
  })

  test('adversarial: Given a draft slide between rendered ones, Then it keeps its own key and the next slide keeps its manifest key', () => {
    const source = '# One\n\n---\n\n<!-- {"key":"wip","draft":true} -->\n# Draft\n\n---\n\n# Two\n'
    expect(slideSpans(source, [manifestSlide('one', 0), manifestSlide('two', 1)]).map(s => s.key)).toEqual(['one', 'wip', 'two'])
  })

  test('adversarial: Given a draft slide without a key, Then it is filed under its placeholder key', () => {
    const source = '# One\n\n---\n\n<!-- {"draft":true} -->\n# Draft\n'
    expect(slideSpans(source, [manifestSlide('one', 0)]).map(s => s.key)).toEqual(['one', 'placeholder:1'])
  })

  test('spec: Given the middle slide was isolated from the render, Then it keeps its own key and span, and the slide after it keeps its manifest key and its own text', () => {
    const source = '# One\n\n---\n\n<!-- {"key":"two"} -->\n# Two\n\nBROKEN\n\n---\n\n# Three\n'
    const error = { kind: 'Arity', line: 8, originFile: null, message: 'm', help: 'h', headline: "slide 2 ('two'), line 8: m", slide: { number: 2, key: 'two' } }
    const spans = slideSpans(source, [manifestSlide('one', 0), manifestSlide('three', 1)], new Map([[1, error]]))
    expect(spans.map(s => s.key)).toEqual(['one', 'two', 'three'])
    expect(source.slice(spans[1].span.start, spans[1].span.end)).toBe('\n<!-- {"key":"two"} -->\n# Two\n\nBROKEN\n\n')
    expect(source.slice(spans[2].span.start, spans[2].span.end)).toBe('\n# Three\n')
  })

  test('adversarial: Given an empty deck, Then there are no slides', () => {
    expect(slideSpans('', [])).toEqual([])
  })
})

describe('commentTargetOf', () => {
  const source = '# Title\n\n- same\n\n---\n\n# Next\n\n- same\n'
  const second = { start: source.indexOf('# Next'), end: source.length }

  test('spec: Given a click on an annotated list item, Then the target is that item, placed within its slide', () => {
    const hit = { kind: 'listItem' as const, text: 'same', byteSpan: byteSpanOf(source.slice(second.start), 'same'), quote: 'same' }
    hit.byteSpan = { start: hit.byteSpan.start + second.start, end: hit.byteSpan.end + second.start }
    expect(commentTargetOf(source, second, hit)).toEqual({ kind: 'listItem', text: 'same', quote: 'same', offsetInSlide: '# Next\n\n- '.length })
  })

  test('spec: Given a click on nothing annotated, Then the target is the whole slide', () => {
    expect(commentTargetOf(source, second, null)).toEqual({ kind: 'slide', text: '', quote: '', offsetInSlide: 0 })
  })

  test('adversarial: Given byte spans that don\'t match the source (an included deck), Then the item is found by its Markdown in its slide', () => {
    const hit = { kind: 'listItem' as const, text: 'same', byteSpan: { start: 0, end: 4 }, quote: 'same' }
    expect(commentTargetOf(source, second, hit)).toMatchObject({ kind: 'listItem', offsetInSlide: '# Next\n\n- '.length })
  })

  test('adversarial: Given a Markdown that is nowhere in the source, Then the target is the whole slide', () => {
    const hit = { kind: 'paragraph' as const, text: 'x', byteSpan: null, quote: 'nowhere' }
    expect(commentTargetOf(source, second, hit).kind).toBe('slide')
  })

  test('adversarial: Given an annotated element with an empty Markdown, Then the target is the whole slide', () => {
    expect(commentTargetOf(source, second, { kind: 'paragraph', text: '', byteSpan: { start: 0, end: 0 }, quote: '' }).kind).toBe('slide')
  })

  test('adversarial: Given no slide span, Then the element is placed from the start of the source', () => {
    const hit = { kind: 'heading' as const, text: 'Title', byteSpan: { start: 2, end: 7 }, quote: 'Title' }
    expect(commentTargetOf(source, null, hit)).toMatchObject({ kind: 'heading', offsetInSlide: 2 })
  })
})

describe('pollsForAgent', () => {
  test('spec: Given no agent seen waiting, with or without a session, Then Studio keeps checking', () => {
    for (const kind of ['agent-not-waiting', 'no-session', 'several-sessions'] as const) {
      expect(pollsForAgent({ kind })).toBe(true)
    }
  })

  test('adversarial: Given an agent waiting, or a send running, Then nothing is polled', () => {
    for (const kind of ['ready', 'sending', 'nothing-to-send'] as const) {
      expect(pollsForAgent({ kind })).toBe(false)
    }
  })
})

describe('sendAvailability', () => {
  const found = (agentWaiting: boolean): CritDeckSession => ({ kind: 'found', id: 's', port: 1, file: 'deck.md', reviewRound: 1, agentWaiting })

  test('spec: Given an agent waiting and unsent comments, Then they can be sent', () => {
    expect(sendAvailability(found(true), 2, false)).toEqual({ kind: 'ready' })
  })

  test('spec: Given the agent is not waiting, Then sending waits for it, whatever is unsent', () => {
    expect(sendAvailability(found(false), 2, false)).toEqual({ kind: 'agent-not-waiting' })
    expect(sendAvailability(found(false), 0, false)).toEqual({ kind: 'agent-not-waiting' })
  })

  test.each([
    ['nothing unsent', found(true), 0, false, 'nothing-to-send'],
    ['a send in flight', found(true), 3, true, 'sending'],
    ['no session', { kind: 'none' } as CritDeckSession, 1, false, 'no-session'],
    ['a session not yet asked for', null, 1, false, 'no-session'],
    ['several sessions', { kind: 'ambiguous', ids: ['a', 'b'] } as CritDeckSession, 1, false, 'several-sessions'],
    ['a send in flight with no session', null, 1, true, 'sending'],
  ])('adversarial: Given %s, Then it is %s', (_label, session, unsent, sending, kind) => {
    expect(sendAvailability(session, unsent, sending).kind as string).toBe(kind)
  })
})

describe('reviewStatusText', () => {
  const en = messagesFor('en')

  test.each([
    ['ready', 0, false, false, ''],
    ['sending', 1, false, false, en.sendingToAgent],
    ['nothing-to-send', 0, false, false, en.commentHint],
    ['no-session', 0, false, false, en.commentHint],
    ['no-session', 2, false, false, en.sendNeedsSession],
    ['agent-not-waiting', 1, false, false, en.sendNeedsAgent],
    ['agent-not-waiting', 0, true, false, ''],
    ['several-sessions', 1, false, false, en.sendNeedsOneSession],
  ] as const)('spec: Given %s with %d unsent (agent seen: %p, threads: %p), Then the status is %p', (kind, unsent, agentSeen, threads, text) => {
    expect(reviewStatusText(en, { kind }, unsent, false, agentSeen, threads)).toBe(text)
  })

  test('spec: Given threads listed, Then the how-to hint is left out', () => {
    expect(reviewStatusText(en, { kind: 'nothing-to-send' }, 0, false, true, true)).toBe('')
    expect(reviewStatusText(en, { kind: 'no-session' }, 0, false, false, true)).toBe('')
  })

  test('adversarial: Given Studio still starting the session, Then that wins over every other state', () => {
    for (const kind of ['agent-not-waiting', 'no-session', 'several-sessions'] as const) {
      expect(reviewStatusText(en, { kind }, 0, true, false, false)).toBe(en.startingReview)
    }
  })
})

describe('pinOfQuote', () => {
  test('spec: Given the Markdown commented on, Then the pin sits on its element\'s top-left corner', () => {
    expect(pinOfQuote('# Hi')).toEqual({ x: 0.02, y: 0.06, anchor: { quote: '# Hi', x: 0, y: 0 } })
  })

  test.each([['no quote', null], ['an empty quote', '']])('adversarial: Given %s, Then the pin sits on the slide\'s corner', (_label, quote) => {
    expect(pinOfQuote(quote)).toEqual({ x: 0.02, y: 0.06, anchor: null })
  })
})

describe('savedPinLocation', () => {
  const quote = '同じ'
  const second = { start: 5, end: 5 }
  const comment = { quote, lines: second, body: 'Review', author: 'Agent' }
  const before = '😀\n\n# 同じ\n\n## 同じ\n'
  const inserted = '導入\n\n'

  test('Given a comment created after saving, Then its complete creation line identifies the first heading in the round', () => {
    const projection = reviewProjection(before, inserted + before)
    expect(savedPinLocation({ ...comment, anchor: '# 同じ' }, projection)).toEqual({ source: inserted + before, lines: second })
    expect(savedPinLocation({ ...comment, anchor: '## 同じ' }, projection)).toEqual({ source: before, lines: second })
    expect(savedPinLocation({ ...comment, anchor: '### 同じ' }, projection)).toBeNull()
  })

  test('Given a stale crit anchor and a third mention after sending, Then neither new nor rank-only records jump to the wrong heading', () => {
    const round = 'Intro\n## 同じ\n'
    const created = 'Intro\n# 同じ\n## 同じ\n'
    const disk = created.replace('Intro', 'Intro: 同じ')
    const target: CommentTarget = { kind: 'heading', text: quote, quote, offsetInSlide: created.indexOf(quote) }
    const sent = newReviewComment({ id: 'p', slideKey: 's', target, pin: null, body: 'Review', createdAt: '' }, created, { start: 0, end: created.length }, 1)
    const lines = { start: 2, end: 2 }
    expect(sent).toMatchObject({ startLine: 2, endLine: 2, quote, body: '[Slide 1 (heading-v1 2320:) › heading "同じ"] Review' })
    const projection = reviewProjection(round, disk)
    const old = { ...sent, body: '[Slide 1 (line match 1 of 2) › heading "同じ"] Review' }
    for (const version of [sent, old]) {
      expect(savedPinLocation({ ...version, lines, anchor: '## 同じ' }, projection)).toBeNull()
    }
    expect(savedPinLocation({ ...sent, lines, anchor: '# 同じ' }, projection)).toEqual({ source: disk, lines })
    // With no independent witness, even a correct anchor is indistinguishable from a stale one here.
    expect(savedPinLocation({ ...old, lines, anchor: '# 同じ' }, projection)).toBeNull()
    expect(savedPinLocation({ ...old, lines, anchor: '# 同じ' }, reviewProjection('Intro\n# Original\n', disk))).toEqual({ source: disk, lines })
  })

  test('Given heading syntax surrounds a Unicode quote, Then its complete line is checked byte for byte even without a rank', () => {
    const source = 'Intro\n ## 見出し ] ()  ##  \r\n'
    const quote = '見出し ] ()'
    const target: CommentTarget = { kind: 'heading', text: quote, quote, offsetInSlide: source.indexOf(quote) }
    const sent = newReviewComment({ id: 'p', slideKey: 's', target, pin: null, body: 'Review', createdAt: '' }, source, { start: 0, end: source.length }, 1)
    const lines = { start: 2, end: 2 }
    const projection = reviewProjection('', source)
    expect(sent).toMatchObject({ quote, startLine: 2, endLine: 2 })
    const anchor = source.split('\n')[1]
    expect(savedPinLocation({ ...sent, lines, anchor }, projection)).toEqual({ source, lines })
    expect(savedPinLocation({ ...sent, lines, anchor: anchor.trim() }, projection)).toBeNull()
    expect(savedPinLocation({ ...sent, lines, anchor: null }, projection)).toEqual({ source, lines })
  })

  test('Given a comment on a renamed heading exists only in the saved file, Then its source survives a later draft and reflow', () => {
    const round = 'before\n# Original\nafter'
    const disk = round.replace('Original', '改名')
    const live = disk.replace('before', 'edited introduction').replace('after', 'edited ending')
    const location = savedPinLocation({ ...comment, lines: { start: 2, end: 2 }, quote: '改名', anchor: '# 改名' }, reviewProjection(round, disk))
    expect(location).toEqual({ source: disk, lines: { start: 2, end: 2 } })
    if (!location) throw new Error('missing saved heading')
    const anchor = { location, quote: '改名', x: 0, y: 0 }
    const region = { quote: '改名', byteSpan: byteSpanOf(live, '改名') }
    expect(regionForPin([region], anchor, reviewProjection(disk, live))).toBe(region)
    expect(regionForPin([region], anchor, reviewProjection(round, live))).toBeUndefined()
  })

  test('Given another paragraph now includes the quote, Then its count change leaves the unique complete creation line anchored', () => {
    const disk = inserted + before
    const target: CommentTarget = { kind: 'heading', text: quote, quote, offsetInSlide: disk.indexOf(quote) }
    const sent = newReviewComment({ id: 'p', slideKey: 's', target, pin: null, body: 'Review', createdAt: '' }, disk, { start: 0, end: disk.length }, 1)
    const later = disk.replace('導入', '導入にも同じ')
    const located = { ...comment, author: sent.author, body: sent.body, anchor: '# 同じ' }
    expect(savedPinLocation(located, reviewProjection(before, later))).toEqual({ source: later, lines: second })
  })

  test('Given identical complete lines, Then only a validated Studio heading rank distinguishes them', () => {
    const round = before.replace('# 同じ\n', '## 同じ\n')
    const disk = inserted + round
    const target: CommentTarget = { kind: 'heading', text: '同じ"] (line match 9 of 9)\n'.repeat(3), quote, offsetInSlide: disk.indexOf(quote) }
    const pending: PendingComment = { id: 'p', slideKey: 's', target, pin: null, body: 'Review', createdAt: '' }
    const sent = newReviewComment(pending, disk, { start: 0, end: disk.length }, 1)
    expect(sent).toMatchObject({ startLine: 5, endLine: 5, quote })
    const located = { ...comment, anchor: '## 同じ', author: sent.author, body: sent.body }
    const projection = reviewProjection(round, disk)
    expect(savedPinLocation(located, projection)).toEqual({ source: disk, lines: second })
    expect(savedPinLocation({ ...located, author: 'Agent' }, projection)).toBeNull()
    expect(savedPinLocation({ ...located, body: 'Legacy' }, projection)).toBeNull()
    expect(savedPinLocation(located, reviewProjection(round + '## 同じ\n', disk + '## 同じ\n'))).toBeNull()
  })

  test('Given crit observed the old file immediately after a Studio save, Then its stale anchor cannot select the other duplicate', () => {
    const disk = inserted + before
    const target: CommentTarget = { kind: 'heading', text: quote, quote, offsetInSlide: disk.indexOf(quote) }
    const sent = newReviewComment({ id: 'p', slideKey: 's', target, pin: null, body: 'Review', createdAt: '' }, disk, { start: 0, end: disk.length }, 1)
    expect(savedPinLocation({ ...comment, author: sent.author, body: sent.body, anchor: '## 同じ' }, reviewProjection(before, disk))).toBeNull()
  })

  test('Given crit captured the original heading when a new duplicate was inserted at its old line, Then the new first-of-two rank conflicts with the anchor', () => {
    const round = 'Intro\n## 同じ\n'
    const disk = 'Intro\n# 同じ\n## 同じ\n'
    const target: CommentTarget = { kind: 'heading', text: quote, quote, offsetInSlide: disk.indexOf(quote) }
    const sent = newReviewComment({ id: 'p', slideKey: 's', target, pin: null, body: 'Review', createdAt: '' }, disk, { start: 0, end: disk.length }, 1)
    const located = { ...sent, anchor: '## 同じ', lines: { start: 2, end: 2 } }
    expect(savedPinLocation(located, reviewProjection(round, disk))).toBeNull()
  })

  test('Given crit captured stale lines and later edits erase the other rank, Then the pin never snaps to the contradicted heading', () => {
    const round = before.replace('# 同じ\n', '## 同じ\n')
    const disk = inserted + round
    const target: CommentTarget = { kind: 'heading', text: quote, quote, offsetInSlide: disk.indexOf(quote) }
    const sent = newReviewComment({ id: 'p', slideKey: 's', target, pin: null, body: 'Review', createdAt: '' }, disk, { start: 0, end: disk.length }, 1)
    const saved = { ...comment, ...sent, lines: second, anchor: '## 同じ' }
    const reverted = round + '\nChanged ending'
    expect(savedPinLocation(saved, reviewProjection(round, reverted))).toBeNull()
    expect(savedPinLocation(saved, reviewProjection(before, (inserted + before).replace('導入', '導入にも同じ')))).toBeNull()
  })

  test('Given a saved line repeats the quote in Markdown syntax, Then the actual annotation still hosts the pin', () => {
    for (const [source, quote] of [['# #', '#'], ['1. 1', '1']]) {
      const projection = reviewProjection(source, source)
      const location = savedPinLocation({ ...comment, lines: { start: 1, end: 1 }, anchor: source, quote }, projection)
      expect(location).toEqual({ source, lines: { start: 1, end: 1 } })
      const region = { quote, byteSpan: { start: source.length - 1, end: source.length } }
      expect(regionForPin([region], { quote, location: location!, x: 0, y: 0 }, projection)).toBe(region)
    }
  })

  test('Given multiline CRLF anchors or previous crit responses without an anchor, Then exact source lines are preserved', () => {
    const source = 'Title\r\n  説明\r\n続き  \r\n'
    const lines = { start: 2, end: 3 }
    const quote = '説明\r\n続き'
    const saved = { ...comment, quote, lines, anchor: '  説明\r\n続き  \r' }
    const projection = reviewProjection(source, source)
    expect(savedPinLocation(saved, projection)).toEqual({ source, lines })
    expect(savedPinLocation({ ...saved, anchor: saved.anchor.trim() }, projection)).toBeNull()
    expect(savedPinLocation({ ...comment, quote, lines }, projection)).toEqual({ source, lines })
    expect(savedPinLocation({ ...comment, quote, lines: { start: 2, end: 99 } }, projection)).toBeNull()
  })
})

describe('regionForPin', () => {
  const quote = '同じ'
  const source = '😀\n<!-- 同じ -->\n# 同じ\n## 同じ\n'
  const headingAt = (prefix: string) => {
    const start = bytes(prefix)
    return { quote, byteSpan: { start, end: start + bytes(quote) } }
  }
  const first = headingAt('😀\n<!-- 同じ -->\n# ')
  const second = headingAt('😀\n<!-- 同じ -->\n# 同じ\n## ')
  const regions = [first, second]
  const anchor = { quote, x: 0, y: 0 }
  const atLine = (source: string, start: number, end = start) => ({ ...anchor, location: { source, lines: { start, end } } })

  test('Given identical headings and an unannotated copy, Then the saved lines identify the second rendered heading', () => {
    expect(regionForPin(regions, atLine(source, 4), reviewProjection(source, source))).toBe(second)
    expect(regionForPin(regions, atLine(source, 2), reviewProjection(source, source))).toBeUndefined()
  })

  test('Given stale bytes, changed lines, or two matches on the same lines, Then the pin keeps its fallback position', () => {
    const onFourthLine = atLine(source, 4)
    expect(regionForPin(regions, onFourthLine, reviewProjection(source, source.replace('## 同じ', '## 別物')))).toBeUndefined()
    expect(regionForPin(regions, atLine(source, 4, 5), reviewProjection(source, source))).toBeUndefined()
    const sameLine = '# 同じ 同じ'
    expect(regionForPin([headingAt('# '), headingAt('# 同じ ')], atLine(sameLine, 1), reviewProjection(sameLine, sameLine))).toBeUndefined()
  })

  test('Given a draft inserts lines before both headings, Then the second heading stays anchored before and after saving the draft', () => {
    const live = '前書き\n\n' + source
    const shifted = regions.map(region => ({ ...region, byteSpan: {
      start: region.byteSpan.start + bytes('前書き\n\n'), end: region.byteSpan.end + bytes('前書き\n\n'),
    } }))
    expect(regionForPin(shifted, atLine(source, 4), reviewProjection(source, live))).toBe(shifted[1])
  })

  test('Given either identical copy could have been deleted or a round has no snapshot, Then no live region is guessed', () => {
    const one = '# 同じ\n'
    const remaining = [{ quote, byteSpan: byteSpanOf(one, quote) }]
    for (const line of [1, 2]) {
      const saved = atLine(one + one, line)
      expect(regionForPin(remaining, saved, reviewProjection(one + one, one))).toBeUndefined()
      expect(regionForPin(remaining, saved, null)).toBeUndefined()
    }
  })

  test('Given an identical heading was inserted, Then ambiguity on the original side also prevents relocation', () => {
    const heading = '# 同じ\n'
    const original = heading.repeat(2)
    const live = heading.repeat(3)
    const regions = [0, 1, 2].map(index => headingAt(heading.repeat(index) + '# '))
    expect(regionForPin(regions, atLine(original, 2), reviewProjection(original, live))).toBeUndefined()
  })

  test('Given edits surround an unchanged heading, Then its complete line must occur uniquely on both sides', () => {
    const round = 'before\n# 同じ\nafter'
    const live = 'new introduction\n\n# 同じ\nnew ending'
    const region = headingAt('new introduction\n\n# ')
    expect(regionForPin([region], atLine(round, 2), reviewProjection(round, live))).toBe(region)
    for (const original of [round + '\n# 同じ', round]) {
      const duplicate = live + '\n# 同じ'
      expect(regionForPin([region], atLine(original, 2), reviewProjection(original, duplicate))).toBeUndefined()
    }
    const twoBefore = round + '\n# 同じ'
    expect(regionForPin([region], atLine(twoBefore, 2), reviewProjection(twoBefore, live))).toBeUndefined()
  })

  test('Given old quote-only and window-local occurrence anchors, Then they retain their original region selection', () => {
    expect(regionForPin(regions, anchor, reviewProjection(source, source))).toBe(first)
    expect(regionForPin(regions, { ...anchor, occurrence: 1 }, reviewProjection(source, source))).toBe(second)
  })
})

describe('pinProjections', () => {
  test('Given saved pins from two revisions and a window-local pin, Then only the two distinct sources need a projection', () => {
    const pin = { id: 'p', number: 1, sent: true, x: 0, y: 0 }
    const anchor = { quote: 'A', x: 0, y: 0 }
    const saved = (source: string) => ({ ...pin, anchor: { ...anchor, location: { source, lines: { start: 1, end: 1 } } } })
    const live = 'live'
    const pins = [saved('round'), saved('disk'), saved('disk'), { ...pin, anchor }, { ...pin, anchor: null }]
    expect(pinProjections(pins, live)).toEqual(new Map([
      ['round', reviewProjection('round', live)], ['disk', reviewProjection('disk', live)],
    ]))
    expect(pinProjections([], live).size).toBe(0)
  })
})

describe('previewPinsOf', () => {
  const target: CommentTarget = { kind: 'heading', text: 'Hi', quote: 'Hi', offsetInSlide: 0 }
  const unsent = (id: string, slideKey: string, pin: PinSpot | null): PendingComment => ({ id, slideKey, target, pin, body: 'b', createdAt: '2026-09-29T00:00:00Z' })
  const spot = (x: number, y: number): PinSpot => ({ x, y, anchor: null })
  const inCrit = (id: string, body: string, resolved = false): ReviewComment => ({
    id, place: { kind: 'deck' }, lines: { start: 1, end: 1 }, body, quote: null, author: 'Peitho Studio', resolved, replies: [], createdAt: null,
  })

  test('spec: Given a sent comment, an unsent one and the box being written on this slide, Then all three pins show, numbered in that order', () => {
    const pins = previewPinsOf(
      'a',
      [inCrit('c1', '[Slide 1] sent')],
      { '[Slide 1] sent': [{ slideKey: 'a', pin: spot(0.1, 0.2) }] },
      [unsent('p1', 'a', spot(0.3, 0.4))],
      { kind: 'open', slideKey: 'a', target, pin: spot(0.5, 0.6), at: { x: 0, y: 0 } },
    )
    expect(pins).toEqual([
      { id: 'sent:c1', x: 0.1, y: 0.2, anchor: null, number: 1, sent: true },
      { id: 'p1', x: 0.3, y: 0.4, anchor: null, number: 2, sent: false },
      { id: 'writing', x: 0.5, y: 0.6, anchor: null, number: 3, sent: false },
    ])
  })

  test('adversarial: Given comments on other slides, resolved ones, ones without a pin, and no selection, Then none of them shows', () => {
    const sentPins = { gone: [{ slideKey: 'a', pin: spot(0, 0) }], other: [{ slideKey: 'b', pin: spot(0, 0) }] }
    const comments = [inCrit('c1', 'gone', true), inCrit('c2', 'other'), inCrit('c3', 'unknown body')]
    const pending = [unsent('p1', 'b', spot(0, 0)), unsent('p2', 'a', null)]
    expect(previewPinsOf('a', comments, sentPins, pending, { kind: 'closed' })).toEqual([])
    expect(previewPinsOf(null, comments, sentPins, pending, { kind: 'closed' })).toEqual([])
  })

  test('spec: Given comments in crit this window did not send, Then each shows on the slide it is on, on its Markdown\'s element or the slide\'s corner', () => {
    const onHeading = { ...inCrit('c1', '[Slide 1] a'), quote: 'Hi' }
    const onSlide = inCrit('c2', '[Slide 1] b')
    const elsewhere = { ...inCrit('c3', '[Slide 2] c'), quote: 'There' }
    const slideKeyOf = (comment: ReviewComment) => (comment.id === 'c3' ? 'b' : 'a')
    const location = { source: '# Hi', lines: { start: 1, end: 1 } }
    const pins = previewPinsOf('a', [onHeading, onSlide, elsewhere], {}, [], { kind: 'closed' }, slideKeyOf, new Map([['c1', location]]))
    expect(pins).toEqual([
      { id: 'sent:c1', ...pinOfQuote('Hi', location), number: 1, sent: true },
      { id: 'sent:c2', ...pinOfQuote(null), number: 2, sent: true },
    ])
  })

  test('adversarial: Given a sent comment whose click spot this window knows, Then that spot wins over its Markdown; a resolved or unplaceable one shows none', () => {
    const known = { '[Slide 1] a': [{ slideKey: 'a', pin: spot(0.7, 0.7) }], '[Slide 1] b': [{ slideKey: 'a', pin: null }] }
    const comments = [{ ...inCrit('c1', '[Slide 1] a'), quote: 'Hi' }, inCrit('c2', '[Slide 1] b'), inCrit('c3', 'x', true), inCrit('c4', 'y')]
    const slideKeyOf = (comment: ReviewComment) => (comment.id === 'c4' ? null : 'a')
    expect(previewPinsOf('a', comments, known, [], { kind: 'closed' }, slideKeyOf).map(p => [p.id, p.x, p.anchor])).toEqual([
      ['sent:c1', 0.7, null], ['sent:c2', 0.02, null],
    ])
  })

  test('adversarial: Given two sent comments with the same body, Then each keeps its own pin, in crit\'s order', () => {
    const sentPins = { '[Slide 1] Fix': [{ slideKey: 'a', pin: spot(0.1, 0.1) }, { slideKey: 'a', pin: spot(0.9, 0.9) }] }
    const pins = previewPinsOf('a', [inCrit('c1', '[Slide 1] Fix'), inCrit('c2', '[Slide 1] Fix')], sentPins, [], { kind: 'closed' })
    expect(pins.map(p => [p.id, p.x])).toEqual([['sent:c1', 0.1], ['sent:c2', 0.9]])
  })

  test('adversarial: Given the first of two same-bodied comments had no pin, Then the second still gets its own', () => {
    const sentPins = { same: [{ slideKey: 'a', pin: null }, { slideKey: 'a', pin: spot(0.9, 0.9) }] }
    const pins = previewPinsOf('a', [inCrit('c1', 'same'), inCrit('c2', 'same')], sentPins, [], { kind: 'closed' })
    expect(pins.map(p => p.id)).toEqual(['sent:c2'])
  })

  test('adversarial: resolved duplicates consume their saved position and known spots never invoke quote fallback', () => {
    const sentPins = { same: [
      { slideKey: 'a', pin: spot(0.1, 0.1) },
      { slideKey: 'a', pin: spot(0.9, 0.9) },
      { slideKey: 'b', pin: spot(0.5, 0.5) },
    ] }
    const comments = [inCrit('c1', 'same', true), inCrit('c2', 'same'), inCrit('c3', 'same')]
    const pins = previewPinsOf('a', comments, sentPins, [], { kind: 'closed' }, () => {
      throw new Error('Known or resolved comments do not need quote fallback')
    })
    expect(pins).toEqual([{ id: 'sent:c2', ...spot(0.9, 0.9), sent: true, number: 1 }])
  })

  test('adversarial: Given a comment body like an object property name, Then it is not taken for a known pin', () => {
    expect(previewPinsOf('a', [inCrit('c1', 'constructor')], {}, [], { kind: 'closed' })).toEqual([])
  })

  test('spec: Given a pin anchored to an element, Then the pin carries its anchor to be placed on that element', () => {
    const anchored: PinSpot = { x: 0.2, y: 0.3, anchor: { quote: 'Hi', x: 0.5, y: 0.5 } }
    const pins = previewPinsOf('a', [], {}, [unsent('p1', 'a', anchored)], { kind: 'closed' })
    expect(pins).toEqual([{ id: 'p1', ...anchored, number: 1, sent: false }])
  })
})

describe('awaitingAgentCount', () => {
  const thread = (id: string, replies: [string, string][], resolved = false): ReviewComment => ({
    id, place: { kind: 'deck' }, lines: null, body: 'b', quote: null, author: 'Peitho Studio', resolved, createdAt: null,
    replies: replies.map(([author, body], i) => ({ id: `r${String(i)}`, author, body, createdAt: null })),
  })

  test('spec: Given open threads where Studio spoke last, Then they wait on the agent; one the agent answered last does not', () => {
    expect(awaitingAgentCount([
      thread('no-reply', []),
      thread('user-replied', [['Claude', 'Done'], ['Peitho Studio', 'Still small']]),
      thread('answered', [['Claude', 'Done']]),
    ])).toBe(2)
  })

  test('adversarial: Given a waiting thread that also has an unsent reply going out, Then it is not counted twice', () => {
    expect(awaitingAgentCount([thread('c1', []), thread('c2', [])], new Set(['c1']))).toBe(1)
  })

  test('adversarial: Given resolved threads, no threads, or a thread an agent opened, Then none wait', () => {
    expect(awaitingAgentCount([thread('done', [], true)])).toBe(0)
    expect(awaitingAgentCount([])).toBe(0)
    expect(awaitingAgentCount([{ ...thread('agent', []), author: 'Claude' }])).toBe(0)
  })
})

describe('liveReplies', () => {
  const comment = (id: string): ReviewComment => ({ id, place: { kind: 'deck' }, lines: null, body: 'b', quote: null, author: 'a', resolved: false, replies: [], createdAt: null })

  test('spec: Given replies to comments crit has and to one it lost, Then only the former are live, in order', () => {
    const replies = [{ id: 'r1', commentId: 'c1', body: 'a', createdAt: '2026-09-29T00:00:00Z' }, { id: 'r2', commentId: 'gone', body: 'b', createdAt: '2026-09-29T00:00:00Z' }, { id: 'r3', commentId: 'c2', body: 'c', createdAt: '2026-09-29T00:00:00Z' }]
    expect(liveReplies(replies, [comment('c1'), comment('c2')]).map(r => r.id)).toEqual(['r1', 'r3'])
  })

  test('adversarial: Given a reply to a comment resolved after it was written, Then it is not live', () => {
    const replies = [{ id: 'r1', commentId: 'c1', body: 'a', createdAt: '2026-09-29T00:00:00Z' }]
    expect(liveReplies(replies, [{ ...comment('c1'), resolved: true }])).toEqual([])
  })

  test('adversarial: Given no comments or no replies, Then nothing is live', () => {
    expect(liveReplies([{ id: 'r1', commentId: 'c1', body: 'a', createdAt: '2026-09-29T00:00:00Z' }], [])).toEqual([])
    expect(liveReplies([], [comment('c1')])).toEqual([])
  })
})


describe('rewriteUnsent / unsentBody', () => {
  const comment: PendingComment = { id: 'pending-1', slideKey: 'a', target: { kind: 'slide', text: '', quote: '', offsetInSlide: 0 }, pin: null, body: 'Old', createdAt: '2026-09-29T00:00:00Z' }
  const other: PendingComment = { ...comment, id: 'pending-2', body: 'Other' }
  const reply: PendingReply = { id: 'reply-3', commentId: 'c_1', body: 'Old reply', createdAt: '2026-09-29T00:00:00Z' }

  test('spec: Given an unsent comment, When it is rewritten, Then only it reads the new text, trimmed, and keeps everything else', () => {
    const next = rewriteUnsent([comment, other], [reply], 'pending-1', '  New\ntext  ')
    expect(next).toEqual({ pending: [{ ...comment, body: 'New\ntext' }, other], replies: [reply] })
  })

  test('spec: Given an unsent reply, When it is rewritten, Then only it reads the new text', () => {
    expect(rewriteUnsent([comment], [reply], 'reply-3', 'New reply')).toEqual({ pending: [comment], replies: [{ ...reply, body: 'New reply' }] })
  })

  test.each([
    ['a blank body', 'pending-1', ' \n '],
    ['an empty body', 'pending-1', ''],
    ['an id already sent or discarded', 'pending-9', 'New'],
    ['an empty id', '', 'New'],
  ])('adversarial: Given %s, Then there is nothing to rewrite', (_label, id, body) => {
    expect(rewriteUnsent([comment], [reply], id, body)).toBeNull()
  })

  test('spec: Given an unsent comment or reply, Then its text is found; adversarial: an unknown id finds none', () => {
    expect(unsentBody([comment], [reply], 'pending-1')).toBe('Old')
    expect(unsentBody([comment], [reply], 'reply-3')).toBe('Old reply')
    expect(unsentBody([comment], [reply], 'c_1')).toBeNull()
    expect(unsentBody([], [], '')).toBeNull()
  })
})

// --- Comments written on the layout screen (todo/archive/layout-review-comments.md) ---

describe('layoutHtmlFile', () => {
  test('spec: Given a layout name, Then its HTML file is under layouts/', () => {
    expect(layoutHtmlFile('cover')).toBe('layouts/cover.html')
    expect(layoutHtmlFile('two-col_2')).toBe('layouts/two-col_2.html')
  })

  test('adversarial: Given a name with a path separator, a dot, a space or nothing, Then it names no file', () => {
    for (const name of ['', ' ', '../deck', 'a/b', 'a\\b', '.hidden', '-x', 'a.b', 'a b', 'x'.repeat(65), 'ä']) {
      expect(layoutHtmlFile(name)).toBeNull()
    }
    expect(layoutHtmlFile('x'.repeat(64))).toBe(`layouts/${'x'.repeat(64)}.html`)
  })
})

describe('layoutTargetLabel / layoutAgentLabel', () => {
  test('spec: Given a comment on a layout, Then the panel says which and the agent is told its files', () => {
    expect(layoutTargetLabel({ kind: 'layout', name: 'cover' })).toBe('Layout cover')
    expect(layoutAgentLabel({ kind: 'layout', name: 'cover' })).toBe('Layout cover (layouts/cover.html, css/cover.css)')
  })

  test('spec: Given a comment on every layout, Then the agent is pointed at both folders', () => {
    expect(layoutTargetLabel({ kind: 'all-layouts' })).toBe('All layouts')
    expect(layoutAgentLabel({ kind: 'all-layouts' })).toBe('All layouts (layouts/, css/)')
  })

  test('adversarial: Given a name no layout can have, Then no file path is made from it', () => {
    expect(layoutAgentLabel({ kind: 'layout', name: '../deck' })).toBe('Layout ../deck')
    expect(layoutAgentLabel({ kind: 'layout', name: '' })).toBe('Layout ')
    const long = 'x'.repeat(200)
    expect(layoutAgentLabel({ kind: 'layout', name: long })).toBe(`Layout ${long}`)
  })
})

describe('newLayoutComment', () => {
  const pending = (target: PendingLayoutComment['target'], body = '  Darker title  '): PendingLayoutComment => ({ id: 'p1', target, body, createdAt: '2026-10-02T00:00:00Z' })

  test('spec: Given an unsent comment on a layout, Then crit gets the layout name and a labelled body', () => {
    expect(newLayoutComment(pending({ kind: 'layout', name: 'cover' }))).toEqual({
      layout: 'cover', body: '[Layout cover (layouts/cover.html, css/cover.css)] Darker title', author: REVIEW_AUTHOR,
    })
  })

  test('spec: Given an unsent comment on every layout, Then no layout is named', () => {
    expect(newLayoutComment(pending({ kind: 'all-layouts' }, 'Calmer\ncolors'))).toEqual({
      layout: null, body: '[All layouts (layouts/, css/)] Calmer\ncolors', author: REVIEW_AUTHOR,
    })
  })
})

describe('splitLayoutLabel', () => {
  test('spec: Given a layout comment Studio sent, Then its target and text come apart', () => {
    expect(splitLayoutLabel('[Layout cover (layouts/cover.html, css/cover.css)] Darker title'))
      .toEqual({ target: { kind: 'layout', name: 'cover' }, text: 'Darker title' })
    expect(splitLayoutLabel('[All layouts (layouts/, css/)] Line one\nline two'))
      .toEqual({ target: { kind: 'all-layouts' }, text: 'Line one\nline two' })
    expect(splitLayoutLabel('[Layout cover] x')).toEqual({ target: { kind: 'layout', name: 'cover' }, text: 'x' })
  })

  test('adversarial: Given a slide label, no label, an empty or a malformed one, Then there is no layout target', () => {
    for (const body of ['[Slide 2] x', 'plain text', '', '[Layout ] x', '[Layout ../x] y', '[All layouts]x', '[Layout cover (unclosed x', '[layout cover] x']) {
      expect(splitLayoutLabel(body)).toBeNull()
    }
  })
})

describe('a comment from the layout screen\'s editor, on lines of a file', () => {
  const onLines = (path: string, start: number, end: number, quote: string): LayoutCommentTarget => ({ kind: 'file', path, lines: { start, end }, quote })

  test('spec: Given lines picked in the editor, Then the label names the file, the lines and the start of their text', () => {
    expect(layoutTargetLabel(onLines('layouts/title-body.html', 3, 5, '<h1>\n  <slot name="title"></slot>\n</h1>'))).toBe('layouts/title-body.html L3-L5 "<h1> <slot name="title"></slo…"')
    expect(layoutTargetLabel(onLines('css/base.css', 4, 4, 'h1 { color: red; }'))).toBe('css/base.css L4 "h1 { color: red; }"')
    expect(fileLinesLabel('css/base.css', { start: 2, end: 2 }, '')).toBe('css/base.css L2')
    expect(fileLinesLabel('css/base.css', { start: 2, end: 2 }, '   \n  ')).toBe('css/base.css L2')
  })

  test('spec: Given an unsent comment on lines, Then crit gets the file, the lines and their whole text, under the same label', () => {
    const target = onLines('css/base.css', 4, 5, 'h1 {\n  color: red; }')
    expect(newLayoutComment({ id: 'p1', target, body: ' Calmer red ', createdAt: '2026-10-05T00:00:00Z' })).toEqual({
      layout: null,
      lines: { path: 'css/base.css', startLine: 4, endLine: 5, quote: 'h1 {\n  color: red; }' },
      body: '[css/base.css L4-L5 "h1 { color: red; }"] Calmer red',
      author: REVIEW_AUTHOR,
    })
    expect(layoutAgentLabel(target)).toBe(layoutTargetLabel(target))
  })

  test('spec: Given a comment on lines Studio sent, Then its label comes apart into the file, the lines and the text', () => {
    expect(splitLayoutLabel('[css/base.css L4-L5 "h1 { color: red; }"] Calmer\nred')).toEqual({
      target: onLines('css/base.css', 4, 5, 'h1 { color: red; }'), text: 'Calmer\nred',
    })
    expect(splitLayoutLabel('[layouts/cover.html L2] x')).toEqual({ target: onLines('layouts/cover.html', 2, 2, ''), text: 'x' })
    // A quote holding `"]` is read up to its first close.
    expect(splitLayoutLabel('[css/base.css L1 "a"] b"] c')?.text).toBe('b"] c')
  })

  test('spec: Given a sent comment on lines of a layout or CSS file, Then it is about those lines', () => {
    const comment = { place: { kind: 'file' as const, path: 'css/base.css' }, body: '[css/base.css L4] x', lines: { start: 4, end: 4 }, quote: 'h1 {}' }
    expect(layoutTargetOfComment(comment)).toEqual(onLines('css/base.css', 4, 4, 'h1 {}'))
    expect(layoutTargetOfComment({ ...comment, quote: null })).toEqual(onLines('css/base.css', 4, 4, ''))
    // Without lines it is still a comment on the file's layout (or none, for base.css).
    expect(layoutTargetOfComment({ ...comment, place: { kind: 'file', path: 'css/cover.css' }, lines: null })).toEqual({ kind: 'layout', name: 'cover' })
  })

  test('adversarial: Given a malformed lines label, a path outside the layouts, or a deck comment with lines, Then no file target comes back', () => {
    for (const body of ['[css/base.css L] x', '[css/base.css Lx] x', '[deck.md L1] x', '[../css/base.css L1] x', '[css/sub/a.css L1] x', '[css/base.css L1-] x', '[css/base.css L1 "unclosed] x']) {
      expect(splitLayoutLabel(body)?.target.kind === 'file').toBe(false)
    }
    expect(layoutTargetOfComment({ place: { kind: 'deck' }, body: '[css/base.css L1] x', lines: { start: 1, end: 1 }, quote: '' })).toBeNull()
    expect(layoutTargetOfComment({ place: { kind: 'file', path: 'img/a.png' }, body: 'x', lines: { start: 1, end: 1 }, quote: '' })).toBeNull()
  })
})

describe('lineSelectionOf (the lines a comment from the editor is on)', () => {
  const DOC = 'body {\n  margin: 0;\n}\nh1 { color: red; }\n'

  test('spec: Given a caret, Then the comment is on its line', () => {
    expect(lineSelectionOf(DOC, 9, 9)).toEqual({ lines: { start: 2, end: 2 }, quote: '  margin: 0;' })
    expect(lineSelectionOf(DOC, 0, 0)).toEqual({ lines: { start: 1, end: 1 }, quote: 'body {' })
  })

  test('spec: Given a selection over several lines, either way round, Then the comment is on all of them with their whole text', () => {
    const expected = { lines: { start: 1, end: 3 }, quote: 'body {\n  margin: 0;\n}' }
    expect(lineSelectionOf(DOC, 2, 21)).toEqual(expected)
    expect(lineSelectionOf(DOC, 21, 2)).toEqual(expected)
  })

  test('spec: Given whole lines picked up to the next line\'s start, Then that next line is not taken in', () => {
    // Lines 2-3 selected through the line break after `}` (offset 22 is the start of line 4).
    expect(lineSelectionOf(DOC, 7, 22)).toEqual({ lines: { start: 2, end: 3 }, quote: '  margin: 0;\n}' })
  })

  test('adversarial: an empty file, an empty last line, and offsets out of range or not numbers', () => {
    expect(lineSelectionOf('', 0, 0)).toEqual({ lines: { start: 1, end: 1 }, quote: '' })
    expect(lineSelectionOf(DOC, DOC.length, DOC.length)).toEqual({ lines: { start: 5, end: 5 }, quote: '' })
    expect(lineSelectionOf(DOC, -5, 1e9).lines).toEqual({ start: 1, end: 4 })
    expect(lineSelectionOf(DOC, Number.NaN, Number.NaN).lines).toEqual({ start: 1, end: 1 })
    // A selection of just a line break stays on its own line.
    expect(lineSelectionOf('a\nb', 1, 2)).toEqual({ lines: { start: 1, end: 1 }, quote: 'a' })
  })
})

describe('layoutTargetOfComment', () => {
  const sent = (place: ReviewComment['place'], body: string): Pick<ReviewComment, 'place' | 'body'> => ({ place, body })

  test('spec: Given a comment on a layout\'s HTML or CSS file, Then it is about that layout', () => {
    expect(layoutTargetOfComment(sent({ kind: 'file', path: 'layouts/cover.html' }, 'x'))).toEqual({ kind: 'layout', name: 'cover' })
    expect(layoutTargetOfComment(sent({ kind: 'file', path: 'css/cover.css' }, 'x'))).toEqual({ kind: 'layout', name: 'cover' })
  })

  test('spec: Given a review-level comment, Then its label says which layout, or every layout', () => {
    expect(layoutTargetOfComment(sent({ kind: 'review' }, '[All layouts (layouts/, css/)] x'))).toEqual({ kind: 'all-layouts' })
    expect(layoutTargetOfComment(sent({ kind: 'review' }, '[Layout title-body-code (layouts/title-body-code.html, css/title-body-code.css)] x')))
      .toEqual({ kind: 'layout', name: 'title-body-code' })
  })

  test('adversarial: Given a deck comment, an unlabelled review comment or another file, Then it is about no layout', () => {
    expect(layoutTargetOfComment(sent({ kind: 'deck' }, '[Layout cover] x'))).toBeNull()
    expect(layoutTargetOfComment(sent({ kind: 'review' }, 'Looks good overall'))).toBeNull()
    expect(layoutTargetOfComment(sent({ kind: 'file', path: 'css/base/x.css' }, 'x'))).toBeNull()
    expect(layoutTargetOfComment(sent({ kind: 'file', path: 'img/x.png' }, 'x'))).toBeNull()
    expect(layoutTargetOfComment(sent({ kind: 'file', path: '' }, ''))).toBeNull()
  })
})

describe('a layout comment among the deck\'s comments', () => {
  const source = '# One\n\n---\n\n# Two\n'
  const slides = [{ key: 'one', span: { start: 0, end: 7 } }, { key: 'two', span: { start: 11, end: source.length } }]
  const onLayout: ReviewComment = {
    id: 'c_l', place: { kind: 'file', path: 'layouts/cover.html' }, lines: { start: 5, end: 5 }, body: '[Layout cover] x', quote: null,
    author: REVIEW_AUTHOR, resolved: false, replies: [], createdAt: null,
  }

  test('adversarial: Given a comment on line 5 of a layout file, Then it is on no slide and counts on none', () => {
    expect(slideIndexOfComment(source, slides, onLayout)).toBeNull()
    expect(commentCountsBySlide(source, slides, [], [onLayout])).toEqual({})
    expect(slideIndexOfComment(source, slides, { ...onLayout, place: { kind: 'deck' } })).toBe(1)
  })
})

describe('a comment from a click on a layout\'s thumbnail', () => {
  const TITLE = { kind: 'layout' as const, name: 'title-body', part: { kind: 'slot' as const, slot: 'title' } }
  const WHOLE = { kind: 'layout' as const, name: 'title-body', part: { kind: 'whole' as const } }

  test('spec: Given a click inside a slot, Then the box and the panel name the layout and the slot', () => {
    expect(layoutClickTarget('title-body', 'title')).toEqual(TITLE)
    expect(layoutTargetLabel(TITLE)).toBe('Layout title-body › slot "title"')
  })

  test('spec: Given a click on nothing a slot holds, Then it is on the whole layout', () => {
    expect(layoutClickTarget('title-body', null)).toEqual(WHOLE)
    expect(layoutTargetLabel(WHOLE)).toBe('Layout title-body › whole layout')
  })

  test('spec: Given a comment on a slot sent, Then the agent reads the slot and the files, and the label splits back into the same target', () => {
    const body = newLayoutComment({ id: 'p1', target: TITLE, body: ' Bigger ', createdAt: '2026-10-04T00:00:00Z' }).body
    expect(body).toBe('[Layout title-body › slot "title" (layouts/title-body.html, css/title-body.css)] Bigger')
    expect(splitLayoutLabel(body)).toEqual({ target: TITLE, text: 'Bigger' })
    const whole = newLayoutComment({ id: 'p2', target: WHOLE, body: 'Calmer', createdAt: '2026-10-04T00:00:00Z' }).body
    expect(whole).toBe('[Layout title-body › whole layout (layouts/title-body.html, css/title-body.css)] Calmer')
    expect(splitLayoutLabel(whole)).toEqual({ target: WHOLE, text: 'Calmer' })
  })

  test('spec: Given a sent comment on a slot, Then it is still about its layout (whichever file crit put it on)', () => {
    const body = '[Layout cover › slot "title" (layouts/cover.html, css/cover.css)] x'
    expect(layoutTargetOfComment({ place: { kind: 'file', path: 'layouts/cover.html' }, body })).toEqual({ kind: 'layout', name: 'cover' })
    expect(layoutTargetOfComment({ place: { kind: 'review' }, body })).toEqual({ kind: 'layout', name: 'cover', part: { kind: 'slot', slot: 'title' } })
  })

  test('adversarial: Given a malformed part in a label, Then it isn\'t read as a layout label at all', () => {
    for (const body of ['[Layout cover › slot "Title"] x', '[Layout cover › slot ""] x', '[Layout cover › ] x', '[Layout cover › slot title] x', '[Layout cover › whole] x', '[All layouts › slot "title"] x']) {
      expect(splitLayoutLabel(body)).toBeNull()
    }
  })
})

describe('slotNameOfClasses', () => {
  test('spec: Given the wrapper peitho-core puts around a slot\'s content, Then its slot is read from the class', () => {
    expect(slotNameOfClasses(['slot-title'])).toBe('title')
    expect(slotNameOfClasses(['lead', 'slot-sub-title-2'])).toBe('sub-title-2')
  })

  test('adversarial: Given no slot class, a bare or malformed one, Then there is no slot; of two, the first wins', () => {
    expect(slotNameOfClasses([])).toBeNull()
    expect(slotNameOfClasses(['slot-'])).toBeNull()
    expect(slotNameOfClasses(['slot-Title'])).toBeNull()
    expect(slotNameOfClasses(['slot-a_b'])).toBeNull()
    expect(slotNameOfClasses(['myslot-title', 'slots-title', 'Slot-title'])).toBeNull()
    expect(slotNameOfClasses(['slot-a', 'slot-b'])).toBe('a')
  })
})

describe('slotAtPoint', () => {
  const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })
  const SLOTS = [
    { slot: 'body', rect: box(0, 100, 400, 300) },
    { slot: 'quote', rect: box(50, 150, 150, 200) },
    { slot: 'title', rect: box(0, 0, 400, 80) },
  ]

  test('spec: Given a point in a slot, Then that slot; in a slot nested in another, the innermost', () => {
    expect(slotAtPoint({ x: 10, y: 10 }, SLOTS)).toBe('title')
    expect(slotAtPoint({ x: 300, y: 250 }, SLOTS)).toBe('body')
    expect(slotAtPoint({ x: 100, y: 175 }, SLOTS)).toBe('quote')
  })

  test('adversarial: Given a point in no slot, no slots, or no real point, Then there is no slot', () => {
    expect(slotAtPoint({ x: 10, y: 90 }, SLOTS)).toBeNull()
    expect(slotAtPoint({ x: 10, y: 10 }, [])).toBeNull()
    expect(slotAtPoint({ x: Number.NaN, y: 10 }, SLOTS)).toBeNull()
  })

  test('adversarial: Given a slot with no area (empty, or not laid out), Then a point on it doesn\'t pick it', () => {
    expect(slotAtPoint({ x: 0, y: 0 }, [{ slot: 'empty', rect: box(0, 0, 0, 0) }])).toBeNull()
    expect(slotAtPoint({ x: 5, y: 5 }, [{ slot: 'line', rect: box(0, 5, 10, 5) }, { slot: 'title', rect: box(0, 0, 10, 10) }])).toBe('title')
  })

  test('adversarial: Given two slots of the same size both holding the point, Then the first one listed (document order)', () => {
    expect(slotAtPoint({ x: 5, y: 5 }, [{ slot: 'a', rect: box(0, 0, 10, 10) }, { slot: 'b', rect: box(0, 0, 10, 10) }])).toBe('a')
  })
})

describe('a comment on lines of a slide\'s body or notes (the editors\' right-click menu)', () => {
  // A slide as `buildSlideText` writes it, inside a deck.
  const BODY = '# Title\n\nfirst line\nsecond line'
  const NOTE = 'say hello\nthen go on'
  const FIELDS = { config: { key: 'intro' }, body: BODY, note: NOTE }
  const SLIDE = buildSlideText(FIELDS.config, BODY, NOTE)
  const SOURCE = `---\nlang: en\n---\n\n# Cover\n\n---\n\n${SLIDE}`
  const span = { start: SOURCE.indexOf('<!-- {"key"'), end: SOURCE.length }
  const pending = (target: CommentTarget): PendingComment => ({ id: 'p1', slideKey: 'intro', target, pin: null, body: 'Tighter', createdAt: '2026-10-05T00:00:00Z' })

  test('spec: Given two body lines selected, When the comment is sent, Then it is on those lines of deck.md, quoting them, labelled with the lines', () => {
    const from = BODY.indexOf('first')
    const target = editorLinesTarget(FIELDS, 'body', from, BODY.length)
    expect(target).toMatchObject({ kind: 'lines', quote: 'first line\nsecond line', text: 'first line\nsecond line' })
    expect(newReviewComment(pending(target), SOURCE, span, 2)).toEqual({
      startLine: 12, endLine: 13, quote: 'first line\nsecond line', author: 'Peitho Studio',
      body: '[Slide 2 (key: intro) › lines L12-L13 "first line second line"] Tighter',
    })
  })

  test('spec: Given only a caret on a notes line, When the comment is sent, Then it is on that line of the notes in deck.md', () => {
    const at = NOTE.indexOf('then') + 2
    const comment = newReviewComment(pending(editorLinesTarget(FIELDS, 'note', at, at)), SOURCE, span, 2)
    expect(comment).toMatchObject({ startLine: 17, endLine: 17, quote: 'then go on', body: '[Slide 2 (key: intro) › lines L17 "then go on"] Tighter' })
  })

  test('spec: Given the same line text in the body and the notes, Then each editor\'s comment lands on its own one', () => {
    const body = 'same\nother'
    const note = 'same'
    const fields = { config: {}, body, note }
    const slide = buildSlideText({}, body, note)
    const whole = { start: 0, end: slide.length }
    expect(targetLines(slide, whole, editorLinesTarget(fields, 'body', 0, 0))).toEqual({ start: 1, end: 1 })
    expect(targetLines(slide, whole, editorLinesTarget(fields, 'note', 0, 0))).toEqual({ start: 5, end: 5 })
  })

  test('adversarial: Given a body whose text is also the slide\'s key, Then the comment is on the body\'s line, not the PageComment\'s', () => {
    const fields = { config: { key: 'intro' }, body: 'intro', note: '' }
    const slide = buildSlideText(fields.config, fields.body, fields.note)
    expect(slide).toBe('<!-- {"key":"intro"} -->\nintro\n')
    const comment = newReviewComment(pending(editorLinesTarget(fields, 'body', 0, 0)), slide, { start: 0, end: slide.length }, 1)
    expect(comment).toMatchObject({ startLine: 2, endLine: 2, quote: 'intro' })
  })

  test('adversarial: Given notes whose text is also the body\'s or the key, Then the comment is on the notes\' line', () => {
    const fields = { config: { key: 'intro' }, body: 'intro', note: 'intro' }
    const slide = buildSlideText(fields.config, fields.body, fields.note)
    const comment = newReviewComment(pending(editorLinesTarget(fields, 'note', 0, 0)), slide, { start: 0, end: slide.length }, 1)
    expect(comment).toMatchObject({ startLine: 5, endLine: 5, quote: 'intro' })
  })

  test('adversarial: Given a first line indented and a last line with trailing spaces, which saving trims, Then a comment on them still lands on their saved lines, quoting what is saved', () => {
    const fields = { config: { key: 'k' }, body: '\n  first\nmid\nlast  ', note: '  n1\nn2  ' }
    const slide = buildSlideText(fields.config, fields.body, fields.note)
    expect(slide).toBe('<!-- {"key":"k"} -->\nfirst\nmid\nlast\n\n<!--\nn1\nn2\n-->\n')
    const whole = { start: 0, end: slide.length }
    const sent = (field: 'body' | 'note', from: number, to: number) => {
      const comment = newReviewComment(pending(editorLinesTarget(fields, field, from, to)), slide, whole, 1)
      return { startLine: comment.startLine, endLine: comment.endLine, quote: comment.quote }
    }
    const body = fields.body
    expect(sent('body', body.indexOf('first'), body.indexOf('first'))).toEqual({ startLine: 2, endLine: 2, quote: 'first' })
    expect(sent('body', body.length, body.length)).toEqual({ startLine: 4, endLine: 4, quote: 'last' })
    expect(sent('body', 0, body.length)).toEqual({ startLine: 2, endLine: 4, quote: 'first\nmid\nlast' })
    expect(sent('note', 0, 0)).toEqual({ startLine: 7, endLine: 7, quote: 'n1' })
    expect(sent('note', fields.note.length, fields.note.length)).toEqual({ startLine: 8, endLine: 8, quote: 'n2' })
    expect(sent('note', 0, fields.note.length)).toEqual({ startLine: 7, endLine: 8, quote: 'n1\nn2' })
  })

  test('property: Given any body and notes, Then a comment on any line that saving keeps lands on lines holding its quote', () => {
    const text = fc.array(fc.stringMatching(/^[ a-z#-]{0,6}$/), { maxLength: 5 }).map(lines => lines.join('\n'))
    fc.assert(fc.property(text, text, fc.nat(40), fc.boolean(), (body, note, at, inNote) => {
      const fields = { config: { key: 'k' }, body, note }
      const field = inNote ? 'note' as const : 'body' as const
      const slide = buildSlideText(fields.config, body, note)
      const target = editorLinesTarget(fields, field, at, at)
      const comment = newReviewComment(pending(target), slide, { start: 0, end: slide.length }, 1)
      if (target.quote === '') return
      expect(comment.quote).toBe(target.quote)
      expect(slide.split('\n').slice(comment.startLine - 1, comment.endLine).join('\n')).toContain(target.quote)
      expect(comment.startLine).toBeGreaterThan(1)
    }))
  })

  test('adversarial: Given only the blank lines saving drops (before the body\'s first line), Then the comment quotes nothing', () => {
    const fields = { config: {}, body: '\n\nbody', note: '' }
    expect(editorLinesTarget(fields, 'body', 0, 1)).toMatchObject({ quote: '', text: '' })
  })

  test('spec: Given a target, Then the box\'s label names deck.md\'s lines when they are found, and leaves them out when not', () => {
    const target = editorLinesTarget(FIELDS, 'body', 0, 0)
    expect(targetLabel(2, target, null, targetLines(SOURCE, span, target))).toBe('Slide 2 › lines L10 "# Title"')
    expect(targetLabel(2, target, null, targetLines('# Gone\n', null, target))).toBe('Slide 2 › lines "# Title"')
  })

  test('adversarial: Given a blank line, Then the comment quotes nothing and falls back to the slide\'s lines, its label naming no text', () => {
    const at = BODY.indexOf('\n\n') + 1
    const target = editorLinesTarget(FIELDS, 'body', at, at)
    expect(target).toMatchObject({ kind: 'lines', quote: '', text: '' })
    expect(newReviewComment(pending(target), SOURCE, span, 2)).toMatchObject({ quote: '', body: '[Slide 2 (key: intro) › lines] Tighter' })
  })

  test('adversarial: Given an empty field or offsets out of range, Then a target still comes back and never throws', () => {
    for (const [field, fields, from, to] of [
      ['body', { ...FIELDS, body: '' }, 0, 0], ['note', { ...FIELDS, note: '' }, 5, -3], ['body', FIELDS, -10, 999], ['note', FIELDS, Number.NaN, 3],
    ] as const) {
      const target = editorLinesTarget(fields, field, from, to)
      expect(target.kind).toBe('lines')
      expect(target.offsetInSlide).toBeGreaterThanOrEqual(0)
      expect(() => newReviewComment(pending(target), SOURCE, span, 2)).not.toThrow()
    }
  })

  test('adversarial: Given lines with an emoji and HTML, Then the label cuts them as any excerpt, and the quote keeps them whole', () => {
    const body = '<b>😀 émoji</b> line'
    const target = editorLinesTarget({ config: {}, body, note: '' }, 'body', 0, 0)
    expect(target.quote).toBe(body)
    expect(targetLabel(1, target)).toBe('Slide 1 › lines "<b>😀 émoji</b> line"')
  })

  test('adversarial: Given a whole-slide target, Then it has no lines of its own', () => {
    expect(targetLines(SOURCE, span, { kind: 'slide', text: '', quote: '', offsetInSlide: 0 })).toBeNull()
  })
})
