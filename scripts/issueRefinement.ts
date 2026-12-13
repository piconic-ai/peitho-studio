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

const FENCE = /^\s*(```|~~~)/
const HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/

const DETAILS = /<details[\s>][\s\S]*?<\/details>/gi

/**
 * Removes collapsed `<details>` blocks. They hold supplementary material (such
 * as the original todo/ file a migrated issue quotes), not the issue's plan.
 */
export function stripDetails(body: string): string {
  return body.replace(DETAILS, '')
}

/** Splits Markdown into `heading -> content`, ignoring headings inside code fences. */
export function parseSections(body: string): Map<string, string> {
  const sections = new Map<string, string>()
  let current: string | null = null
  let inFence = false
  for (const line of stripDetails(body).split(/\r?\n/)) {
    if (FENCE.test(line)) inFence = !inFence
    const heading = inFence ? null : HEADING.exec(line)
    if (heading) {
      current = heading[1]!.trim()
      if (!sections.has(current)) sections.set(current, '')
    } else if (current !== null) {
      sections.set(current, `${sections.get(current)}${line}\n`)
    }
  }
  return sections
}

/** Content that says nothing: whitespace, HTML comments, and Issue Forms' empty marker. */
export function hasContent(text: string): boolean {
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '').replace(/_No response_/g, '')
  return stripped.trim().length > 0
}

function findSection(sections: Map<string, string>, rule: SectionRule): string | null {
  for (const [heading, content] of sections) {
    if (rule.aliases.some(alias => heading.includes(alias))) return content
  }
  return null
}

/** Labels of the form's sections that are missing or empty. */
export function missingSections(sections: Map<string, string>, form: BodyForm): string[] {
  return form.sections
    .filter(rule => {
      const content = findSection(sections, rule)
      return content === null || !hasContent(content)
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

const LINK = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|part of)\b:?\s+#(\d+)\b/gi

/** Same-repository issue numbers a PR body links with a closing keyword or `Refs`. */
export function linkedIssueNumbers(prBody: string | null): number[] {
  const numbers = new Set<number>()
  for (const match of (prBody ?? '').matchAll(LINK)) {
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
