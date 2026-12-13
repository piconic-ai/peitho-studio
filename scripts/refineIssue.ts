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
  issueAuthor: string
  needsRefinement: boolean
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
  const answerer = comment.author === facts.issueAuthor || facts.commenterCanWrite
  if (facts.needsRefinement && answerer) return run('reply while the issue awaits answers')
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

export interface AppliedFields {
  type: string | null
  priority: string | null
}

const APPLIED_PREFIX = '<!-- issue-refinement-applied '
const APPLIED = /^<!-- issue-refinement-applied (\{[^\n]*?\}) -->$/m

/** The Type and Priority the AI last applied, recorded in its plan comment. */
export function appliedFrom(planComment: string | null): AppliedFields {
  const match = planComment ? APPLIED.exec(planComment) : null
  if (!match) return { type: null, priority: null }
  try {
    const value = JSON.parse(match[1]!) as Record<string, unknown>
    const text = (v: unknown) => (typeof v === 'string' ? v : null)
    return { type: text(value.type), priority: text(value.priority) }
  } catch {
    return { type: null, priority: null }
  }
}

/**
 * The value to write to a field, or null to leave it. The AI fills an empty
 * field and updates one it set itself, but never overrides a person's choice.
 */
export function fieldToApply(current: string | null, lastApplied: string | null, proposed: string): string | null {
  if (current === proposed) return null
  if (current === null || current === lastApplied) return proposed
  return null
}

/** Body of the plan comment. `applied` records what the AI owns now. */
export function renderPlanComment(output: RefineOutput, issueAuthor: string, applied: AppliedFields): string {
  const intro =
    output.status === 'questions'
      ? `@${issueAuthor} 整理を進めるために、次の点を教えてください。返信すると自動で整理し直します。`
      : 'AI による整理です（自動）。Issue の本文は書き換えていません。前提が違う場合は本文を編集すると整理し直します。'
  return [
    PLAN_MARKER,
    `${APPLIED_PREFIX}${JSON.stringify(applied)} -->`,
    intro,
    '',
    output.comment,
    '',
    '---',
    `Type: ${output.type} / Priority: ${output.priority}（AI の判断。人が設定・変更した値は上書きしません）`,
  ].join('\n')
}
