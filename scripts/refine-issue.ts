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
  humanCommenters,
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
    awaitingAnswers: human ? await awaitingAnswers(issue.number) : false,
    comment: comment ? { body: comment.body, author: comment.user.login, isBot: !human } : null,
    commenterCanWrite: human ? await canWrite(comment.user.login) : false,
  })
  console.log(`decision: ${decision.run ? 'run' : 'skip'} (${decision.reason})`)
  const maintainers = decision.run ? await maintainersOn(issue.number) : []
  await writeOutputs({ run: String(decision.run), issue: String(issue.number), maintainers: maintainers.join(', ') })
}

/** Commenters on the issue with write access: the only people whose comments decide. */
async function maintainersOn(number: number): Promise<string[]> {
  const maintainers: string[] = []
  for (const login of humanCommenters(await listComments(number))) {
    if (await canWrite(login)) maintainers.push(login)
  }
  return maintainers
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
  let plan = findPlan(await listComments(number))
  const meta = metaFrom(plan?.body ?? null)
  if (isStaleRun(meta, runId)) return console.log(`#${number}: run ${meta.run} already wrote a newer plan`)
  const current = { type: issue.type?.name ?? null, priority: priorityFrom(issue.issue_field_values) }
  const ai = { type: [meta.type, meta.pendingType], priority: [meta.priority, meta.pendingPriority] }
  const type = fieldToApply(current.type, ai.type, draft.type)
  const priority = fieldToApply(current.priority, ai.priority, draft.priority)
  const save = async (owned: { type: string | null; priority: string | null }, pending: typeof owned) => {
    const meta = { ...owned, pendingType: pending.type, pendingPriority: pending.priority, status: draft.status, run: runId }
    plan = await upsertPlan(number, plan, renderPlanComment(draft, meta))
  }
  // Two-phase so a failed field write never makes a value of the AI's look
  // like a person's: first record what the AI owns now and what it is about to
  // write, then write, then record the outcome.
  await save(
    { type: ownedAfter(current.type, ai.type, null), priority: ownedAfter(current.priority, ai.priority, null) },
    { type, priority },
  )
  if (type) await setType(number, type)
  if (priority) await setPriority(number, priority)
  await save(
    { type: ownedAfter(current.type, ai.type, type), priority: ownedAfter(current.priority, ai.priority, priority) },
    { type: null, priority: null },
  )
  await syncIssue(number)
}

const [mode, arg] = process.argv.slice(2)
if (mode === 'decide') await runDecide()
else if (mode === 'post') await runPost(arg)
else throw new Error('Usage: refine-issue.ts decide | post <number>')
