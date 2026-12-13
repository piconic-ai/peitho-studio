import { describe, expect, test } from 'bun:test'
import { PLAN_MARKER } from './issueRefinement'
import {
  appliedFrom,
  credentialProblem,
  decideTrigger,
  fieldToApply,
  parseRefineOutput,
  renderPlanComment,
  type RefineOutput,
  type TriggerFacts,
} from './refineIssue'

const base: TriggerFacts = {
  event: 'issues',
  action: 'opened',
  bodyChanged: false,
  isPullRequest: false,
  issueOpen: true,
  issueAuthor: 'reporter',
  needsRefinement: false,
  comment: null,
  commenterCanWrite: false,
}
const comment = (body: string, author = 'someone', isBot = false) => ({ body, author, isBot })

describe('decideTrigger', () => {
  test('spec: new, reopened and body-edited issues run, as do manual runs', () => {
    expect(decideTrigger(base).run).toBe(true)
    expect(decideTrigger({ ...base, action: 'reopened' }).run).toBe(true)
    expect(decideTrigger({ ...base, action: 'edited', bodyChanged: true }).run).toBe(true)
    expect(decideTrigger({ ...base, event: 'workflow_dispatch', action: null }).run).toBe(true)
  })

  test('spec: a reply from the author or a writer runs while answers are awaited', () => {
    const awaiting = { ...base, event: 'issue_comment', action: 'created', needsRefinement: true }
    expect(decideTrigger({ ...awaiting, comment: comment('答えです', 'reporter') }).run).toBe(true)
    expect(decideTrigger({ ...awaiting, comment: comment('答えです'), commenterCanWrite: true }).run).toBe(true)
  })

  test('spec: /refine runs for writers whatever the label', () => {
    const facts = { ...base, event: 'issue_comment', action: 'created', comment: comment('  /refine 再調査して') }
    expect(decideTrigger({ ...facts, commenterCanWrite: true }).run).toBe(true)
    expect(decideTrigger(facts).run).toBe(false)
  })

  test('adversarial: title-only edits, label changes and other actions do not run', () => {
    for (const action of ['edited', 'labeled', 'typed', 'closed', null]) {
      expect(decideTrigger({ ...base, action }).run).toBe(false)
    }
  })

  test('adversarial: bots, bystanders and replies on refined issues do not run', () => {
    const awaiting = { ...base, event: 'issue_comment', action: 'created', needsRefinement: true }
    expect(decideTrigger({ ...awaiting, comment: comment('/refine', 'pullfrog[bot]', true), commenterCanWrite: true }).run).toBe(false)
    expect(decideTrigger({ ...awaiting, comment: comment('私も困ってます') }).run).toBe(false)
    expect(decideTrigger({ ...awaiting, needsRefinement: false, comment: comment('追記', 'reporter') }).run).toBe(false)
    expect(decideTrigger({ ...awaiting, action: 'edited', comment: comment('答え', 'reporter') }).run).toBe(false)
    expect(decideTrigger({ ...awaiting, comment: null }).run).toBe(false)
  })

  test('adversarial: pull requests, closed issues and unknown events never run', () => {
    expect(decideTrigger({ ...base, isPullRequest: true }).run).toBe(false)
    expect(decideTrigger({ ...base, issueOpen: false }).run).toBe(false)
    expect(decideTrigger({ ...base, event: 'workflow_dispatch', issueOpen: false }).run).toBe(false)
    expect(decideTrigger({ ...base, event: 'push' }).run).toBe(false)
  })
})

describe('parseRefineOutput', () => {
  const valid = { status: 'refined', comment: ' ## 目的\nx ', type: 'Bug', priority: 'High' }

  test('spec: reads a valid result and trims the comment', () => {
    expect(parseRefineOutput(JSON.stringify(valid))).toEqual({ ...valid, comment: '## 目的\nx' } as RefineOutput)
  })

  test('adversarial: invalid JSON, wrong shapes and out-of-enum values are rejected', () => {
    const bad = [
      'not json',
      'null',
      '[]',
      '"text"',
      JSON.stringify({ ...valid, comment: '  ' }),
      JSON.stringify({ ...valid, comment: 3 }),
      JSON.stringify({ ...valid, status: 'done' }),
      JSON.stringify({ ...valid, type: 'Epic' }),
      JSON.stringify({ ...valid, priority: 'P0' }),
      JSON.stringify({ comment: 'x' }),
    ]
    for (const raw of bad) expect(() => parseRefineOutput(raw)).toThrow()
  })
})

describe('credentialProblem', () => {
  test('spec: an ordinary plan passes', () => {
    expect(credentialProblem('## 目的\n`ghost` と `skip-list` の話。{"a": 1}', ['secret-token-value'])).toBeNull()
  })

  test('adversarial: secret values and credential shapes are refused', () => {
    expect(credentialProblem('token secret-token-value here', ['secret-token-value'])).toContain('secret')
    const shaped = [
      'ghs_abcdefghijklmnopqrstuvwxyz12',
      'github_pat_abcdefghijklmnopqrstu_123',
      'sk-proj-abcdefghijklmnopqrstu',
      'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.sig',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      '{"refresh_token": "x"}',
    ]
    for (const text of shaped) expect(credentialProblem(text, [])).not.toBeNull()
  })

  test('adversarial: empty or short secrets do not match everything', () => {
    expect(credentialProblem('anything at all', ['', undefined, '{', '}'])).toBeNull()
  })
})

describe('fieldToApply', () => {
  test('spec: fills an empty field and updates the AI’s own earlier value', () => {
    expect(fieldToApply(null, null, 'High')).toBe('High')
    expect(fieldToApply('Low', 'Low', 'High')).toBe('High')
  })

  test('adversarial: a person’s value is kept, and an unchanged value is not rewritten', () => {
    expect(fieldToApply('Urgent', 'Low', 'High')).toBeNull()
    expect(fieldToApply('Urgent', null, 'High')).toBeNull()
    expect(fieldToApply('High', 'Low', 'High')).toBeNull()
  })
})

describe('renderPlanComment and appliedFrom', () => {
  const output: RefineOutput = { status: 'refined', comment: '## 目的\nx', type: 'Bug', priority: 'High' }

  test('spec: the comment starts with the marker and records what the AI applied', () => {
    const body = renderPlanComment(output, 'reporter', { type: 'Bug', priority: null })
    expect(body.startsWith(`${PLAN_MARKER}\n`)).toBe(true)
    expect(body).toContain('## 目的\nx')
    expect(appliedFrom(body)).toEqual({ type: 'Bug', priority: null })
  })

  test('spec: questions mention the author', () => {
    const body = renderPlanComment({ ...output, status: 'questions' }, 'reporter', { type: null, priority: null })
    expect(body).toContain('@reporter')
  })

  test('adversarial: missing, malformed or injected metadata reads as nothing applied', () => {
    expect(appliedFrom(null)).toEqual({ type: null, priority: null })
    expect(appliedFrom('no metadata')).toEqual({ type: null, priority: null })
    expect(appliedFrom('<!-- issue-refinement-applied {bad json} -->')).toEqual({ type: null, priority: null })
    expect(appliedFrom('<!-- issue-refinement-applied {"type": 3} -->')).toEqual({ type: null, priority: null })
  })
})
