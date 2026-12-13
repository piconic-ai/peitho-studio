// GitHub I/O for the issue refinement rules in issueRefinement.ts.
//
//   bun scripts/check-issue-refinement.ts issue <number>  sync one issue's label and comment
//   bun scripts/check-issue-refinement.ts sweep           sync every open issue
//   bun scripts/check-issue-refinement.ts pr <number>     fail unless every linked issue is ready
//
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY (owner/repo), as GitHub Actions provides.
import {
  evaluateIssue,
  type Evaluation,
  linkedIssueNumbers,
  NEEDS_REFINEMENT_LABEL,
  priorityFrom,
  renderStickyComment,
  STICKY_MARKER,
} from './issueRefinement'

interface Issue {
  number: number
  title: string
  body: string | null
  state: string
  pull_request?: unknown
  type?: { name?: string } | null
  labels: Array<{ name: string }>
  issue_field_values?: Parameters<typeof priorityFrom>[0]
}

interface Comment {
  id: number
  body: string
  user: { login: string } | null
}

// The workflow posts with GITHUB_TOKEN; matching the login as well as the
// marker keeps other bots' and people's comments out of reach.
const STICKY_AUTHOR = 'github-actions[bot]'

const token = process.env.GITHUB_TOKEN
const repo = process.env.GITHUB_REPOSITORY
if (!token || !repo) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required')
const rulesUrl = `https://github.com/${repo}/blob/main/docs/issue-refinement.md`

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`)
  return (response.status === 204 ? undefined : await response.json()) as T
}

async function paginate<T>(path: string): Promise<T[]> {
  const items: T[] = []
  for (let page = 1; ; page++) {
    const separator = path.includes('?') ? '&' : '?'
    const batch = await api<T[]>('GET', `${path}${separator}per_page=100&page=${page}`)
    items.push(...batch)
    if (batch.length < 100) return items
  }
}

function evaluate(issue: Issue): Evaluation {
  return evaluateIssue({
    type: issue.type?.name ?? null,
    priority: priorityFrom(issue.issue_field_values),
    body: issue.body,
  })
}

async function ensureLabel(): Promise<void> {
  try {
    await api('GET', `/labels/${NEEDS_REFINEMENT_LABEL}`)
    return
  } catch (error) {
    if (!String(error).includes(': 404 ')) throw error
  }
  await api('POST', '/labels', {
    name: NEEDS_REFINEMENT_LABEL,
    color: 'fbca04',
    description: 'Not refined enough to implement yet (docs/issue-refinement.md)',
  })
}

async function syncLabel(issue: Issue, wanted: boolean): Promise<void> {
  const has = issue.labels.some(label => label.name === NEEDS_REFINEMENT_LABEL)
  if (wanted && !has) await api('POST', `/issues/${issue.number}/labels`, { labels: [NEEDS_REFINEMENT_LABEL] })
  if (!wanted && has) await api('DELETE', `/issues/${issue.number}/labels/${NEEDS_REFINEMENT_LABEL}`)
}

async function syncComment(issue: Issue, evaluation: Evaluation): Promise<void> {
  const comments = await paginate<Comment>(`/issues/${issue.number}/comments`)
  const [sticky, ...duplicates] = comments.filter(
    c => c.user?.login === STICKY_AUTHOR && c.body.startsWith(STICKY_MARKER),
  )
  for (const duplicate of duplicates) await api('DELETE', `/issues/comments/${duplicate.id}`)
  const body = renderStickyComment(evaluation, rulesUrl)
  if (sticky) {
    if (sticky.body !== body) await api('PATCH', `/issues/comments/${sticky.id}`, { body })
  } else if (evaluation.status !== 'ready') {
    await api('POST', `/issues/${issue.number}/comments`, { body })
  }
}

async function syncIssue(issue: Issue): Promise<Evaluation> {
  const evaluation = evaluate(issue)
  await syncLabel(issue, evaluation.status !== 'ready')
  await syncComment(issue, evaluation)
  console.log(`#${issue.number} ${evaluation.status}${evaluation.form ? ` (${evaluation.form})` : ''}`)
  return evaluation
}

function parseNumber(value: string | undefined): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Not an issue number: ${value}`)
  return number
}

let labelReady = false

async function runIssue(number: number): Promise<void> {
  const issue = await api<Issue>('GET', `/issues/${number}`)
  if (issue.pull_request || issue.state !== 'open') return
  if (!labelReady) await ensureLabel()
  labelReady = true
  await syncIssue(issue)
}

async function runSweep(): Promise<void> {
  const issues = (await paginate<Issue>('/issues?state=open')).filter(issue => !issue.pull_request)
  // Refetch each issue just before syncing it: the list is a snapshot, and an
  // issue event may have synced a newer body since.
  for (const issue of issues) await runIssue(issue.number)
}

interface PrIssueResult {
  line: string
  failed: boolean
}

async function fetchIssue(number: number): Promise<Issue | null> {
  try {
    return await api<Issue>('GET', `/issues/${number}`)
  } catch (error) {
    if (/: (404|410) /.test(String(error))) return null
    throw error
  }
}

async function checkPrIssue(number: number): Promise<PrIssueResult | null> {
  const issue = await fetchIssue(number)
  if (!issue) return { line: `- #${number}: not found (wrong number or deleted issue)`, failed: true }
  if (issue.pull_request) return null
  if (issue.state !== 'open') return { line: `- #${number} ${issue.title}: closed, skipped`, failed: false }
  const evaluation = evaluate(issue)
  const head = `- #${number} ${issue.title}: ${evaluation.status}`
  return {
    line: [head, ...evaluation.problems.map(problem => `  - ${problem}`)].join('\n'),
    failed: evaluation.status !== 'ready',
  }
}

async function runPr(number: number): Promise<void> {
  const pr = await api<{ body: string | null }>('GET', `/pulls/${number}`)
  const linked = linkedIssueNumbers(pr.body, repo!)
  const results: PrIssueResult[] = []
  for (const issueNumber of linked) {
    const result = await checkPrIssue(issueNumber)
    if (result) results.push(result)
  }
  const failed = results.some(result => result.failed)
  const summary = [
    '## Issue refinement',
    '',
    results.length === 0
      ? 'No linked issues (`Closes #N` / `Refs #N`); nothing to check.'
      : results.map(result => result.line).join('\n'),
    '',
    failed ? `Fix the issues above first: ${rulesUrl}` : 'All linked open issues are refined.',
  ].join('\n')
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) await Bun.write(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
  if (failed) process.exit(1)
}

const [mode, arg] = process.argv.slice(2)
if (mode === 'issue') await runIssue(parseNumber(arg))
else if (mode === 'sweep') await runSweep()
else if (mode === 'pr') await runPr(parseNumber(arg))
else throw new Error('Usage: check-issue-refinement.ts issue <number> | sweep | pr <number>')
