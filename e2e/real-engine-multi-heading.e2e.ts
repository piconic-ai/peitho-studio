import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { createFakeCritIpc, type FakeCritIpc } from '../ipc/fakeCritIpc'
import { editorContent, editorText, fillEditor } from './helpers/codeEditor'
import { mockTauri, type MockDeck } from './helpers/mockTauri'
import { realEngineAvailable, startRealEngine } from './helpers/realEngine'

const DUPLICATE = '*same **word***'
const SOURCE = [
  '<!-- {"key":"cover","layout":"multi-title"} -->',
  '::: {slot=title}', '', '# Plain 東京', '', `## ${DUPLICATE}`, '', `## ${DUPLICATE}`, '', ':::', '',
  DUPLICATE, '', '::: {slot=aside}', '', '## A plain heading', '', '## Its neighbour', '', ':::', '',
].join('\n')
const PREVIEW = '[data-preview-host]'
const BANNER = '[data-script-trust-banner]'

const test = base.extend<{ source: string; deck: MockDeck & { crit: FakeCritIpc } }>({
  source: [SOURCE, { option: true }],
  deck: async ({ page, source }, use, testInfo) => {
    const dir = testInfo.outputPath('deck')
    mkdirSync(join(dir, 'layouts'), { recursive: true })
    mkdirSync(join(dir, 'css'))
    const deckPath = join(dir, 'deck.md')
    writeFileSync(deckPath, source)
    writeFileSync(join(dir, 'layouts/multi-title.html'),
      '<section><h1><slot name="title" accepts="inline" arity="1..*"></slot></h1>'
      + '<slot name="body" accepts="blocks" arity="0..*"></slot>'
      + '<aside><slot name="aside" accepts="inline" arity="1..*"></slot></aside>'
      + '<script>/* Enables the trust banner. */</script></section>')
    writeFileSync(join(dir, 'css/base.css'),
      '.peitho-slide { width: var(--peitho-canvas-width); height: var(--peitho-canvas-height); '
      + 'box-sizing: border-box; padding: 24px; font: 24px sans-serif; } .peitho-slide h1 { font-size: 24px; white-space: nowrap; word-spacing: 12px; } '
      + '.slot-title > em { color: rgb(12, 34, 56); } .slot-aside { display: contents; } .slot-body p { width: max-content; }')
    const engine = startRealEngine()
    try {
      const deck = {
        source, deckPath, crit: createFakeCritIpc(),
        realEngine: async (cmd: string, args: Record<string, unknown>) => {
          const result = await engine.invoke(deckPath, cmd, args)
          // The window supplies the asset server URL that opens the review panel.
          if (typeof result === 'object' && result !== null && 'kind' in result && result.kind === 'rendered') {
            return { ...result, assetBaseUrl: 'http://localhost:9/' }
          }
          return result
        },
      }
      await mockTauri(page, deck)
      await page.goto('/')
      await use(deck)
    } finally {
      engine.stop()
    }
  },
})

test.skip(!realEngineAvailable(), 'needs cargo build --example e2e_engine')

/** Direct text and the space between headings have no element of their own. */
async function clickText(page: Page, heading: Locator, text: string): Promise<void> {
  const point = await heading.evaluate((element, needle) => {
    const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    while (nodes.nextNode()) {
      const node = nodes.currentNode
      const start = node.textContent?.indexOf(needle) ?? -1
      if (start < 0 || (needle === ' ' && node.textContent !== ' ')) continue
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + needle.length)
      const rect = range.getBoundingClientRect()
      if (rect.width && rect.height) return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    }
    throw new Error(`No visible text range for "${needle}"`)
  }, text)
  await page.mouse.click(point.x, point.y)
}

async function addComment(page: Page, target: Locator): Promise<void> {
  await target.click({ button: 'right' })
  await page.locator('[data-slide-menu-item="comment"]').click()
  await page.locator('[data-comment-box] textarea').fill('Revise this one')
  await page.locator('[data-comment-add]').click()
}

async function pinOn(page: Page, target: Locator): Promise<boolean> {
  const [tip, box] = await Promise.all([page.locator('[data-comment-pin]').boundingBox(), target.boundingBox()])
  if (!tip || !box) return false
  const y = tip.y + tip.height
  return tip.x >= box.x - 1 && tip.x <= box.x + box.width + 1 && y >= box.y - 1 && y <= box.y + box.height + 1
}

async function expectPinOn(page: Page, target: Locator): Promise<void> {
  await expect.poll(() => pinOn(page, target)).toBe(true)
}

async function checkRestoredPin(page: Page, target: Locator): Promise<void> {
  await expect(page.locator('[data-review-row="comment"]')).toHaveCount(1)
  // Reload drops Studio's remembered pin coordinates; crit retains the quote and lines.
  await page.reload()
  await page.locator('[data-slide-row="0"]').click()
  await expect(page.locator('[data-comment-pin="sent"]')).toHaveCount(1)
  await expectPinOn(page, target)
  await page.getByRole('switch', { name: 'Preview as phone' }).click()
  await expectPinOn(page, target)
}

for (const trust of ['untrusted', 'trusted'] as const) {
  test.describe(`multi-heading slot (${trust} preview)`, () => {
    test.beforeEach(async ({ page, deck }) => {
      await expect(page.locator(BANNER)).toBeVisible()
      if (trust === 'trusted') {
        await page.locator(`${BANNER} button`).click()
        await expect(page.locator(BANNER)).toBeHidden()
        expect(deck.trusted).toBe(true)
      }
      await page.locator('[data-slide-row="0"]').click()
      await expect(page.locator(`${PREVIEW} h1`)).toHaveText('Plain 東京 same word same word')
    })

    test('clicking direct text edits one heading, Escape restores it, and the separator stays noneditable', async ({ page, deck }) => {
      const heading = page.locator(`${PREVIEW} h1`)
      const field = page.locator(`${PREVIEW} [data-studio-edit]`)
      await clickText(page, heading, 'Plain 東京')
      await expect(field).toHaveText('Plain 東京')
      await field.fill('Discard me')
      await field.press('Escape')
      await expect(field).toHaveCount(0)
      await expect(heading).toHaveText('Plain 東京 same word same word')
      await expect(heading.locator('em').first()).toHaveCSS('color', 'rgb(12, 34, 56)')
      await expect.poll(() => deck.source).toBe(SOURCE)

      await clickText(page, heading, ' ')
      await expect(field).toHaveCount(0)
    })

    test('editing nested emphasis changes only the second identical heading and survives reopening', async ({ page, deck }) => {
      const heading = page.locator(`${PREVIEW} h1`)
      const emphasis = heading.locator('em')
      await expect(emphasis).toHaveCount(2)
      await expect(emphasis.last()).toHaveCSS('color', 'rgb(12, 34, 56)')
      await emphasis.last().locator('strong').click()
      const field = page.locator(`${PREVIEW} [data-studio-edit]`)
      await expect(field).toHaveText('same word')
      await field.fill('Changed')
      await field.press('Enter')

      const expected = SOURCE.replace(`## ${DUPLICATE}\n\n:::`, '## *Changed*\n\n:::')
      await expect.poll(() => deck.source.trimEnd()).toBe(expected.trimEnd())
      await page.reload()
      await page.locator('[data-slide-row="0"]').click()
      await expect(heading).toHaveText('Plain 東京 same word Changed')
      await expect(emphasis).toHaveText(['same word', 'Changed'])
      await expect(emphasis.first().locator('strong')).toHaveText('word')
      await expect(emphasis.last()).toHaveCSS('color', 'rgb(12, 34, 56)')
    })

    test('a sent comment on the second identical heading keeps its source line and pin after reload', async ({ page, deck }) => {
      const second = page.locator(`${PREVIEW} h1 em`).last()
      await addComment(page, second.locator('strong'))
      await page.getByRole('switch', { name: 'Preview as phone' }).click()
      await expectPinOn(page, second)
      await page.locator('[data-review-send]').click()
      await expect.poll(() => deck.crit.calls.filter(call => call.method === 'addComments').map(call => call.args[0]))
        .toEqual([[expect.objectContaining({ startLine: 8, endLine: 8, quote: DUPLICATE })]])
      await checkRestoredPin(page, second)
    })
  })
}

const duplicateHeadings = test.extend({ source: SOURCE.replace('# Plain 東京\n\n', '') })

duplicateHeadings('inserting a paragraph above a restored duplicate keeps its pin on the second heading before and after autosave', async ({ page, deck }) => {
  const original = deck.source
  await page.locator('[data-slide-row="0"]').click()
  const headings = page.locator(`${PREVIEW} h1 em`)
  const second = headings.last()
  await addComment(page, second.locator('strong'))
  await page.locator('[data-review-send]').click()
  await expect.poll(() => deck.crit.calls.filter(call => call.method === 'addComments').map(call => call.args[0]))
    .toEqual([[expect.objectContaining({ startLine: 6, endLine: 6, quote: DUPLICATE })]])
  await checkRestoredPin(page, second)

  const saved = Promise.withResolvers<void>()
  let writing = false
  deck.beforeSave = async () => { writing = true; await saved.promise }
  const pinnedHeading = async () => {
    if (await pinOn(page, second)) return 'second'
    return await pinOn(page, headings.first()) ? 'first' : 'neither'
  }
  const phone = page.getByRole('switch', { name: 'Preview as phone' })
  try {
    await editorContent(page).click()
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.insertText('New paragraph\n\n')
    await expect(page.locator(`${PREVIEW} .slot-body p`).first()).toHaveText('New paragraph')
    await expect.poll(() => writing).toBe(true)
    expect(deck.source).toBe(original)
    // The first heading now occupies crit's original line 6. Reflow forces a fresh placement.
    await phone.click()
    await expect.configure({ soft: true }).poll(pinnedHeading, { message: 'while the write is pending' }).toBe('second')
  } finally {
    saved.resolve()
  }
  await expect.poll(() => deck.source.trimEnd()).toBe(original.replace('::: {slot=title}', 'New paragraph\n\n::: {slot=title}').trimEnd())
  await phone.click()
  await expect.poll(pinnedHeading, { message: 'after autosave' }).toBe('second')
})

// crit records the complete file lines at comment creation, independently of the round snapshot.
function captureCritAnchor(deck: MockDeck & { crit: FakeCritIpc }): void {
  const savedLines = deck.source.split('\n')
  const list = deck.crit.listComments
  deck.crit.listComments = async () => (await list()).map(comment => comment.lines ? {
    ...comment, anchor: savedLines.slice(comment.lines.start - 1, comment.lines.end).join('\n'),
  } : comment)
}

test('a pin on a heading renamed in the current round returns to the new heading after reopening', async ({ page, deck }) => {
  await page.locator('[data-slide-row="0"]').click()
  await expect.poll(() => deck.crit.calls.some(call => call.method === 'sessionStatus')).toBe(true)
  const heading = page.locator(`${PREVIEW} h1 em`).first()
  await heading.locator('strong').click()
  const field = page.locator(`${PREVIEW} [data-studio-edit]`)
  await field.fill('Renamed heading')
  await field.press('Enter')
  const quote = '*Renamed heading*'
  await expect.poll(() => deck.source.trimEnd()).toBe(SOURCE.replace(`## ${DUPLICATE}`, `## ${quote}`).trimEnd())
  captureCritAnchor(deck)
  await addComment(page, heading)
  await page.locator('[data-review-send]').click()
  await expect.poll(() => deck.crit.calls.filter(call => call.method === 'addComments').map(call => call.args[0]))
    .toEqual([[expect.objectContaining({ startLine: 6, endLine: 6, quote })]])
  await checkRestoredPin(page, heading)
})

for (const { scenario, marker, editParagraph } of [
  { scenario: 'different heading levels', marker: '#' },
  { scenario: 'identical Markdown lines', marker: '##' },
  { scenario: 'another paragraph later contains the quote', marker: '#', editParagraph: true },
]) {
  const source = SOURCE.replace('# Plain 東京\n\n', '').replace(`## ${DUPLICATE}`, `${marker} ${DUPLICATE}`)
  const editedRound = test.extend({ source })
  editedRound(`a new comment on the first duplicate (${scenario}) after autosave stays there after reopening`, async ({ page, deck }) => {
    await page.locator('[data-slide-row="0"]').click()
    await expect.poll(() => deck.crit.calls.some(call => call.method === 'sessionStatus')).toBe(true)
    await editorContent(page).click()
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.insertText('New paragraph\n\n')
    const saved = source.replace('::: {slot=title}', 'New paragraph\n\n::: {slot=title}')
    await expect.poll(() => deck.source.trimEnd()).toBe(saved.trimEnd())

    captureCritAnchor(deck)
    const first = page.locator(`${PREVIEW} h1 em`).first()
    await addComment(page, first.locator('strong'))
    await page.locator('[data-review-send]').click()
    await expect.poll(() => deck.crit.calls.filter(call => call.method === 'addComments').map(call => call.args[0]))
      .toEqual([[expect.objectContaining({ startLine: 6, endLine: 6, quote: DUPLICATE })]])
    if (editParagraph) {
      await expect(page.locator('[data-review-row="comment"]')).toHaveCount(1)
      await editorContent(page).click()
      await page.keyboard.press('ControlOrMeta+Home')
      await page.keyboard.insertText(`Mention ${DUPLICATE} here. `)
      const withMention = saved.replace('New paragraph', `Mention ${DUPLICATE} here. New paragraph`)
      await expect.poll(() => deck.source.trimEnd()).toBe(withMention.trimEnd())
    }
    await checkRestoredPin(page, first)
  })
}

const singleHeadingSource = SOURCE.replace(`## ${DUPLICATE}\n\n## ${DUPLICATE}`, `## ${DUPLICATE}`)
  .replace(`:::\n\n${DUPLICATE}\n`, ':::\n\nAn unrelated paragraph.\n')
const insertedHeading = test.extend({ source: singleHeadingSource })

insertedHeading('a stale crit anchor does not move a new heading’s pin to the old heading when quote counts change', async ({ page, deck }) => {
  await page.locator('[data-slide-row="0"]').click()
  await expect.poll(() => deck.crit.calls.some(call => call.method === 'sessionStatus')).toBe(true)
  // Simulate crit returning the line from the round snapshot, before the first heading was inserted.
  captureCritAnchor(deck)
  const oldHeading = `## ${DUPLICATE}`
  const pair = `# ${DUPLICATE}\n\n${oldHeading}`
  await fillEditor(page, (await editorText(page)).replace(oldHeading, pair))
  const saved = singleHeadingSource.replace(oldHeading, pair)
  await expect.poll(() => deck.source.trimEnd()).toBe(saved.trimEnd())
  const headings = page.locator(`${PREVIEW} h1 em`)
  await expect(headings).toHaveCount(2)
  await addComment(page, headings.first().locator('strong'))
  await page.locator('[data-review-send]').click()
  await expect.poll(() => deck.crit.calls.filter(call => call.method === 'addComments').map(call => call.args[0]))
    .toEqual([[expect.objectContaining({ startLine: 6, endLine: 6, quote: DUPLICATE })]])
  await expect(page.locator('[data-review-row="comment"]')).toHaveCount(1)

  const mention = `An unrelated paragraph mentions ${DUPLICATE}.`
  await fillEditor(page, (await editorText(page)).replace('An unrelated paragraph.', mention))
  await expect.poll(() => deck.source.trimEnd()).toBe(saved.replace('An unrelated paragraph.', mention).trimEnd())
  await page.reload()
  await page.locator('[data-slide-row="0"]').click()
  await expect(page.locator('[data-comment-pin="sent"]')).toBeVisible()
  const phone = page.getByRole('switch', { name: 'Preview as phone' })
  await phone.click()
  await expect(phone).toBeChecked()
  await expect(headings).toHaveCount(2)
  // The corner is also the temporary position while the resized canvas lays out.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  expect(await Promise.all([pinOn(page, headings.first()), pinOn(page, headings.last())])).toEqual([false, false])
})

test('a sent pin on a paragraph survives reload when two headings share its exact Markdown', async ({ page, deck }) => {
  await page.locator('[data-slide-row="0"]').click()
  const paragraph = page.locator(`${PREVIEW} .slot-body p`)
  await addComment(page, paragraph.locator('strong'))
  await page.getByRole('switch', { name: 'Preview as phone' }).click()
  await expectPinOn(page, paragraph)
  await page.locator('[data-review-send]').click()
  await expect.poll(() => deck.crit.calls.filter(call => call.method === 'addComments').map(call => call.args[0]))
    .toEqual([[expect.objectContaining({ startLine: 12, endLine: 12, quote: DUPLICATE })]])
  await checkRestoredPin(page, paragraph)
})

test('a plain heading under an aside with a display: contents slot can be edited independently', async ({ page, deck }) => {
  await page.locator('[data-slide-row="0"]').click()
  const aside = page.locator(`${PREVIEW} aside`)
  await expect(aside.locator('.slot-aside')).toHaveCSS('display', 'contents')
  await clickText(page, aside, 'Its neighbour')
  const field = page.locator(`${PREVIEW} [data-studio-edit]`)
  await expect(field).toHaveText('Its neighbour')
  await field.fill('Edited neighbour')
  await field.press('Enter')
  await expect.poll(() => deck.source.trimEnd()).toBe(SOURCE.replace('## Its neighbour', '## Edited neighbour').trimEnd())
})

test('pasting a copied heading offsets its own range within the slide', async ({ page, deck }) => {
  await page.locator('[data-slide-row="0"]').click()
  const slide = page.locator(`${PREVIEW} .peitho-slide`)
  const duplicate = slide.locator('.slot-title > em').last()
  const original = await duplicate.evaluate(element => {
    const slide = element.closest('.peitho-slide')!.getBoundingClientRect()
    const range = document.createRange()
    range.selectNode(element)
    const rect = range.getBoundingClientRect()
    return { x: (rect.x - slide.x) / slide.width, y: (rect.y - slide.y) / slide.height, width: rect.width / slide.width, height: rect.height / slide.height }
  })
  const invoke = deck.realEngine!
  const placements: unknown[] = []
  deck.realEngine = async (cmd, args) => {
    if (cmd === 'create_image_canvas' && Array.isArray(args.placements)) placements.push(...args.placements)
    return invoke(cmd, args)
  }

  await duplicate.click({ button: 'right' })
  await page.getByRole('button', { name: /^Copy/ }).click()
  await expect.poll(() => deck.clipboardText).toContain(DUPLICATE)
  await slide.click({ button: 'right', position: { x: 5, y: 5 } })
  await page.getByRole('button', { name: /^Paste/ }).click()
  const copy = slide.locator('[data-studio-text]')
  await expect(copy).toBeVisible()
  expect(placements).toEqual([expect.objectContaining({
    x: expect.closeTo(Math.min(1 - original.width, original.x + .02), 4),
    y: expect.closeTo(Math.min(1 - original.height, original.y + .02), 4),
    width: expect.closeTo(original.width, 4), height: expect.closeTo(original.height, 4),
  })])
})

test('Escape selects the same duplicate for keyboard editing and deletion', async ({ page, deck }) => {
  await page.locator('[data-slide-row="0"]').click()
  await page.locator(`${PREVIEW} .slot-title > em`).last().click()
  const field = page.locator(`${PREVIEW} [data-studio-edit]`)
  await field.press('Escape')
  await expect(field).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(() => deck.clipboardText).toContain(DUPLICATE)
  await page.keyboard.press('Enter')
  await expect(field).toHaveText('same word')
  await field.press('Escape')
  await page.keyboard.press('Delete')
  await expect.poll(() => deck.source.split('## ' + DUPLICATE)).toHaveLength(2)
  expect(deck.source).toContain(`# Plain 東京\n\n## ${DUPLICATE}`)
})

test('a temporarily stale marker keeps its heading selected when an edit cannot open', async ({ page, deck }) => {
  await page.locator('[data-slide-row="0"]').click()
  await page.locator(`${PREVIEW} .slot-title > em`).last().click()
  const field = page.locator(`${PREVIEW} [data-studio-edit]`)
  await field.press('Escape')
  const aside = page.locator(`${PREVIEW} aside`)
  const slot = aside.locator('.slot-aside')
  await slot.evaluate(element => {
    const marker = Array.from(element.childNodes).find(node => node instanceof Comment && node.data.includes('Its neighbour'))
    if (!(marker instanceof Comment)) throw new Error('Expected the second heading marker')
    marker.data = marker.data.replace('Its neighbour', 'Stale source')
  })

  await clickText(page, aside, 'Its neighbour')
  await expect(field).toHaveCount(0)
  await expect(slot).toBeFocused()
  await expect(slot).toHaveAttribute('data-studio-selected', 'contents')
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe('Its neighbour')
  expect(deck.source).toBe(SOURCE)
})
