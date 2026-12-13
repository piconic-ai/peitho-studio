import { describe, expect, test } from 'bun:test'
import {
  commentOpenAfter,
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

const titles = (body: string) => parseSections(body).map(section => section.title)
const contentOf = (body: string, title: string) => parseSections(body).find(s => s.title === title)?.content.trim()

describe('parseSections', () => {
  test('spec: lists sections in order with the text under each', () => {
    const body = 'intro\n## A\nfirst\n## B\nsecond\n'
    expect(titles(body)).toEqual(['A', 'B'])
    expect(contentOf(body, 'A')).toBe('first')
    expect(contentOf(body, 'B')).toBe('second')
  })

  test('spec: a section includes its subsections, up to the next heading of its level', () => {
    const body = '## 受け入れ条件\n### 自動チェック\n- [ ] a\n### 人の確認\n- [ ] b\n## Next\nx\n'
    expect(titles(body)).toEqual(['受け入れ条件', '自動チェック', '人の確認', 'Next'])
    expect(contentOf(body, '受け入れ条件')).toBe('### 自動チェック\n- [ ] a\n### 人の確認\n- [ ] b')
    expect(contentOf(body, '自動チェック')).toBe('- [ ] a')
  })

  test('adversarial: closing hashes are dropped but a trailing # in the title is kept', () => {
    expect(titles('## Real ##\r\n## C#\n')).toEqual(['Real', 'C#'])
  })

  test('adversarial: headings inside code fences are content', () => {
    const body = '## Real\n```\n## Fake\n```\ntext\n'
    expect(titles(body)).toEqual(['Real'])
    expect(contentOf(body, 'Real')).toContain('## Fake')
  })

  test('adversarial: a fence closes only on the same character, at least as long', () => {
    const mixed = '## A\n```md\n~~~\n# not heading\n```\n## B\nb\n'
    expect(titles(mixed)).toEqual(['A', 'B'])
    const nested = '## A\n````md\n```js\n# not heading\n```\n````\n## B\nb\n'
    expect(titles(nested)).toEqual(['A', 'B'])
  })

  test('adversarial: headings inside <details> are content, and the text still counts', () => {
    const body = '## 調査結果\n<details>\n<summary>log</summary>\n\n## テスト\nold\n</details>\n'
    expect(titles(body)).toEqual(['調査結果'])
    expect(contentOf(body, '調査結果')).toContain('old')
  })

  test('adversarial: nested <details>, open <details> and inline mentions', () => {
    expect(titles('<details>\n<details>\ninner\n</details>\n## 目的\nhidden\n</details>\n## Shown\n')).toEqual(['Shown'])
    expect(titles('<DETAILS open>\n## 方針\n</DETAILS>\n## Shown\n')).toEqual(['Shown'])
    expect(titles('## A\n`<details>` を使う\n## B\n<details>\n## C\n</details>\n')).toEqual(['A', 'B'])
  })

  test('adversarial: headings inside a multi-line HTML comment are not sections', () => {
    expect(titles('<!--\n## 目的\nhidden\n-->\n## Shown\n')).toEqual(['Shown'])
    expect(titles('<!-- one line --> text\n## Shown\n')).toEqual(['Shown'])
    expect(titles('<!-- a --> <!--\n## Hidden\n--> tail\n## Shown\n')).toEqual(['Shown'])
    expect(titles('`<!--` in code\n## Shown\n')).toEqual(['Shown'])
  })

  test('adversarial: a comment marker inside a code fence does not hide later headings', () => {
    expect(titles('~~~html <!--\nx\n~~~\n## Shown\n')).toEqual(['Shown'])
    expect(titles('```html\n<!-- open\n```\n## Shown\n<!-- c -->\n')).toEqual(['Shown'])
  })

  test('adversarial: backticks inside an HTML comment do not hide its closer', () => {
    expect(titles('<!--\n`-->`\n## Shown\n')).toEqual(['Shown'])
  })

  test('adversarial: a <details> tag inside a comment or code span opens nothing', () => {
    expect(titles('<!-- <details> -->\n## Shown\n')).toEqual(['Shown'])
    expect(titles('Use ``<details>`` here\n## Shown\n')).toEqual(['Shown'])
  })

  test('adversarial: a fence inside an HTML comment is part of the comment', () => {
    expect(titles('<!--\n```\n-->\n## Shown\n')).toEqual(['Shown'])
  })

  test('adversarial: a plan hidden in an HTML comment is not refined', () => {
    expect(matchForm(`<!--\n${refinedBody}-->\n`)).toBeNull()
  })

  test('adversarial: <details> inside a code fence does not hide later headings', () => {
    expect(titles('```html\n<details>\n```\n## Shown\n')).toEqual(['Shown'])
  })

  test('adversarial: empty body and text without headings yield nothing', () => {
    expect(parseSections('')).toEqual([])
    expect(parseSections('just words\n#hashtag\n')).toEqual([])
  })
})

describe('commentOpenAfter', () => {
  test('spec: tracks HTML comments across lines', () => {
    expect(commentOpenAfter(false, 'text <!-- start')).toBe(true)
    expect(commentOpenAfter(true, 'still inside')).toBe(true)
    expect(commentOpenAfter(true, 'end --> text')).toBe(false)
  })

  test('adversarial: closed, reopened and code-quoted comments', () => {
    expect(commentOpenAfter(false, '<!-- a -->')).toBe(false)
    expect(commentOpenAfter(false, '<!-- a --> <!-- b')).toBe(true)
    expect(commentOpenAfter(true, 'a --> <!-- b --> c')).toBe(false)
    expect(commentOpenAfter(false, '`<!--`')).toBe(false)
    expect(commentOpenAfter(true, '`-->`')).toBe(false)
    expect(commentOpenAfter(false, '`a` <!-- `b')).toBe(true)
    expect(commentOpenAfter(false, '')).toBe(false)
  })
})

describe('hasContent', () => {
  test('spec: ordinary text counts', () => {
    expect(hasContent('- item\n')).toBe(true)
  })

  test('adversarial: whitespace, HTML comments and _No response_ do not count', () => {
    for (const text of ['', '  \n\t\n', '<!-- fill me -->\n', '\n_No response_\n', '<!--\nmulti\n-->_No response_', '### 自動チェック\n']) {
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

  test('spec: sections written as subsections only still count', () => {
    const body = refinedBody.replace('- [ ] 書き出せる', '### 自動チェック\n- [ ] a\n### 人の確認\n- [ ] b')
    expect(matchForm(body)?.name).toBe('refined')
  })

  test('adversarial: one heading cannot satisfy several sections', () => {
    const merged = '## 目的\na\n## スコープ・調査・方針・責務・テスト\nb\n## 受け入れ条件\nc\n'
    expect(matchForm(merged)).toBeNull()
    const testPlan = refinedBody.replace('## 方針\nCLI を呼ぶ。\n\n', '').replace('## テスト', '## テスト方針')
    expect(matchForm(testPlan)).toBeNull()
  })

  test('adversarial: exact titles are preferred so a compound heading does not steal one', () => {
    const body = refinedBody.replace('## テスト', '## テスト方針')
    expect(matchForm(body)?.name).toBe('refined')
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
  const repo = 'piconic-ai/peitho-studio'

  test('spec: closing keywords and Refs in any case, deduplicated and sorted', () => {
    const body = 'Closes #12\nfixes: #3\nRefs #12\nResolved #40\npart of #7\nREF #9'
    expect(linkedIssueNumbers(body, repo)).toEqual([3, 7, 9, 12, 40])
  })

  test('spec: issue URLs of the same repository count', () => {
    const body = 'Closes https://github.com/piconic-ai/peitho-studio/issues/12\nRefs https://github.com/Piconic-AI/Peitho-Studio/issues/5'
    expect(linkedIssueNumbers(body, repo)).toEqual([5, 12])
  })

  test('adversarial: bare mentions, other repositories and lookalike words are ignored', () => {
    const body = [
      'by @someone in #262',
      'Closes piconic-ai/barefootjs#5',
      'Closes https://github.com/piconic-ai/barefootjs/issues/6',
      'Closes https://github.com/piconic-ai/peitho-studio/pull/13',
      'Fixes https://github.comXpiconic-ai/peitho-studio/issues/15',
      'prefixes #8',
      'enclosed #11',
      'Fixes #0',
      'Closes#14',
    ].join('\n')
    expect(linkedIssueNumbers(body, repo)).toEqual([])
  })

  test('adversarial: references inside code or HTML comments are examples, not links', () => {
    const body = [
      'Write `Closes #1` in the PR body.',
      '```',
      'Fixes #2',
      '```',
      '~~~~md',
      '```',
      'Refs #3',
      '```',
      '~~~~',
      '<!-- Closes #4 -->',
      '<!--',
      'Resolves #5',
      '-->',
      'Refs #6',
    ].join('\n')
    expect(linkedIssueNumbers(body, repo)).toEqual([6])
  })

  test('adversarial: a comment marker inside code does not swallow a real link', () => {
    const body = ['```html', '<!-- example', '```', 'Refs #263', '<!-- checklist -->'].join('\n')
    expect(linkedIssueNumbers(body, repo)).toEqual([263])
    expect(linkedIssueNumbers('<!--\n```\n-->\nRefs #7', repo)).toEqual([7])
    expect(linkedIssueNumbers('<!--\n`-->`\nRefs #8', repo)).toEqual([8])
    expect(linkedIssueNumbers('`<!--` then Refs #9', repo)).toEqual([9])
  })

  test('adversarial: multi-backtick code spans hide the whole example', () => {
    expect(linkedIssueNumbers('Write ``Refs #417`` or ```Closes #`1` ``` there', repo)).toEqual([])
    expect(linkedIssueNumbers('`` a ` b `` Refs #5', repo)).toEqual([5])
  })

  test('adversarial: removed code never joins a keyword to a number', () => {
    expect(linkedIssueNumbers('Refs `x` #419', repo)).toEqual([])
    expect(linkedIssueNumbers('Refs\n```\ncode\n```\n#420', repo)).toEqual([])
  })

  test('adversarial: regex characters in the repository name are literal', () => {
    expect(linkedIssueNumbers('Closes https://github.com/aXb/c/issues/1', 'a.b/c')).toEqual([])
    expect(linkedIssueNumbers('Closes https://github.com/a.b/c/issues/1', 'a.b/c')).toEqual([1])
  })

  test('adversarial: null and empty bodies link nothing', () => {
    expect(linkedIssueNumbers(null, repo)).toEqual([])
    expect(linkedIssueNumbers('', repo)).toEqual([])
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
