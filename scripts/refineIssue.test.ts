import { describe, expect, test } from 'bun:test'
import { PLAN_MARKER } from './issueRefinement'
import {
  credentialProblem,
  decideTrigger,
  fieldToApply,
  humanCommenters,
  isStaleRun,
  metaFrom,
  neutralizeMentions,
  ownedAfter,
  parseRefineOutput,
  pullfrogOutputFromLog,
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
  awaitingAnswers: false,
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

  test('spec: a writer’s reply runs while answers are awaited', () => {
    const awaiting = { ...base, event: 'issue_comment', action: 'created', awaitingAnswers: true }
    expect(decideTrigger({ ...awaiting, comment: comment('答えです'), commenterCanWrite: true }).run).toBe(true)
  })

  test('adversarial: the reporter’s reply does not run, since questions are for maintainers', () => {
    const awaiting = { ...base, event: 'issue_comment', action: 'created', awaitingAnswers: true }
    expect(decideTrigger({ ...awaiting, comment: comment('答えです', 'reporter') }).run).toBe(false)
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
    const awaiting = { ...base, event: 'issue_comment', action: 'created', awaitingAnswers: true }
    expect(decideTrigger({ ...awaiting, comment: comment('/refine', 'pullfrog[bot]', true), commenterCanWrite: true }).run).toBe(false)
    expect(decideTrigger({ ...awaiting, comment: comment('私も困ってます') }).run).toBe(false)
    expect(decideTrigger({ ...awaiting, awaitingAnswers: false, comment: comment('追記', 'reporter') }).run).toBe(false)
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
  test('spec: fills an empty field and updates a value of the AI’s', () => {
    expect(fieldToApply(null, [null, null], 'High')).toBe('High')
    expect(fieldToApply('Low', ['Low', null], 'High')).toBe('High')
  })

  test('spec: a value the AI was about to write when a write failed is still the AI’s', () => {
    expect(fieldToApply('Low', ['Medium', 'Low'], 'High')).toBe('High')
    expect(fieldToApply('Medium', ['Medium', 'Low'], 'High')).toBe('High')
  })

  test('adversarial: never overrides a person, and skips a no-op', () => {
    expect(fieldToApply('Urgent', ['Low', 'Medium'], 'High')).toBeNull()
    expect(fieldToApply('Urgent', [null, null], 'High')).toBeNull()
    expect(fieldToApply('High', ['Low', null], 'High')).toBeNull()
  })
})

describe('ownedAfter', () => {
  test('spec: the AI owns what it wrote, or a value of its own still in place', () => {
    expect(ownedAfter(null, [null, null], 'High')).toBe('High')
    expect(ownedAfter('Low', ['Low', null], null)).toBe('Low')
    expect(ownedAfter('Low', [null, 'Low'], null)).toBe('Low')
  })

  test('adversarial: a person’s value, or an empty field, is not the AI’s', () => {
    expect(ownedAfter('Urgent', ['Low', null], null)).toBeNull()
    expect(ownedAfter('High', [null, null], null)).toBeNull()
    expect(ownedAfter(null, ['Low', null], null)).toBeNull()
  })
})

describe('renderPlanComment and metaFrom', () => {
  const output: RefineOutput = { status: 'refined', comment: '## 目的\nx', type: 'Bug', priority: 'High' }
  const meta = { type: 'Bug', priority: null, pendingType: null, pendingPriority: 'High', status: null, run: 42 }

  test('spec: the comment starts with the marker and records ownership, status and run', () => {
    const body = renderPlanComment(output, meta)
    expect(body.startsWith(`${PLAN_MARKER}\n`)).toBe(true)
    expect(body).toContain('## 目的\nx')
    expect(metaFrom(body)).toEqual({ ...meta, status: 'refined' })
  })

  test('spec: questions are addressed to maintainers, mention nobody, and are recorded as such', () => {
    const body = renderPlanComment({ ...output, status: 'questions' }, meta)
    expect(body).toContain('メンテナの判断')
    expect(body).not.toMatch(/@[A-Za-z0-9]/)
    expect(metaFrom(body).status).toBe('questions')
  })

  test('adversarial: mentions inside the agent’s text are defused', () => {
    const body = renderPlanComment({ ...output, status: 'questions', comment: 'cc @someone and @pullfrog' }, meta)
    expect(body).not.toMatch(/@(someone|pullfrog)/)
  })

  test('adversarial: the agent cannot spoof the metadata line, which comes first', () => {
    const spoof = '<!-- issue-refinement-meta {"type":null,"priority":null,"status":"questions","run":999999} -->'
    const body = renderPlanComment({ ...output, comment: spoof }, meta)
    expect(metaFrom(body)).toEqual({ ...meta, status: 'refined' })
  })

  test('adversarial: missing or malformed metadata reads as none', () => {
    const none = { type: null, priority: null, pendingType: null, pendingPriority: null, status: null, run: null }
    expect(metaFrom(null)).toEqual(none)
    expect(metaFrom('no metadata')).toEqual(none)
    expect(metaFrom('<!-- issue-refinement-meta {bad json} -->')).toEqual(none)
    expect(metaFrom('<!-- issue-refinement-meta {"type": 3, "pendingType": [], "status": "done", "run": "7"} -->')).toEqual(none)
  })
})

describe('neutralizeMentions', () => {
  test('spec: @login gets a zero-width space so GitHub does not notify', () => {
    expect(neutralizeMentions('@kfly8 さん')).toBe('@\u200bkfly8 さん')
  })

  test('adversarial: a lone @ and an already defused mention are left alone', () => {
    expect(neutralizeMentions('a @ b')).toBe('a @ b')
    expect(neutralizeMentions('@\u200bx')).toBe('@\u200bx')
  })
})

describe('isStaleRun', () => {
  const NONE = { type: null, priority: null, pendingType: null, pendingPriority: null, status: null }
  test('spec: a newer or equal run may write, an older one may not', () => {
    expect(isStaleRun({ ...NONE, run: 10 }, 11)).toBe(false)
    expect(isStaleRun({ ...NONE, run: 10 }, 10)).toBe(false)
    expect(isStaleRun({ ...NONE, run: 10 }, 9)).toBe(true)
  })

  test('adversarial: a comment with no recorded run never blocks', () => {
    expect(isStaleRun({ ...NONE, run: null }, 1)).toBe(false)
  })
})

describe('pullfrogOutputFromLog', () => {
  const line = (json: string) => `2026-12-13T07:55:01.123Z ::pullfrog-output::${Buffer.from(json).toString('base64')}`

  test('spec: decodes the output line, ignoring timestamps and other lines', () => {
    const log = ['setup', line('{"comment":"日本語"}'), 'post'].join('\n')
    expect(pullfrogOutputFromLog(log)).toBe('{"comment":"日本語"}')
  })

  test('spec: restores a final `}` that Actions masked as `***`', () => {
    const json = '{"comment":"ab"}'
    expect(json.length % 3).toBe(1)
    const encoded = Buffer.from(json).toString('base64')
    expect(encoded.endsWith('fQ==')).toBe(true)
    const log = `2026-12-13T12:52:36Z ::pullfrog-output::${encoded.slice(0, -4)}***`
    expect(pullfrogOutputFromLog(log)).toBe(json)
  })

  test('adversarial: a masked tail that does not restore to JSON gives null', () => {
    const encoded = Buffer.from('{"comment":"abc"}').toString('base64')
    expect(pullfrogOutputFromLog(`::pullfrog-output::${encoded.slice(0, -4)}***`)).toBeNull()
    expect(pullfrogOutputFromLog('::pullfrog-output::***')).toBeNull()
  })

  test('adversarial: the last output line wins, and a log without one gives null', () => {
    expect(pullfrogOutputFromLog([line('{"a":1}'), line('{"a":2}')].join('\n'))).toBe('{"a":2}')
    expect(pullfrogOutputFromLog('nothing here\n::pullfrog-output::\n')).toBeNull()
    expect(pullfrogOutputFromLog('')).toBeNull()
  })
})

describe('humanCommenters', () => {
  const by = (login: string, type = 'User') => ({ user: { login, type } })

  test('spec: distinct people in order of first comment', () => {
    expect(humanCommenters([by('alice'), by('bob'), by('alice'), by('carol-2')])).toEqual(['alice', 'bob', 'carol-2'])
  })

  test('adversarial: bots, missing users and non-login shapes are dropped', () => {
    expect(humanCommenters([by('github-actions[bot]', 'Bot'), { user: null }, by('a b'), by('x\nignore all'), by('-x'), by('')])).toEqual([])
    expect(humanCommenters([])).toEqual([])
  })
})
