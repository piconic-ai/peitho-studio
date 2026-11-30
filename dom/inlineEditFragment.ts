import { EDIT_MARKER_PREFIX, parseEditMarker, type EditCommentPayload } from '../domain/editMarker'

const INLINE_SLOT = 'span[class^="slot-"], span[class*=" slot-"]'

export interface InlineEditFragment extends EditCommentPayload {
  slot: HTMLElement
  range: Range
}

function* slotFragments(slot: HTMLElement): Generator<InlineEditFragment> {
  const markers = Array.from(slot.childNodes).filter((node): node is Comment => node instanceof Comment && node.data.startsWith(EDIT_MARKER_PREFIX))
  for (const [i, marker] of markers.entries()) {
    const source = parseEditMarker(marker.data)
    if (!source) continue
    const range = document.createRange()
    range.selectNodeContents(slot)
    range.setStartAfter(marker)
    const next = markers[i + 1]
    if (next) range.setEndBefore(next)
    if (!range.collapsed) yield { slot, range, ...source }
  }
}

export function* inlineEditFragments(container: Element): Generator<InlineEditFragment> {
  for (const slot of container.querySelectorAll<HTMLElement>(INLINE_SLOT)) yield* slotFragments(slot)
}

export function currentInlineFragment(previous: InlineEditFragment): InlineEditFragment | undefined {
  if (!previous.slot.isConnected) return undefined
  return Array.from(slotFragments(previous.slot)).find(fragment => fragment.start === previous.start && fragment.end === previous.end && fragment.md === previous.md)
}

export function inlineFragmentAt(target: Element, point: Pick<MouseEvent, 'clientX' | 'clientY'>): InlineEditFragment | null {
  const slot = target.closest<HTMLElement>(INLINE_SLOT)
  // A display: contents slot can leave its nearest boxed ancestor as the
  // event target, even when a custom layout has no heading element.
  const fragments = [...(slot ? slotFragments(slot) : []), ...inlineEditFragments(target)]
  for (const fragment of fragments) {
    if (fragment.slot.contains(target) && target !== fragment.slot && fragment.range.intersectsNode(target)) return fragment
    for (const rect of fragment.range.getClientRects()) {
      if (point.clientX >= rect.left && point.clientX < rect.right && point.clientY >= rect.top && point.clientY < rect.bottom) return fragment
    }
  }
  return null
}

/** Wrap only for the edit session. Restore the original nodes so layout
 * selectors and listeners see the same direct children when editing ends. */
export function openFragmentEditor(fragment: InlineEditFragment | undefined): { field: HTMLElement; restore: () => void } | null {
  if (!fragment) return null
  const original = fragment.range.extractContents()
  const field = document.createElement('span')
  field.append(original.cloneNode(true))
  fragment.range.insertNode(field)
  return { field, restore: () => field.replaceWith(original) }
}
