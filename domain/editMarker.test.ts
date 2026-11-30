import { expect, test } from 'bun:test'
import { EDIT_MARKER_PREFIX, formatEditMarker, parseEditMarker } from './editMarker'

test('engine marker preserves the heading Markdown and its byte range', () => {
  const data = String.raw`peitho-edit {"start":4,"end":25,"md":"見出し \u002d \"é\""}`
  expect(parseEditMarker(data)).toEqual({ start: 4, end: 25, md: '見出し - "é"' })
})

test('Markdown containing HTML, comment delimiters and newlines survives serialization', () => {
  const payload = { start: 5, end: 30, md: '<em>\n<!--例--> "é"</em>' }
  const data = formatEditMarker(payload)
  expect(data.slice(EDIT_MARKER_PREFIX.length)).not.toMatch(/[<>-]/)
  expect(parseEditMarker(data)).toEqual(payload)
  expect(formatEditMarker(null)).toBe('peitho-edit null')
})

test('absent, malformed and unsafe ranges do not identify an editable heading', () => {
  for (const data of ['', 'ordinary', 'peitho-edit null', 'peitho-edit {', 'peitho-edit []']) {
    expect(parseEditMarker(data)).toBeNull()
  }
  for (const [start, end, md] of [[-1, 2, 'x'], [3, 3, 'x'], [4, 2, 'x'], [0.5, 3, 'x'], [0, 2 ** 53, 'x'], [1, 2, null], ['0', 2, 'x']]) {
    expect(parseEditMarker(EDIT_MARKER_PREFIX + JSON.stringify({ start, end, md }))).toBeNull()
  }
})
