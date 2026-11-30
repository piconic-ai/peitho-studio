import { inlineEditFragments } from './inlineEditFragment'
import type { PreviewClick } from '../domain/reviewComment'

/** Clipboard placement is relative to the actual preview slide. */
export function previewElementPlacement(click: PreviewClick): { x: number; y: number; width: number; height: number } | undefined {
  const root = document.querySelector('[data-preview-host]')?.shadowRoot
  const slide = root?.querySelector('.peitho-slide')
  if (!slide) return undefined
  const rect = previewElement(slide, click)?.getBoundingClientRect()
  if (!rect) return undefined
  const slideRect = slide.getBoundingClientRect()
  return { x: (rect.x - slideRect.x) / slideRect.width, y: (rect.y - slideRect.y) / slideRect.height, width: rect.width / slideRect.width, height: rect.height / slideRect.height }
}

function previewElement(slide: Element, click: PreviewClick): Element | Range | undefined {
  if (click.image) return Array.from(slide.querySelectorAll<HTMLElement>('[data-studio-image]')).find(element => element.dataset.studioImage === click.image?.slot)
  const hit = click.hit
  if (!hit?.byteSpan) return undefined
  const { start, end } = hit.byteSpan
  const annotated = slide.querySelector(`[data-peitho-src="${start}-${end}"]`)
  if (annotated?.getAttribute('data-peitho-md') === hit.quote) {
    return annotated.closest('[data-studio-text],h1,h2,h3,h4,h5,h6,p,li') ?? undefined
  }
  for (const fragment of inlineEditFragments(slide)) {
    if (fragment.start === start && fragment.end === end && fragment.md === hit.quote) return fragment.range
  }
  return undefined
}
