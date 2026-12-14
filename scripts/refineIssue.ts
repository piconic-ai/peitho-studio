// Pure decisions for the automatic refine workflow (.github/workflows/issue-refine.yml):
// when to run, how to read and vet the agent's output, how the plan comment
// reads, and when the AI may overwrite an issue's Type or Priority.
import { ISSUE_TYPES, PLAN_MARKER, PRIORITIES } from './issueRefinement'

export type IssueType = (typeof ISSUE_TYPES)[number]
export type Priority = (typeof PRIORITIES)[number]

export interface TriggerFacts {
  event: string
  action: string | null
  /** For `issues.edited`: whether the body (not just the title) changed. */
  bodyChanged: boolean
  isPullRequest: boolean
  issueOpen: boolean
  /** The plan comment holds questions for maintainers, so a writer's reply may answer them. */
  awaitingAnswers: boolean
  comment: { body: string; author: string; isBot: boolean } | null
  commenterCanWrite: boolean
}

export interface TriggerDecision {
  run: boolean
  reason: string
}

const run = (reason: string): TriggerDecision => ({ run: true, reason })
const skip = (reason: string): TriggerDecision => ({ run: false, reason })

function decideIssueEvent(facts: TriggerFacts): TriggerDecision {
  if (facts.action === 'opened' || facts.action === 'reopened') return run(`issue ${facts.action}`)
  if (facts.action === 'edited' && facts.bodyChanged) return run('issue body edited')
  return skip(`issues.${facts.action} without a body change`)
}

function decideComment(facts: TriggerFacts): TriggerDecision {
  const comment = facts.comment
  if (!comment || facts.action !== 'created') return skip('not a new comment')
  if (comment.isBot) return skip('comment by a bot')
  if (comment.body.trimStart().startsWith('/refine')) {
    return facts.commenterCanWrite ? run('/refine by a writer') : skip('/refine needs write access')
  }
  // Questions are the maintainers' to decide, so only a writer's reply answers them.
  if (facts.awaitingAnswers && facts.commenterCanWrite) return run('writer replied while the plan comment awaits answers')
  return skip('ordinary comment')
}

/** Whether this event should start a refinement run. */
export function decideTrigger(facts: TriggerFacts): TriggerDecision {
  if (facts.isPullRequest) return skip('pull request')
  if (!facts.issueOpen) return skip('issue is closed')
  if (facts.event === 'workflow_dispatch') return run('manual run')
  if (facts.event === 'issues') return decideIssueEvent(facts)
  if (facts.event === 'issue_comment') return decideComment(facts)
  return skip(`unsupported event ${facts.event}`)
}

export interface RefineOutput {
  status: 'refined' | 'questions'
  comment: string
  type: IssueType
  priority: Priority
}

const oneOf = <T extends string>(values: readonly T[], value: unknown, name: string): T => {
  if (typeof value === 'string' && (values as readonly string[]).includes(value)) return value as T
  throw new Error(`Invalid ${name}: ${JSON.stringify(value)}`)
}

/** Reads the agent's structured output, rejecting anything outside the schema. */
export function parseRefineOutput(raw: string): RefineOutput {
  const value = JSON.parse(raw) as Record<string, unknown>
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Output is not an object')
  const comment = value.comment
  if (typeof comment !== 'string' || comment.trim() === '') throw new Error('Output has no comment')
  return {
    status: oneOf(['refined', 'questions'] as const, value.status, 'status'),
    comment: comment.trim(),
    type: oneOf(ISSUE_TYPES, value.type, 'type'),
    priority: oneOf(PRIORITIES, value.priority, 'priority'),
  }
}

const CREDENTIAL_SHAPES: Array<[string, RegExp]> = [
  ['GitHub token', /\bgh[opsur]_[A-Za-z0-9]{20,}/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['API key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['OAuth token field', /"(?:access|refresh|id)_token"/],
]

/**
 * Why `text` must not be published, or null. Checks for the given secret
 * values and for credential-shaped strings. This replaces Actions' own job
 * output check, which fires on every JSON result (see issue-refine.yml).
 */
export function credentialProblem(text: string, secrets: Array<string | undefined>): string | null {
  if (secrets.some(secret => secret && secret.length >= 8 && text.includes(secret))) {
    return 'contains a secret value of this job'
  }
  const shape = CREDENTIAL_SHAPES.find(([, pattern]) => pattern.test(text))
  return shape ? `contains something shaped like a ${shape[0]}` : null
}

/** What the plan comment records about itself, in a hidden line. */
export interface PlanMeta {
  /** The Type and Priority the AI owns: values it set that nobody has changed since. */
  type: string | null
  priority: string | null
  /** Values the AI was about to write when it last saved the comment; also its own. */
  pendingType: string | null
  pendingPriority: string | null
  status: RefineOutput['status'] | null
  /** The workflow run that wrote the comment; an older run must not overwrite it. */
  run: number | null
}

const NO_META: PlanMeta = { type: null, priority: null, pendingType: null, pendingPriority: null, status: null, run: null }
const META_PREFIX = '<!-- issue-refinement-meta '
const META = /^<!-- issue-refinement-meta (\{[^\n]*?\}) -->$/m

const text = (v: unknown) => (typeof v === 'string' ? v : null)

/** Reads the plan comment's hidden metadata; anything malformed reads as none. */
export function metaFrom(planComment: string | null): PlanMeta {
  const match = planComment ? META.exec(planComment) : null
  if (!match) return NO_META
  try {
    const value = JSON.parse(match[1]!) as Record<string, unknown>
    const status = value.status === 'refined' || value.status === 'questions' ? value.status : null
    const run = typeof value.run === 'number' && Number.isSafeInteger(value.run) ? value.run : null
    return {
      type: text(value.type),
      priority: text(value.priority),
      pendingType: text(value.pendingType),
      pendingPriority: text(value.pendingPriority),
      status,
      run,
    }
  } catch {
    return NO_META
  }
}

/** Whether a run may write over the plan comment that `existing` describes. */
export function isStaleRun(existing: PlanMeta, run: number): boolean {
  return existing.run !== null && existing.run > run
}

const isAis = (current: string | null, aiValues: Array<string | null>) =>
  current !== null && aiValues.includes(current)

/**
 * The value to write to a field, or null to leave it. The AI fills an empty
 * field and updates one holding a value of its own (`aiValues`: what it owns
 * and what it was about to write), but never overrides a person's choice.
 */
export function fieldToApply(current: string | null, aiValues: Array<string | null>, proposed: string): string | null {
  if (current === proposed) return null
  if (current === null || isAis(current, aiValues)) return proposed
  return null
}

/**
 * Defuses @mentions in the agent's text, which issue authors can steer: a
 * zero-width space after `@` stops GitHub from notifying anyone.
 */
export function neutralizeMentions(markdown: string): string {
  return markdown.replace(/@(?=[A-Za-z0-9])/g, '@\u200b')
}

/** Whether the AI owns a field after this run: it just wrote it, or it still holds a value of the AI's. */
export function ownedAfter(current: string | null, aiValues: Array<string | null>, written: string | null): string | null {
  if (written !== null) return written
  return isAis(current, aiValues) ? current : null
}

/** Body of the plan comment. `meta.type`/`meta.priority` record what the AI owns now. */
export function renderPlanComment(output: RefineOutput, meta: PlanMeta): string {
  const intro =
    output.status === 'questions'
      ? 'メンテナの判断が必要な点があります（AI による整理・自動）。書き込み権限のある方が返信すると、その判断で整理し直します。報告者の方の回答は必要ありません。'
      : 'AI による整理です（自動）。Issue の本文は書き換えていません。前提が違う場合は本文を編集すると整理し直します。'
  return [
    PLAN_MARKER,
    `${META_PREFIX}${JSON.stringify({ ...meta, status: output.status })} -->`,
    intro,
    '',
    neutralizeMentions(output.comment),
    '',
    '---',
    `Type: ${output.type} / Priority: ${output.priority}（AI の判断。人が設定・変更した値は上書きしません）`,
  ].join('\n')
}

const OUTPUT_LINE = /::pullfrog-output::([A-Za-z0-9+/=]*)(\*\*\*)?\s*$/gm

/** Base64 of a lone `}`: how a JSON object ends when its length leaves one byte over. */
const CLOSING_BRACE_BASE64 = 'fQ=='

const isJson = (text: string) => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * The agent's structured output, decoded from the last `::pullfrog-output::`
 * line Pullfrog writes to the job log (utils/runLifecycle.ts at the pinned
 * version). Reading it from the log lets a clean job pick it up, so nothing
 * of ours runs after the agent in the job the agent could have tampered with.
 *
 * Pullfrog registers each line of its multi-line CODEX_AUTH_JSON as a secret,
 * a bare `}` included, and Actions also masks secrets' base64 forms. When the
 * output's final `}` encodes alone, the line ends in `***` instead of `fQ==`;
 * that tail is restored, and kept only if the result parses as JSON.
 */
export function pullfrogOutputFromLog(log: string): string | null {
  const last = [...log.matchAll(OUTPUT_LINE)].at(-1)
  if (!last?.[1]) return null
  const [, base64, masked] = last
  if (!masked) return Buffer.from(base64, 'base64').toString('utf8')
  const restored = Buffer.from(base64 + CLOSING_BRACE_BASE64, 'base64').toString('utf8')
  return isJson(restored) ? restored : null
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

/**
 * The distinct people who commented, in order of first comment: bots and
 * anything not shaped like a GitHub login are dropped, since the result is
 * written into the agent's prompt.
 */
export function humanCommenters(comments: Array<{ user: { login: string; type?: string } | null }>): string[] {
  const logins = comments
    .map(comment => comment.user)
    .filter(user => user !== null && user.type !== 'Bot' && LOGIN.test(user.login))
    .map(user => user!.login)
  return [...new Set(logins)]
}
