import { describe, expect, test } from 'bun:test'
import {
  evaluateIssue,
  hasContent,
  linkedIssueNumbers,
  matchForm,
  parseSections,
  priorityFrom,
  renderStickyComment,
  STICKY_MARKER,
} from './issueRefinement'

const refinedBody = `## 目的
PDF に書き出せるようにする。

## スコープと除外
書き出しのみ。印刷は除外。

## 調査結果
peitho-core に PDF 出力がある。

## 方針
CLI を呼ぶ。

## レイヤー責務
peitho.rs が呼び出しを持つ。

## テスト
spec と adversarial。

## 受け入れ条件
- [ ] 書き出せる
`

const ideaBody = `## 分かっていること
- 通知の仕組みがある

## 未解決の問い
- どこに出すか
`

const bugFormBody = `### 現象

サムネイルが動かない

### 再現手順

1. ドラッグする

### 期待する動作

_No response_
`

const ready = { type: 'Feature', priority: 'Medium' }

describe('parseSections', () => {
  test('spec: maps each heading to the text under it', () => {
    const sections = parseSections('intro\n## A\nfirst\n### B\nsecond\n')
    expect([...sections.keys()]).toEqual(['A', 'B'])
    expect(sections.get('A')?.trim()).toBe('first')
    expect(sections.get('B')?.trim()).toBe('second')
  })

  test('adversarial: headings inside code fences, closing hashes and CRLF', () => {
    const sections = parseSections('## Real ##\r\n```\n## Fake\n```\ntext\r\n')
    expect([...sections.keys()]).toEqual(['Real'])
    expect(sections.get('Real')).toContain('## Fake')
  })

  test('adversarial: headings inside <details> are supplementary and ignored', () => {
    const body = '## Plan\nreal\n<details>\n<summary>old todo</summary>\n\n## テスト\nold\n</details>\n<DETAILS open>\n## 方針\n</DETAILS>\n'
    expect([...parseSections(body).keys()]).toEqual(['Plan'])
  })

  test('adversarial: an unclosed <details> is kept rather than swallowing the rest', () => {
    expect([...parseSections('<details>\n## 目的\nkept\n').keys()]).toEqual(['目的'])
  })

  test('adversarial: empty body and text without headings yield nothing', () => {
    expect(parseSections('').size).toBe(0)
    expect(parseSections('just words\n#hashtag\n').size).toBe(0)
  })
})

describe('hasContent', () => {
  test('spec: ordinary text counts', () => {
    expect(hasContent('- item\n')).toBe(true)
  })

  test('adversarial: whitespace, HTML comments and _No response_ do not count', () => {
    for (const text of ['', '  \n\t\n', '<!-- fill me -->\n', '\n_No response_\n', '<!--\nmulti\n-->_No response_']) {
      expect(hasContent(text)).toBe(false)
    }
  })
})

describe('matchForm', () => {
  test('spec: recognises the refined, idea and bug-report forms', () => {
    expect(matchForm(refinedBody)?.name).toBe('refined')
    expect(matchForm(ideaBody)?.name).toBe('idea')
    expect(matchForm(bugFormBody)?.name).toBe('bug-report')
  })

  test('spec: heading aliases and extra words in headings are accepted', () => {
    const body = refinedBody.replace('## 目的', '## 目的と現在地').replace('## 受け入れ条件', '## 残作業・完了条件')
    expect(matchForm(body)?.name).toBe('refined')
  })

  test('adversarial: a refined body with one empty section falls back to no form', () => {
    expect(matchForm(refinedBody.replace('CLI を呼ぶ。', '<!-- TODO -->'))).toBeNull()
  })

  test('adversarial: a refined body that also has idea sections stays refined', () => {
    expect(matchForm(`${refinedBody}\n${ideaBody}`)?.name).toBe('refined')
  })

  test('adversarial: free-form bodies and empty bodies match nothing', () => {
    for (const body of ['', '- 上に動かない\n- 下に変に動く\n', '## Problem\nEnglish plan\n']) {
      expect(matchForm(body)).toBeNull()
    }
  })
})

describe('evaluateIssue', () => {
  test('spec: refined body with type and priority is ready', () => {
    expect(evaluateIssue({ ...ready, body: refinedBody })).toEqual({ status: 'ready', form: 'refined', problems: [] })
  })

  test('spec: idea and bug-report forms are unrefined, not violations', () => {
    expect(evaluateIssue({ ...ready, body: ideaBody }).status).toBe('unrefined')
    expect(evaluateIssue({ type: 'Bug', priority: 'High', body: bugFormBody }).status).toBe('unrefined')
  })

  test('adversarial: missing type and priority are each reported even on a refined body', () => {
    const result = evaluateIssue({ type: null, priority: null, body: refinedBody })
    expect(result.status).toBe('violation')
    expect(result.form).toBe('refined')
    expect(result.problems).toHaveLength(2)
  })

  test('adversarial: unknown type or priority names count as unset', () => {
    const result = evaluateIssue({ type: 'Epic', priority: 'P0', body: refinedBody })
    expect(result.problems.map(p => p.slice(0, 4))).toEqual(['Type', 'Prio'])
  })

  test('adversarial: null body lists every refined heading as missing', () => {
    const result = evaluateIssue({ ...ready, body: null })
    expect(result.status).toBe('violation')
    expect(result.problems[0]).toContain('目的、スコープと除外、調査結果、方針、レイヤー責務、テスト、受け入れ条件')
  })
})

describe('renderStickyComment', () => {
  const url = 'https://example.test/rules'

  test('spec: every state starts with the marker so the comment can be found again', () => {
    for (const body of [refinedBody, ideaBody, '']) {
      const comment = renderStickyComment(evaluateIssue({ ...ready, body }), url)
      expect(comment.startsWith(STICKY_MARKER)).toBe(true)
    }
  })

  test('spec: violations list each problem and link the rules', () => {
    const comment = renderStickyComment(evaluateIssue({ type: null, priority: null, body: '' }), url)
    expect(comment.match(/^- /gm)).toHaveLength(3)
    expect(comment).toContain(url)
    expect(comment).toContain('/refine')
  })

  test('spec: unrefined names its stage', () => {
    expect(renderStickyComment(evaluateIssue({ ...ready, body: ideaBody }), url)).toContain('未整理のアイデア')
  })
})

describe('linkedIssueNumbers', () => {
  test('spec: closing keywords and Refs in any case, deduplicated and sorted', () => {
    const body = 'Closes #12\nfixes: #3\nRefs #12\nResolved #40\npart of #7\nREF #9'
    expect(linkedIssueNumbers(body)).toEqual([3, 7, 9, 12, 40])
  })

  test('adversarial: bare mentions, other repositories and lookalike words are ignored', () => {
    const body = [
      'by @someone in #262',
      'Closes piconic-ai/barefootjs#5',
      'prefixes #8',
      'enclosed #11',
      'Fixes #0',
      'Closes#14',
    ].join('\n')
    expect(linkedIssueNumbers(body)).toEqual([])
  })

  test('adversarial: null and empty bodies link nothing', () => {
    expect(linkedIssueNumbers(null)).toEqual([])
    expect(linkedIssueNumbers('')).toEqual([])
  })
})

describe('priorityFrom', () => {
  test('spec: reads the Priority option name', () => {
    const values = [
      { issue_field_name: 'Effort', single_select_option: { name: 'Low' } },
      { issue_field_name: 'Priority', single_select_option: { name: 'High' } },
    ]
    expect(priorityFrom(values)).toBe('High')
  })

  test('adversarial: absent, empty or malformed values give null', () => {
    expect(priorityFrom(undefined)).toBeNull()
    expect(priorityFrom(null)).toBeNull()
    expect(priorityFrom([])).toBeNull()
    expect(priorityFrom([{ issue_field_name: 'Priority', single_select_option: null }])).toBeNull()
  })
})
