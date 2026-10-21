export const meta = {
  name: 'feature',
  description: 'Build an approved Test Bench ticket: plan, build by owner, verify, fix blocking findings, report',
  whenToUse: 'After the PM approved docs/specs/<ID>.md (Gate 1). Args: { ticket: "TB-012" }',
  phases: [
    { title: 'Plan', detail: 'solution-architect splits the spec into tasks by owner' },
    { title: 'Build', detail: 'one engineer per owner, in parallel, on disjoint files' },
    { title: 'Verify', detail: 'qa-engineer, security-reviewer and code-reviewer in parallel' },
    { title: 'Fix', detail: 'owners fix blocking findings, two rounds at most' },
  ],
}

const ID = typeof args === 'string' ? args : args && args.ticket
if (!ID) throw new Error('Pass the ticket ID, e.g. args = { ticket: "TB-012" }')

const BUILDERS = ['backend-engineer', 'frontend-engineer', 'devops-engineer']
const OWNERS = [...BUILDERS, 'qa-engineer']
const PLAN = {
  type: 'object',
  required: ['tasks', 'risks'],
  properties: {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['owner', 'title', 'files', 'instructions'],
        properties: {
          owner: { type: 'string', enum: OWNERS },
          title: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          instructions: { type: 'string' },
        },
      },
    },
    contracts: { type: 'string' },
    adrs: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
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
        required: ['severity', 'file', 'problem', 'fix', 'owner'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          file: { type: 'string' },
          problem: { type: 'string' },
          fix: { type: 'string' },
          owner: { type: 'string', enum: OWNERS },
        },
      },
    },
  },
}
const blocking = (f) => f.severity === 'critical' || f.severity === 'high'

phase('Plan')
const plan = await agent(
  `Ticket ${ID}: plan the build of the approved spec docs/specs/${ID}.md (ticket private/board/${ID}.md). ` +
    `Split it into tasks with exactly one owner each and disjoint files. Engineers write the unit tests of their own code; ` +
    `give qa-engineer the acceptance and e2e tests. Write API contracts in full in "contracts".`,
  { agentType: 'solution-architect', schema: PLAN, label: 'architect' },
)
if (!plan) throw new Error('No plan: the architect did not finish')
log(`${plan.tasks.length} tasks: ` + OWNERS.map((o) => `${o} ${plan.tasks.filter((t) => t.owner === o).length}`).join(', '))

// One agent per owner: owners have disjoint folders (CLAUDE.md), so they build in parallel without conflicts.
const tasksOf = (owner) => plan.tasks.filter((t) => t.owner === owner)
const brief = (tasks) => tasks.map((t, i) => `${i + 1}. ${t.title}\nFiles: ${t.files.join(', ')}\n${t.instructions}`).join('\n\n')

phase('Build')
const built = await parallel(
  BUILDERS.filter((o) => tasksOf(o).length).map((owner) => () =>
    agent(
      `Ticket ${ID} (spec docs/specs/${ID}.md). Your tasks:\n\n${brief(tasksOf(owner))}\n\nAPI contracts:\n${plan.contracts || 'none'}`,
      { agentType: owner, phase: 'Build', label: owner },
    ).then((report) => ({ owner, report })),
  ),
)

const verify = (round) =>
  parallel([
    () =>
      agent(
        `Ticket ${ID}, verification round ${round}. Cover every acceptance criterion of docs/specs/${ID}.md with tests` +
          (tasksOf('qa-engineer').length ? ` (your tasks:\n${brief(tasksOf('qa-engineer'))})` : '') +
          `, then run pnpm check and, if apps/web or apps/server changed, the e2e suite. ` +
          `Report each failing test or gate as a finding (severity high) owned by the engineer whose code must change.`,
        { agentType: 'qa-engineer', schema: FINDINGS, phase: 'Verify', label: `qa r${round}` },
      ),
    () =>
      agent(`Ticket ${ID}, round ${round}: security review of the uncommitted change (git diff and new files). Risks named by the architect: ${plan.risks.join('; ') || 'none'}.`, {
        agentType: 'security-reviewer', schema: FINDINGS, phase: 'Verify', label: `security r${round}`,
      }),
    () =>
      agent(`Ticket ${ID}, round ${round}: review the uncommitted change (git diff and new files) against docs/specs/${ID}.md.`, {
        agentType: 'code-reviewer', schema: FINDINGS, phase: 'Verify', label: `review r${round}`,
      }),
  ]).then((results) => results.filter(Boolean).flatMap((r) => r.findings))

let findings = await verify(1)
let round = 1
while (findings.some(blocking) && round <= 2) {
  phase('Fix')
  const open = findings.filter(blocking)
  log(`round ${round}: ${open.length} blocking findings`)
  await parallel(
    OWNERS.filter((o) => open.some((f) => f.owner === o)).map((owner) => () =>
      agent(
        `Ticket ${ID}: fix these findings in your files, with a test where one is missing:\n\n` +
          open.filter((f) => f.owner === owner).map((f, i) => `${i + 1}. [${f.severity}] ${f.file}: ${f.problem}\nFix: ${f.fix}`).join('\n\n'),
        { agentType: owner, phase: 'Fix', label: `${owner} fix r${round}` },
      ),
    ),
  )
  round += 1
  findings = await verify(round)
}

const left = findings.filter(blocking)
if (left.length) log(`${left.length} blocking findings left after two fix rounds: the EM decides`)
return {
  ticket: ID,
  tasks: plan.tasks.map((t) => `${t.owner}: ${t.title}`),
  adrs: plan.adrs || [],
  risks: plan.risks,
  built: built.filter(Boolean),
  verificationRounds: round,
  blockingLeft: left,
  otherFindings: findings.filter((f) => !blocking(f)),
}
