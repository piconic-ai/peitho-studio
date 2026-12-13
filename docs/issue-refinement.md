# Issue refinement

An issue is ready to implement once it is refined. GitHub Actions checks
this and nudges the issues that are not ready yet. The planning rules
themselves come from `AGENTS.md`; this page describes how they are checked.

## The rules

Every open issue needs:

- **Type**: Bug, Feature or Task (the organization's Issue Types).
- **Priority**: Urgent, High, Medium or Low (the organization's Priority
  issue field). A person sets it; no automation picks it.
- **A body in one of these forms.** A form matches when each of its headings
  (any level, `#` to `######`) is present and has content under it.

| Form | Headings | Ready to implement |
|---|---|---|
| 整理済み (refined) | 目的, スコープと除外, 調査結果, 方針, レイヤー責務, テスト, 受け入れ条件 | yes |
| 未整理のアイデア (idea) | 分かっていること, 未解決の問い | no |
| Bug 報告 (bug report) | 現象, 再現手順 | no |

A heading matches when it contains the name or an alias: `スコープ`/`範囲`,
`調査`, `レイヤー`/`責務`, `完了条件` for 受け入れ条件, and `未確認の点`/`未解決`
for 未解決の問い. So `## 目的と現在地` counts as 目的.

These do not count as content: whitespace, HTML comments, and Issue Forms'
`_No response_`. Headings inside code fences or collapsed `<details>` blocks
are ignored; `<details>` holds supplementary material, such as the original
`todo/` file a migrated issue quotes.

In 受け入れ条件, keep automated checks and items needing human judgment apart
(`AGENTS.md`). This split is not checked mechanically; `/refine` drafts it.

An issue is in one of three states:

- **ready**: Type and Priority set, body refined.
- **unrefined**: Type and Priority set, body is an idea or a bug report. A
  legitimate stage, but not ready to implement.
- **violation**: Type or Priority missing, or the body matches no form.

## What runs

`.github/workflows/issue-refinement.yml`:

- **sync**: when an issue is opened, edited, reopened or has its Type changed,
  plus a weekly sweep of every open issue and manual runs. Issues that are not
  ready get the `needs-refinement` label and one bot comment saying what is
  missing; the comment is edited in place on later runs, never reposted. Once
  an issue is ready, the label goes and the comment says so. Changing Priority
  raises no event, so the sweep (or a manual run) picks it up.
- **gate**: on every PR, each issue the body links with a closing keyword
  (`Closes`/`Fixes`/`Resolves #N`) or `Refs`/`Part of #N` must be ready, or the
  check fails. PRs that link no issue pass. The issue is re-evaluated, not its
  label. After refining an issue, re-run the failed check.

`.github/workflows/issue-refine.yml`: someone with write access comments
`/refine` on an issue (optionally followed by instructions) and Pullfrog
posts a draft of the refined body as a comment. It never edits the issue;
adopting the draft is up to a person. The instructions it follows are in
`.github/pullfrog/refine-issue.md`.

The issue forms under `.github/ISSUE_TEMPLATE/` set the Type and produce the
idea or bug-report form. A refined plan can be written straight into a blank
issue.

## Code

- `scripts/issueRefinement.ts`: the rules, as pure functions.
- `scripts/check-issue-refinement.ts`: the GitHub REST calls (`issue <n>`,
  `sweep`, `pr <n>`); needs `GITHUB_TOKEN` and `GITHUB_REPOSITORY`. Running
  `pr <n>` locally with `GITHUB_TOKEN=$(gh auth token)` is read-only.

The Priority field is visible to organization members only. Unauthenticated
API calls see no Priority; the Actions `GITHUB_TOKEN` does see it.
