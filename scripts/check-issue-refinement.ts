// Checks issues against the refinement rules (docs/issue-refinement.md).
//
//   bun scripts/check-issue-refinement.ts issue <number>  sync one issue's label
//   bun scripts/check-issue-refinement.ts sweep           sync every open issue
//   bun scripts/check-issue-refinement.ts pr <number>     fail unless every linked issue is ready
//
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY (owner/repo), as GitHub Actions provides.
import { linkedIssueNumbers } from './issueRefinement'
import {
  api,
  evaluate,
  fetchIssue,
  findPlan,
  type Issue,
  listComments,
  paginate,
  repo,
  rulesUrl,
  syncIssue,
} from './issueRefinementGitHub'

function parseNumber(value: string | undefined): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Not an issue number: ${value}`)
  return number
}

async function runSweep(): Promise<void> {
  const issues = (await paginate<Issue>('/issues?state=open')).filter(issue => !issue.pull_request)
  // syncIssue refetches each issue: the list is a snapshot, and an issue event
  // may have synced a newer state since.
  for (const issue of issues) await syncIssue(issue.number)
}

interface PrIssueResult {
  line: string
  failed: boolean
}

async function checkPrIssue(number: number): Promise<PrIssueResult | null> {
  const issue = await fetchIssue(number)
  if (!issue) return { line: `- #${number}: not found (wrong number or deleted issue)`, failed: true }
  if (issue.pull_request) return null
  if (issue.state !== 'open') return { line: `- #${number} ${issue.title}: closed, skipped`, failed: false }
  const evaluation = evaluate(issue, findPlan(await listComments(number)))
  const head = `- #${number} ${issue.title}: ${evaluation.status}`
  return {
    line: [head, ...evaluation.problems.map(problem => `  - ${problem}`)].join('\n'),
    failed: evaluation.status !== 'ready',
  }
}

async function runPr(number: number): Promise<void> {
  const pr = await api<{ body: string | null }>('GET', `/pulls/${number}`)
  const linked = linkedIssueNumbers(pr.body, repo)
  const results: PrIssueResult[] = []
  for (const issueNumber of linked) {
    const result = await checkPrIssue(issueNumber)
    if (result) results.push(result)
  }
  const failed = results.some(result => result.failed)
  const summary = [
    '## Issue refinement',
    '',
    results.length === 0
      ? 'No linked issues (`Closes #N` / `Refs #N`); nothing to check.'
      : results.map(result => result.line).join('\n'),
    '',
    failed
      ? `Not refined yet; the refine workflow answers on the issue (with a plan or questions): ${rulesUrl}`
      : 'All linked open issues are refined.',
  ].join('\n')
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) await Bun.write(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
  if (failed) process.exit(1)
}

const [mode, arg] = process.argv.slice(2)
if (mode === 'issue') await syncIssue(parseNumber(arg))
else if (mode === 'sweep') await runSweep()
else if (mode === 'pr') await runPr(parseNumber(arg))
else throw new Error('Usage: check-issue-refinement.ts issue <number> | sweep | pr <number>')
