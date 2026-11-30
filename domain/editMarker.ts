// peitho-core's EditCommentPayload identifies one inline heading by UTF-8 byte offsets.
export const EDIT_MARKER_PREFIX = 'peitho-edit '

export interface EditCommentPayload {
  start: number
  end: number
  md: string
}

export function parseEditMarker(data: string): EditCommentPayload | null {
  if (!data.startsWith(EDIT_MARKER_PREFIX)) return null
  try {
    const value: unknown = JSON.parse(data.slice(EDIT_MARKER_PREFIX.length))
    if (typeof value !== 'object' || value === null) return null
    if (!('start' in value && 'end' in value && 'md' in value)) return null
    const { start, end, md } = value
    if (typeof md !== 'string' || typeof start !== 'number' || typeof end !== 'number') return null
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return null
    return { start, end, md }
  } catch {
    return null
  }
}

/** Encode Markdown as inert comment data, including across HTML serialization. */
export function formatEditMarker(payload: EditCommentPayload | null): string {
  return EDIT_MARKER_PREFIX + JSON.stringify(payload)
    .replaceAll('-', '\\u002d').replaceAll('>', '\\u003e').replaceAll('<', '\\u003c')
}
