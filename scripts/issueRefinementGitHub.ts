// GitHub REST I/O shared by check-issue-refinement.ts and refine-issue.ts.
// The rules themselves are pure, in issueRefinement.ts and refineIssue.ts.
//
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY (owner/repo), as GitHub Actions provides.
import {
  evaluateIssue,
  type Evaluation,
  LEGACY_MARKERS,
  NEEDS_REFINEMENT_LABEL,
  PLAN_MARKER,
  priorityFrom,
} from './issueRefinement'

export interface Issue {
  number: number
  title: string
  body: string | null
  state: string
  user: { login: string } | null
  pull_request?: unknown
  type?: { name?: string } | null
  labels: Array<{ name: string }>
  issue_field_values?: Parameters<typeof priorityFrom>[0]
}

export interface Comment {
  id: number
  body: string
  user: { login: string; type?: string } | null
}

/** The workflows post with GITHUB_TOKEN; only its comments are ours to edit or delete. */
export const BOT_LOGIN = 'github-actions[bot]'

const token = process.env.GITHUB_TOKEN
export const repo = process.env.GITHUB_REPOSITORY ?? ''
if (!token || !repo) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required')
export const rulesUrl = `https://github.com/${repo}/blob/main/docs/issue-refinement.md`

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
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

export async function paginate<T>(path: string): Promise<T[]> {
  const items: T[] = []
  for (let page = 1; ; page++) {
    const separator = path.includes('?') ? '&' : '?'
    const batch = await api<T[]>('GET', `${path}${separator}per_page=100&page=${page}`)
    items.push(...batch)
    if (batch.length < 100) return items
  }
}

/** The issue, or null when the number does not exist (404) or was deleted (410). */
export async function fetchIssue(number: number): Promise<Issue | null> {
  try {
    return await api<Issue>('GET', `/issues/${number}`)
  } catch (error) {
    if (/: (404|410) /.test(String(error))) return null
    throw error
  }
}

export const isOurs = (comment: Comment, marker: string) =>
  comment.user?.login === BOT_LOGIN && comment.body.startsWith(marker)

export async function listComments(number: number): Promise<Comment[]> {
  return paginate<Comment>(`/issues/${number}/comments`)
}

/** The newest plan comment (comments come oldest first). */
export const findPlan = (comments: Comment[]) => comments.filter(comment => isOurs(comment, PLAN_MARKER)).at(-1) ?? null

export function evaluate(issue: Issue, plan: Comment | null): Evaluation {
  return evaluateIssue({
    type: issue.type?.name ?? null,
    priority: priorityFrom(issue.issue_field_values),
    body: issue.body,
    plan: plan?.body ?? null,
  })
}

let labelReady = false

async function ensureLabel(): Promise<void> {
  if (labelReady) return
  try {
    await api('GET', `/labels/${NEEDS_REFINEMENT_LABEL}`)
  } catch (error) {
    if (!String(error).includes(': 404 ')) throw error
    await api('POST', '/labels', {
      name: NEEDS_REFINEMENT_LABEL,
      color: 'fbca04',
      description: 'Not refined enough to implement yet (docs/issue-refinement.md)',
    })
  }
  labelReady = true
}

async function syncLabel(issue: Issue, wanted: boolean): Promise<void> {
  const has = issue.labels.some(label => label.name === NEEDS_REFINEMENT_LABEL)
  if (wanted && !has) await api('POST', `/issues/${issue.number}/labels`, { labels: [NEEDS_REFINEMENT_LABEL] })
  if (!wanted && has) await api('DELETE', `/issues/${issue.number}/labels/${NEEDS_REFINEMENT_LABEL}`)
}

/** Removes bot comments of earlier versions and all but the newest plan comment. */
async function deleteStaleComments(comments: Comment[]): Promise<void> {
  const plans = comments.filter(comment => isOurs(comment, PLAN_MARKER))
  const legacy = comments.filter(comment => LEGACY_MARKERS.some(marker => isOurs(comment, marker)))
  for (const comment of [...plans.slice(0, -1), ...legacy]) {
    await api('DELETE', `/issues/comments/${comment.id}`)
  }
}

/** Re-reads an open issue and sets or clears its `needs-refinement` label. */
export async function syncIssue(number: number): Promise<Evaluation | null> {
  const issue = await fetchIssue(number)
  if (!issue || issue.pull_request || issue.state !== 'open') return null
  const comments = await listComments(number)
  await deleteStaleComments(comments)
  const evaluation = evaluate(issue, findPlan(comments))
  await ensureLabel()
  await syncLabel(issue, evaluation.status !== 'ready')
  console.log(`#${number} ${evaluation.status}${evaluation.form ? ` (${evaluation.form})` : ''}`)
  return evaluation
}

export async function canWrite(login: string): Promise<boolean> {
  try {
    const { permission } = await api<{ permission: string }>('GET', `/collaborators/${encodeURIComponent(login)}/permission`)
    return ['admin', 'maintain', 'write'].includes(permission)
  } catch (error) {
    if (String(error).includes(': 404 ')) return false
    throw error
  }
}

export async function setType(number: number, type: string): Promise<void> {
  await api('PATCH', `/issues/${number}`, { type })
}

/**
 * Sets the organization's Priority issue field. Its ID comes from
 * PRIORITY_FIELD_ID because the repository-scoped GITHUB_TOKEN cannot list
 * the organization's issue fields.
 */
export async function setPriority(number: number, priority: string): Promise<void> {
  const fieldId = Number(process.env.PRIORITY_FIELD_ID)
  if (!Number.isSafeInteger(fieldId) || fieldId <= 0) throw new Error('PRIORITY_FIELD_ID is required')
  await api('POST', `/issues/${number}/issue-field-values`, {
    issue_field_values: [{ field_id: fieldId, value: priority }],
  })
}

/** Updates the plan comment, or creates it; returns the comment so later saves update the same one. */
export async function upsertPlan(number: number, plan: Comment | null, body: string): Promise<Comment> {
  if (plan) return api<Comment>('PATCH', `/issues/comments/${plan.id}`, { body })
  return api<Comment>('POST', `/issues/${number}/comments`, { body })
}

interface Job {
  id: number
  name: string
  conclusion: string | null
}

/**
 * The log of this run's latest successful job named `name`. Retries briefly:
 * a job's log can lag its completion.
 */
export async function successfulJobLog(runId: string, name: string): Promise<string> {
  const { jobs } = await api<{ jobs: Job[] }>('GET', `/actions/runs/${runId}/jobs?filter=all&per_page=100`)
  const job = jobs.filter(j => j.name === name && j.conclusion === 'success').at(-1)
  if (!job) throw new Error(`No successful ${name} job in run ${runId}`)
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${job.id}/logs`, {
      headers: { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
    })
    if (response.ok) return response.text()
    if (attempt >= 5) throw new Error(`Job ${job.id} log: ${response.status}`)
    await Bun.sleep(attempt * 3000)
  }
}
