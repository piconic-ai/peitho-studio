// Pure rules for deciding whether an issue is refined enough to implement.
// The GitHub I/O lives in check-issue-refinement.ts; the rules themselves are
// described for humans in docs/issue-refinement.md.

export const ISSUE_TYPES = ['Bug', 'Feature', 'Task'] as const
export const PRIORITIES = ['Urgent', 'High', 'Medium', 'Low'] as const
export const NEEDS_REFINEMENT_LABEL = 'needs-refinement'
export const STICKY_MARKER = '<!-- issue-refinement -->'

export interface IssueFacts {
  type: string | null
  priority: string | null
  body: string | null
}

export type IssueStatus = 'ready' | 'unrefined' | 'violation'

export interface Evaluation {
  status: IssueStatus
  form: BodyForm['name'] | null
  problems: string[]
}

interface SectionRule {
  label: string
  aliases: string[]
}

export interface BodyForm {
  name: 'refined' | 'idea' | 'bug-report'
  title: string
  ready: boolean
  sections: SectionRule[]
}

const section = (label: string, ...aliases: string[]): SectionRule => ({ label, aliases: [label, ...aliases] })

// Ordered: the first form whose sections are all present wins.
export const BODY_FORMS: BodyForm[] = [
  {
    name: 'refined',
    title: '整理済み',
    ready: true,
    sections: [
      section('目的'),
      section('スコープと除外', 'スコープ', '範囲'),
      section('調査結果', '調査'),
      section('方針'),
      section('レイヤー責務', 'レイヤー', '責務'),
      section('テスト'),
      section('受け入れ条件', '完了条件'),
    ],
  },
  {
    name: 'idea',
    title: '未整理のアイデア',
    ready: false,
    sections: [section('分かっていること'), section('未解決の問い', '未確認の点', '未解決')],
  },
  {
    name: 'bug-report',
    title: 'Bug 報告',
    ready: false,
    sections: [section('現象'), section('再現手順')],
  },
]

interface Fence {
  char: string
  length: number
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/

/** Code-fence state after `line`, per CommonMark: a fence closes on the same character, at least as long. */
export function nextFence(fence: Fence | null, line: string): Fence | null {
  if (!fence) {
    const open = FENCE_OPEN.exec(line)
    return open ? { char: open[1]![0]!, length: open[1]!.length } : null
  }
  const close = FENCE_CLOSE.exec(line)
  return close && close[1]![0] === fence.char && close[1]!.length >= fence.length ? null : fence
}

/** How many `<details>` blocks visible text opens minus closes (pass text from visibleInline). */
export function detailsDelta(text: string): number {
  const opened = text.match(/<details[\s>]/gi)?.length ?? 0
  const closed = text.match(/<\/details\s*>/gi)?.length ?? 0
  return opened - closed
}

export interface Section {
  title: string
  level: number
  content: string
}

// A code span closes on a backtick run of the same length (CommonMark).
const INLINE_TOKEN = /(`+)(?!`)(.*?[^`])\1(?!`)|<!--/
// Left where code was removed so prose on either side never joins into one match.
export const CODE_BOUNDARY = '\u0000'

/**
 * The one place that reads a line's inline syntax: returns the visible prose
 * of `line` (HTML comments removed, each inline code span replaced by
 * CODE_BOUNDARY) and whether an HTML comment is still open after it. Outside a comment, a code span is literal,
 * so a `<!--` inside one opens nothing; inside a comment, backticks are
 * literal and only `-->` ends it.
 */
export function visibleInline(open: boolean, line: string): { text: string; open: boolean } {
  if (open) {
    const close = line.indexOf('-->')
    return close < 0 ? { text: '', open: true } : visibleInline(false, line.slice(close + 3))
  }
  const token = INLINE_TOKEN.exec(line)
  if (!token) return { text: line, open: false }
  const isComment = token[0] === '<!--'
  const rest = visibleInline(isComment, line.slice(token.index + token[0].length))
  const replaced = isComment ? '' : CODE_BOUNDARY
  return { text: line.slice(0, token.index) + replaced + rest.text, open: rest.open }
}

/** Whether an HTML comment is still open after `line`. */
export function commentOpenAfter(open: boolean, line: string): boolean {
  return visibleInline(open, line).open
}

interface ScanState {
  fence: Fence | null
  details: number
  comment: boolean
}

/** The heading `line` starts, if it counts as one: outside code fences, HTML comments and `<details>` blocks. */
function scanLine(state: ScanState, line: string): RegExpExecArray | null {
  // Fences first: comment markers inside code are literal text.
  if (state.fence) {
    state.fence = nextFence(state.fence, line)
    return null
  }
  if (state.comment) {
    state.comment = commentOpenAfter(true, line)
    return null
  }
  state.fence = nextFence(null, line)
  if (state.fence) return null
  const visible = visibleInline(false, line)
  state.comment = visible.open
  const heading = state.details === 0 ? HEADING.exec(line) : null
  state.details = Math.max(0, state.details + detailsDelta(visible.text))
  return heading
}

/**
 * Splits Markdown into sections in document order. A section's content runs
 * to the next heading of the same or a higher level, so it includes its
 * subsections. Headings inside code fences, HTML comments or `<details>`
 * blocks (such as the original todo/ file a migrated issue quotes) are
 * content, not headings.
 */
export function parseSections(body: string): Section[] {
  const sections: Section[] = []
  const open: Section[] = []
  const state: ScanState = { fence: null, details: 0, comment: false }
  for (const line of body.split(/\r?\n/)) {
    const heading = scanLine(state, line)
    if (heading) {
      const level = heading[1]!.length
      while (open.length > 0 && open.at(-1)!.level >= level) open.pop()
    }
    for (const section of open) section.content += `${line}\n`
    if (heading) {
      const section = { title: heading[2]!.trim(), level: heading[1]!.length, content: '' }
      sections.push(section)
      open.push(section)
    }
  }
  return sections
}

const HEADING_LINE = /^ {0,3}#{1,6}\s.*$/gm

/** Content that says nothing: whitespace, headings, HTML comments, and Issue Forms' empty marker. */
export function hasContent(text: string): boolean {
  const stripped = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/_No response_/g, '')
    .replace(HEADING_LINE, '')
  return stripped.trim().length > 0
}

/** The section that satisfies `rule`, preferring an exact title; each section satisfies one rule. */
function claimSection(sections: Section[], rule: SectionRule, used: Set<Section>): Section | null {
  const free = sections.filter(s => !used.has(s))
  const found =
    free.find(s => rule.aliases.includes(s.title)) ?? free.find(s => rule.aliases.some(alias => s.title.includes(alias)))
  if (found) used.add(found)
  return found ?? null
}

/** Labels of the form's sections that are missing or empty. */
export function missingSections(sections: Section[], form: BodyForm): string[] {
  const used = new Set<Section>()
  return form.sections
    .filter(rule => {
      const found = claimSection(sections, rule, used)
      return found === null || !hasContent(found.content)
    })
    .map(rule => rule.label)
}

export function matchForm(body: string): BodyForm | null {
  const sections = parseSections(body)
  return BODY_FORMS.find(form => missingSections(sections, form).length === 0) ?? null
}

function metadataProblems(facts: IssueFacts): string[] {
  const problems: string[] = []
  if (!facts.type || !(ISSUE_TYPES as readonly string[]).includes(facts.type)) {
    problems.push(`Type が未設定です（${ISSUE_TYPES.join(' / ')}）。`)
  }
  if (!facts.priority || !(PRIORITIES as readonly string[]).includes(facts.priority)) {
    problems.push(`Priority が未設定です（${PRIORITIES.join(' / ')}）。`)
  }
  return problems
}

function bodyProblem(body: string): string {
  const refined = BODY_FORMS[0]!
  const missing = missingSections(parseSections(body), refined)
  return `本文が受け入れ形のどれにも当てはまりません。整理済みにするには次の見出しが足りません: ${missing.join('、')}。まだ整理できない場合は「分かっていること」と「未解決の問い」の見出しで未整理のアイデアとして書いてください。`
}

export function evaluateIssue(facts: IssueFacts): Evaluation {
  const body = facts.body ?? ''
  const form = matchForm(body)
  const problems = metadataProblems(facts)
  if (!form) problems.push(bodyProblem(body))
  if (problems.length > 0) return { status: 'violation', form: form?.name ?? null, problems }
  return { status: form!.ready ? 'ready' : 'unrefined', form: form!.name, problems: [] }
}

function formTitle(name: Evaluation['form']): string {
  return BODY_FORMS.find(form => form.name === name)?.title ?? ''
}

/** Body of the single bot comment kept on each issue. */
export function renderStickyComment(evaluation: Evaluation, rulesUrl: string): string {
  const footer = [
    '',
    `ルールは [docs/issue-refinement.md](${rulesUrl}) にあります。`,
    'メンテナが `/refine` とコメントすると、Pullfrog が整理案をコメントします（本文は書き換えません）。',
  ]
  if (evaluation.status === 'ready') {
    return [STICKY_MARKER, '✅ この Issue は整理済みです。'].join('\n')
  }
  if (evaluation.status === 'unrefined') {
    return [
      STICKY_MARKER,
      `📝 この Issue は「${formTitle(evaluation.form)}」の段階です。実装に着手する前に、整理済みの形（目的・スコープと除外・調査結果・方針・レイヤー責務・テスト・受け入れ条件）にしてください。`,
      ...footer,
    ].join('\n')
  }
  return [
    STICKY_MARKER,
    '⚠️ この Issue はリファインメントのルールを満たしていません。',
    '',
    ...evaluation.problems.map(problem => `- ${problem}`),
    ...footer,
  ].join('\n')
}

const KEYWORD = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|part of)\b:?\s+`

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Markdown prose only: drops HTML comments, fenced code blocks and inline code. */
export function proseOnly(markdown: string): string {
  const lines: string[] = []
  let fence: Fence | null = null
  let comment = false
  for (const line of markdown.split(/\r?\n/)) {
    // Fences first: comment markers inside code are literal text.
    if (fence) {
      fence = nextFence(fence, line)
      continue
    }
    fence = comment ? null : nextFence(null, line)
    if (fence) {
      lines.push(CODE_BOUNDARY)
      continue
    }
    const visible = visibleInline(comment, line)
    comment = visible.open
    lines.push(visible.text)
  }
  return lines.join('\n')
}

/**
 * Issue numbers of `repo` (owner/name) that a PR body links with a closing
 * keyword or `Refs`, written as `#N` or as the issue's URL. Examples inside
 * code or HTML comments are not links.
 */
export function linkedIssueNumbers(prBody: string | null, repo: string): number[] {
  const url = `https://github\\.com/${escapeRegExp(repo)}/issues/`
  const link = new RegExp(`${KEYWORD}(?:#|${url})(\\d+)\\b`, 'gi')
  const numbers = new Set<number>()
  for (const match of proseOnly(prBody ?? '').matchAll(link)) {
    const number = Number(match[1])
    if (Number.isSafeInteger(number) && number > 0) numbers.add(number)
  }
  return [...numbers].sort((a, b) => a - b)
}

interface IssueFieldValue {
  issue_field_name?: string
  single_select_option?: { name?: string } | null
}

/** The Priority option name from the REST `issue_field_values` array. */
export function priorityFrom(values: IssueFieldValue[] | null | undefined): string | null {
  const value = (values ?? []).find(v => v.issue_field_name === 'Priority')
  return value?.single_select_option?.name ?? null
}
