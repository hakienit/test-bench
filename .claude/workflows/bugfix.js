export const meta = {
  name: 'bugfix',
  description: 'Fix a Test Bench bug: reproduce with a failing test, fix in the owning area, verify',
  whenToUse: 'For a bug ticket (tracker issue TB-NNN; dossier in private/specs/<ID>*.md). Args: { ticket: "TB-013" }',
  phases: [
    { title: 'Reproduce', detail: 'qa-engineer writes a test that fails because of the bug' },
    { title: 'Fix', detail: 'the owning engineer makes it pass without weakening it' },
    { title: 'Verify', detail: 'gates and code review' },
  ],
}

const ID = typeof args === 'string' ? args : args && args.ticket
if (!ID) throw new Error('Pass the ticket ID, e.g. args = { ticket: "TB-013" }')

const OWNERS = ['backend-engineer', 'frontend-engineer', 'devops-engineer']
const REPRO = {
  type: 'object',
  required: ['reproduced', 'analysis'],
  properties: {
    reproduced: { type: 'boolean' },
    test: { type: 'string', description: 'file and test name that fails now' },
    owner: { type: 'string', enum: OWNERS },
    analysis: { type: 'string', description: 'root cause as far as known, with file:line' },
  },
}
const FINDINGS = {
  type: 'object',
  required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'file', 'problem', 'fix'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          file: { type: 'string' },
          problem: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
  },
}

phase('Reproduce')
const repro = await agent(
  `Bug ticket ${ID} (the EM's request text is below or in private/specs/${ID}*.md). Write the smallest automated test that fails because of this bug, run it to show it fails, ` +
    `and name the engineer who owns the code at fault (CLAUDE.md, Team).`,
  // Finding a root cause is the hard part of a bug: sonnet at its ceiling.
  { agentType: 'qa-engineer', effort: 'xhigh', schema: REPRO, label: 'reproduce' },
)
if (!repro || !repro.reproduced) return { ticket: ID, reproduced: false, analysis: repro ? repro.analysis : 'qa-engineer did not finish' }

phase('Fix')
const fix = await agent(
  `Bug ticket ${ID}. The failing test ${repro.test} shows it. Analysis: ${repro.analysis}\n` +
    `Fix the root cause in shared code (check every caller), keep the test unchanged, and run your package's tests.`,
  { agentType: repro.owner || 'backend-engineer', effort: 'xhigh', label: 'fix' },
)

phase('Verify')
const [gates, review] = await parallel([
  () => agent(`Bug ticket ${ID}: run ${repro.test}, then pnpm check (and e2e if apps/web or apps/server changed). Report failures as findings.`, {
    // Only runs commands and reports: haiku is enough.
    agentType: 'qa-engineer', model: 'haiku', effort: 'max', schema: FINDINGS, phase: 'Verify', label: 'gates',
  }),
  () => agent(`Bug ticket ${ID}: review the uncommitted fix (git diff). Is the root cause fixed, are other callers safe, is the test meaningful?`, {
    agentType: 'code-reviewer', schema: FINDINGS, phase: 'Verify', label: 'review',
  }),
])
return { ticket: ID, test: repro.test, analysis: repro.analysis, fix, gates, review }
