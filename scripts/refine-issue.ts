// GitHub I/O for the automatic refine workflow (.github/workflows/issue-refine.yml).
//
//   bun scripts/refine-issue.ts decide                  write run=… and issue=… to $GITHUB_OUTPUT
//   bun scripts/refine-issue.ts check-draft <in> <out>  validate and vet the agent's raw output
//   bun scripts/refine-issue.ts post <draft> <number>   apply Type/Priority, upsert the plan comment, sync
//
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY; `decide` also reads the event
// (GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, and INPUT_ISSUE for manual runs).
import { appendFile } from 'node:fs/promises'
import { NEEDS_REFINEMENT_LABEL, priorityFrom } from './issueRefinement'
import {
  canWrite,
  fetchIssue,
  findPlan,
  type Issue,
  listComments,
  setPriority,
  setType,
  syncIssue,
  upsertPlan,
} from './issueRefinementGitHub'
import {
  appliedFrom,
  credentialProblem,
  decideTrigger,
  fieldToApply,
  parseRefineOutput,
  renderPlanComment,
  type RefineOutput,
} from './refineIssue'

interface EventPayload {
  action?: string
  issue?: Issue
  changes?: { body?: unknown }
  comment?: { body: string; user: { login: string; type: string } }
}

async function issueFor(event: string, payload: EventPayload): Promise<Issue | null> {
  if (event !== 'workflow_dispatch') return payload.issue ?? null
  const number = Number(process.env.INPUT_ISSUE)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Not an issue number: ${process.env.INPUT_ISSUE}`)
  return fetchIssue(number)
}

async function writeOutputs(outputs: Record<string, string>): Promise<void> {
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`)
  console.log(lines.join('\n'))
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

async function runDecide(): Promise<void> {
  const event = process.env.GITHUB_EVENT_NAME ?? ''
  const payload = (await Bun.file(process.env.GITHUB_EVENT_PATH ?? '').json()) as EventPayload
  const issue = await issueFor(event, payload)
  if (!issue) return writeOutputs({ run: 'false', issue: '' })
  const comment = payload.comment
  const isBot = comment?.user.type === 'Bot'
  const decision = decideTrigger({
    event,
    action: payload.action ?? null,
    bodyChanged: payload.changes?.body !== undefined,
    isPullRequest: Boolean(issue.pull_request),
    issueOpen: issue.state === 'open',
    issueAuthor: issue.user?.login ?? '',
    needsRefinement: issue.labels.some(label => label.name === NEEDS_REFINEMENT_LABEL),
    comment: comment ? { body: comment.body, author: comment.user.login, isBot } : null,
    commenterCanWrite: comment && !isBot ? await canWrite(comment.user.login) : false,
  })
  console.log(`decision: ${decision.run ? 'run' : 'skip'} (${decision.reason})`)
  await writeOutputs({ run: String(decision.run), issue: String(issue.number) })
}

async function runCheckDraft(input: string, output: string): Promise<void> {
  const draft = parseRefineOutput(await Bun.file(input).text())
  const problem = credentialProblem(draft.comment, [process.env.JOB_TOKEN])
  if (problem) throw new Error(`Refusing to publish the draft: it ${problem}.`)
  await Bun.write(output, JSON.stringify(draft))
}

async function applyField(
  current: string | null,
  lastApplied: string | null,
  proposed: string,
  write: (value: string) => Promise<void>,
): Promise<string | null> {
  const value = fieldToApply(current, lastApplied, proposed)
  if (value) await write(value)
  if (value) return value
  // Still ours only if the field holds what the AI itself last wrote.
  return current !== null && current === lastApplied ? current : null
}

async function runPost(input: string, numberArg: string | undefined): Promise<void> {
  const draft: RefineOutput = parseRefineOutput(await Bun.file(input).text())
  const number = Number(numberArg)
  const issue = await fetchIssue(number)
  if (!issue || issue.pull_request || issue.state !== 'open') return console.log(`#${numberArg}: not an open issue`)
  const plan = findPlan(await listComments(number))
  const applied = appliedFrom(plan?.body ?? null)
  const type = await applyField(issue.type?.name ?? null, applied.type, draft.type, v => setType(number, v))
  const priority = await applyField(priorityFrom(issue.issue_field_values), applied.priority, draft.priority, v =>
    setPriority(number, v),
  )
  await upsertPlan(number, plan, renderPlanComment(draft, issue.user?.login ?? 'author', { type, priority }))
  await syncIssue(number)
}

const [mode, a, b] = process.argv.slice(2)
if (mode === 'decide') await runDecide()
else if (mode === 'check-draft' && a && b) await runCheckDraft(a, b)
else if (mode === 'post' && a) await runPost(a, b)
else throw new Error('Usage: refine-issue.ts decide | check-draft <in> <out> | post <draft> <number>')
