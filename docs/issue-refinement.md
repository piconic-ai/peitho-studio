# Issue refinement

An issue is ready to implement once it is refined. Refining is automatic:
when an issue is opened or its body edited, an AI agent (Pullfrog) writes a
plan, or asks the questions that block one, in a single bot comment, and
sets Type and Priority. Questions go to maintainers, never to the reporter;
nobody adopts or reviews the plan, and nobody rewrites the reporter's issue
body. The
planning rules themselves come from `AGENTS.md`; this page describes how
they are produced and checked.

## The rules

Every open issue needs:

- **Type**: Bug, Feature or Task (the organization's Issue Types).
- **Priority**: Urgent, High, Medium or Low (the organization's Priority
  issue field).
- **A plan in one of these forms**, in the refine workflow's plan comment
  once there is one (it may hold open questions even when the body looks
  planned), otherwise in the issue body. A form matches when each of its headings
  (any level, `#` to `######`) is present and has content under it. A
  section's content runs to the next heading of the same or a higher level,
  so subsections (`### 自動チェック` under `## 受け入れ条件`) count.

| Form | Headings | Ready to implement |
|---|---|---|
| 整理済み (refined) | 目的, スコープと除外, 調査結果, 方針, レイヤー責務, テスト, 受け入れ条件 | yes |
| 未整理のアイデア (idea) | 分かっていること, 未解決の問い | no |
| Bug 報告 (bug report) | 現象, 再現手順 | no |

A heading matches when it contains the name or an alias: `スコープ`/`範囲`,
`調査`, `レイヤー`/`責務`, `完了条件` for 受け入れ条件, and `未確認の点`/`未解決`
for 未解決の問い. So `## 目的と現在地` counts as 目的. Each heading satisfies at
most one section, and a heading that is exactly the name wins over one that
merely contains it: `## テスト方針` alone cannot stand for both 方針 and テスト.

These do not count as content: whitespace, headings, HTML comments, and
Issue Forms' `_No response_`. Lines inside code fences (closed per CommonMark:
same character, at least as long), HTML comments or `<details>` blocks are
never headings,
though their text still counts as content of the section around them.
`<details>` holds supplementary material, such as the original `todo/` file
a migrated issue quotes.

In 受け入れ条件, keep automated checks and items needing human judgment apart
(`AGENTS.md`). This split is not checked mechanically; the refine agent
writes it.

An issue is in one of three states:

- **ready**: Type and Priority set, plan refined.
- **unrefined**: Type and Priority set, but the best plan is an idea or a bug
  report, typically the agent's questions awaiting answers.
- **violation**: Type or Priority missing, or no plan matches any form.

## What runs

`.github/workflows/issue-refine.yml` refines:

- **When**: an issue is opened, reopened or has its body edited; someone
  with write access replies while the plan comment holds questions, or
  comments `/refine`; or a manual run names an issue
  (`gh workflow run issue-refine.yml -f issue=N`). Anyone's issue qualifies.
  A newer event cancels a run still in progress for the same issue.
- **What**: the agent follows `.github/pullfrog/refine-issue.md`. It prefers a
  plan, filling gaps in the report with stated assumptions; it asks
  questions only for a choice the maintainers must make (product direction,
  a design decision with real trade-offs). Questions mention nobody and are
  answered by a maintainer's reply; the reporter's replies do not count.
- **Applying**: the post job keeps one plan comment per issue, starting with
  `<!-- issue-refinement-plan -->`, and updates it on later runs (a run older
  than the one that wrote the comment leaves it alone). A hidden line in it
  records the status and which Type and Priority the AI owns, saved before
  the fields are written so a failed write cannot pass the AI's value off as
  a person's. It sets a field when the field is empty or still holds a value
  of the AI's, so a value a
  person changed is never overwritten. It cannot tell a person re-selecting
  the AI's own value apart from no change, and if the plan comment is
  deleted, the AI treats the current values as a person's and stops updating
  them. Then it syncs the label.
- **Safety**: the drafting job's `GITHUB_TOKEN` can only read, and it is
  passed to Pullfrog as `GH_TOKEN`, so the action uses it for git and its
  GitHub tools instead of minting its own write-capable token. Nothing else
  runs in that job after the agent: its shell sandbox leaves the workspace
  and tool caches writable, so a later step there could run planted code
  while the job's OIDC token is available. A separate job on a fresh runner
  reads the agent's output from the drafting job's log, validates it against
  the schema, refuses it if it contains a token or a credential-shaped
  string, defuses @mentions in it, and only then writes.

`.github/workflows/issue-refinement.yml` checks:

- **sync**: when an issue is opened, edited, reopened or has its Type changed,
  plus a weekly sweep and manual runs, sets or clears `needs-refinement`. It
  also deletes bot comments from earlier versions of this setup. Changing
  Priority raises no event, so the sweep (or a manual run) picks it up.
- **gate**: on every PR, each issue the body links with a closing keyword
  (`Closes`/`Fixes`/`Resolves #N`) or `Refs`/`Part of #N`, as `#N` or as the
  issue's URL, must be ready, or the check fails. References inside code or
  HTML comments are examples, not links. A linked number that does
  not exist fails too; closed issues and PRs that link no issue pass. The
  issue is re-evaluated, not its label. After the issue is refined, re-run
  the failed check. The gate runs the PR's own copy of the script, so it
  reminds rather than enforces.

The issue forms under `.github/ISSUE_TEMPLATE/` set the Type and collect a
report; the agent takes it from there.

## Code

- `scripts/issueRefinement.ts`: the rules, as pure functions.
- `scripts/refineIssue.ts`: the refine workflow's decisions, as pure
  functions (when to run, vetting the agent's output, the plan comment, when
  the AI may overwrite Type or Priority).
- `scripts/issueRefinementGitHub.ts`: the GitHub REST calls both CLIs share.
- `scripts/check-issue-refinement.ts`: `issue <n>`, `sweep`, `pr <n>`.
  Running `pr <n>` locally with `GITHUB_TOKEN=$(gh auth token)
  GITHUB_REPOSITORY=…` is read-only.
- `scripts/refine-issue.ts`: `decide`, `check-draft`, `post`, used by
  `issue-refine.yml`.

The Priority field is visible to organization members only. Unauthenticated
API calls see no Priority; the Actions `GITHUB_TOKEN` does see it.
