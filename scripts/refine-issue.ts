// GitHub I/O for the automatic refine workflow (.github/workflows/issue-refine.yml).
//
//   bun scripts/refine-issue.ts decide         write run=… and issue=… to $GITHUB_OUTPUT
//   bun scripts/refine-issue.ts post <number>  read, vet and apply the draft job's output
//
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY. `decide` also reads the event
// (GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, and INPUT_ISSUE for manual runs);
// `post` reads GITHUB_RUN_ID and PRIORITY_FIELD_ID.
import { appendFile } from 'node:fs/promises'
import { priorityFrom } from './issueRefinement'
import {
  canWrite,
  fetchIssue,
  findPlan,
  type Issue,
  listComments,
  setPriority,
  setType,
  successfulJobLog,
  syncIssue,
  upsertPlan,
} from './issueRefinementGitHub'
import {
  credentialProblem,
  decideTrigger,
  fieldToApply,
  isStaleRun,
  metaFrom,
  ownedAfter,
  parseRefineOutput,
  pullfrogOutputFromLog,
  renderPlanComment,
} from './refineIssue'

interface EventPayload {
  action?: string
  issue?: Issue
  changes?: { body?: unknown }
  comment?: { body: string; user: { login: string; type: string } }
}

function parseNumber(value: string | undefined): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Not an issue number: ${value}`)
  return number
}

async function issueFor(event: string, payload: EventPayload): Promise<Issue | null> {
  if (event !== 'workflow_dispatch') return payload.issue ?? null
  return fetchIssue(parseNumber(process.env.INPUT_ISSUE))
}

async function writeOutputs(outputs: Record<string, string>): Promise<void> {
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`)
  console.log(lines.join('\n'))
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

async function awaitingAnswers(number: number): Promise<boolean> {
  return metaFrom(findPlan(await listComments(number))?.body ?? null).status === 'questions'
}

async function runDecide(): Promise<void> {
  const event = process.env.GITHUB_EVENT_NAME ?? ''
  const payload = (await Bun.file(process.env.GITHUB_EVENT_PATH ?? '').json()) as EventPayload
  const issue = await issueFor(event, payload)
  if (!issue) return writeOutputs({ run: 'false', issue: '' })
  const comment = payload.comment
  const human = comment !== undefined && comment.user.type !== 'Bot'
  const decision = decideTrigger({
    event,
    action: payload.action ?? null,
    bodyChanged: payload.changes?.body !== undefined,
    isPullRequest: Boolean(issue.pull_request),
    issueOpen: issue.state === 'open',
    issueAuthor: issue.user?.login ?? '',
    awaitingAnswers: human ? await awaitingAnswers(issue.number) : false,
    comment: comment ? { body: comment.body, author: comment.user.login, isBot: !human } : null,
    commenterCanWrite: human ? await canWrite(comment.user.login) : false,
  })
  console.log(`decision: ${decision.run ? 'run' : 'skip'} (${decision.reason})`)
  await writeOutputs({ run: String(decision.run), issue: String(issue.number) })
}

/** The draft job's output, read from its log and vetted before anything is written. */
async function vettedDraft(runId: number) {
  const raw = pullfrogOutputFromLog(await successfulJobLog(String(runId), 'draft'))
  if (raw === null) throw new Error('The draft job left no structured output')
  const draft = parseRefineOutput(raw)
  const problem = credentialProblem(draft.comment, [process.env.GITHUB_TOKEN])
  if (problem) throw new Error(`Refusing to publish the draft: it ${problem}.`)
  return draft
}

async function runPost(numberArg: string | undefined): Promise<void> {
  const number = parseNumber(numberArg)
  const runId = parseNumber(process.env.GITHUB_RUN_ID)
  const draft = await vettedDraft(runId)
  const issue = await fetchIssue(number)
  if (!issue || issue.pull_request || issue.state !== 'open') return console.log(`#${number}: not an open issue`)
  const plan = findPlan(await listComments(number))
  const meta = metaFrom(plan?.body ?? null)
  if (isStaleRun(meta, runId)) return console.log(`#${number}: run ${meta.run} already wrote a newer plan`)
  const currentType = issue.type?.name ?? null
  const currentPriority = priorityFrom(issue.issue_field_values)
  const type = fieldToApply(currentType, meta.type, draft.type)
  const priority = fieldToApply(currentPriority, meta.priority, draft.priority)
  // Record ownership before writing the fields: if a write then fails, the next
  // run still knows the value it was about to set is the AI's, not a person's.
  const owned = {
    type: ownedAfter(currentType, meta.type, type),
    priority: ownedAfter(currentPriority, meta.priority, priority),
  }
  const body = renderPlanComment(draft, issue.user?.login ?? 'author', { ...owned, status: draft.status, run: runId })
  await upsertPlan(number, plan, body)
  if (type) await setType(number, type)
  if (priority) await setPriority(number, priority)
  await syncIssue(number)
}

const [mode, arg] = process.argv.slice(2)
if (mode === 'decide') await runDecide()
else if (mode === 'post') await runPost(arg)
else throw new Error('Usage: refine-issue.ts decide | post <number>')
