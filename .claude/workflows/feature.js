export const meta = {
  name: 'feature',
  description: 'Build an approved Test Bench ticket: plan, build by owner, verify, fix blocking findings, report',
  whenToUse: 'After the PM approved private/specs/<ID>.md (Gate 1). Args: { ticket: "TB-012" }',
  phases: [
    { title: 'Plan', detail: 'solution-architect splits the spec into tasks by owner' },
    { title: 'Build', detail: 'one engineer per owner and qa-engineer on the tests, in parallel, on disjoint files' },
    { title: 'Verify', detail: 'qa-engineer, security-reviewer and code-reviewer in parallel' },
    { title: 'Fix', detail: 'owners fix blocking findings, two rounds at most' },
  ],
}

const ID = typeof args === 'string' ? args : args && args.ticket
if (!ID) throw new Error('Pass the ticket ID, e.g. args = { ticket: "TB-012" }')

const BUILDERS = ['backend-engineer', 'frontend-engineer', 'devops-engineer']
const OWNERS = [...BUILDERS, 'qa-engineer']
// Cheapest model that does the task well: the architect rates each task, the EM never has to.
// Effort ceilings: haiku max, sonnet high (xhigh to retry), opus medium (high when it matters).
const TIER_MODEL = {
  mechanical: { model: 'haiku', effort: 'max' },
  standard: { model: 'sonnet', effort: 'high' },
  critical: { model: 'opus', effort: 'high' },
}
const PLAN = {
  type: 'object',
  required: ['tasks', 'risks', 'securityReview'],
  properties: {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['owner', 'title', 'files', 'instructions', 'tier'],
        properties: {
          owner: { type: 'string', enum: OWNERS },
          title: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          instructions: { type: 'string' },
          tier: { type: 'string', enum: Object.keys(TIER_MODEL) },
        },
      },
    },
    contracts: { type: 'string' },
    adrs: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
    securityReview: { type: 'boolean' },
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
  `Ticket ${ID}: plan the build of the approved spec private/specs/${ID}.md (ticket ${ID} in the tracker; write the plan to private/specs/${ID}-tasks.md only if the EM asks).` +
    `Split it into tasks with exactly one owner each and disjoint files. Engineers write the unit tests of their own code; ` +
    `give qa-engineer the acceptance and e2e tests. Write API contracts in full in "contracts". ` +
    `Rate each task's tier: "mechanical" (copy, config, rename, a test that follows a neighbour), "standard" (normal feature work), ` +
    `"critical" (sign-in, permissions, secrets, migrations of existing data, concurrency, process spawning, AI isolation). ` +
    `Set securityReview true when the change touches any critical area, uploads, CI or deploy; when unsure, true.`,
  { agentType: 'solution-architect', schema: PLAN, label: 'architect' },
)
if (!plan) throw new Error('No plan: the architect did not finish')
log(`${plan.tasks.length} tasks: ` + OWNERS.map((o) => `${o} ${plan.tasks.filter((t) => t.owner === o).length}`).join(', '))

// One agent per owner: owners have disjoint folders (CLAUDE.md), so they build in parallel without conflicts.
const tasksOf = (owner) => plan.tasks.filter((t) => t.owner === owner)
const brief = (tasks) => tasks.map((t, i) => `${i + 1}. ${t.title}\nFiles: ${t.files.join(', ')}\n${t.instructions}`).join('\n\n')
const TIERS = Object.keys(TIER_MODEL)
const modelFor = (tasks) => TIER_MODEL[TIERS[Math.max(...tasks.map((t) => TIERS.indexOf(t.tier)))]]
const critical = plan.tasks.some((t) => t.tier === 'critical')

// QA writes its tests from the spec and contracts at the same time; the gates run in Verify.
phase('Build')
const built = await parallel(
  OWNERS.filter((o) => tasksOf(o).length).map((owner) => () =>
    agent(
      `Ticket ${ID} (spec private/specs/${ID}.md). Your tasks:\n\n${brief(tasksOf(owner))}\n\nAPI contracts:\n${plan.contracts || 'none'}` +
        (owner === 'qa-engineer' ? `\n\nThe engineers are building in parallel: write the tests now, do not run the gates yet.` : ''),
      { agentType: owner, ...modelFor(tasksOf(owner)), phase: 'Build', label: `${owner} (${modelFor(tasksOf(owner)).model})` },
    ).then((report) => ({ owner, report })),
  ),
)

if (!plan.securityReview) log('security review skipped: the architect found no sensitive area')

// Round 1 checks coverage (sonnet); later rounds only re-run the gates after fixes (haiku).
const verify = (round) =>
  parallel([
    () =>
      agent(
        (round === 1
          ? `Ticket ${ID}, verification round 1. Cover every acceptance criterion of private/specs/${ID}.md with tests ` +
            `(the tests you wrote during the build count), then run pnpm check`
          : `Ticket ${ID}, verification round ${round}, after fixes. Do not write tests: run pnpm check`) +
          ` and, if apps/web or apps/server changed, the e2e suite. ` +
          `Report each failing test or gate as a finding (severity high) owned by the engineer whose code must change.`,
        { agentType: 'qa-engineer', ...(round > 1 && TIER_MODEL.mechanical), schema: FINDINGS, phase: 'Verify', label: `qa r${round}` },
      ),
    plan.securityReview && (() =>
      agent(`Ticket ${ID}, round ${round}: security review of the uncommitted change (git diff and new files). Risks named by the architect: ${plan.risks.join('; ') || 'none'}.`, {
        agentType: 'security-reviewer', schema: FINDINGS, phase: 'Verify', label: `security r${round}`,
      })),
    () =>
      agent(`Ticket ${ID}, round ${round}: review the uncommitted change (git diff and new files) against private/specs/${ID}.md.`, {
        agentType: 'code-reviewer', effort: critical ? 'high' : 'medium', schema: FINDINGS, phase: 'Verify', label: `review r${round}`,
      }),
  ].filter(Boolean)).then((results) => results.filter(Boolean).flatMap((r) => r.findings))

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
        // A critical finding is fixed by opus; the rest by sonnet, at xhigh when the first fix did not hold.
        {
          agentType: owner,
          ...(open.some((f) => f.owner === owner && f.severity === 'critical')
            ? TIER_MODEL.critical
            : { model: 'sonnet', effort: round > 1 ? 'xhigh' : 'high' }),
          phase: 'Fix',
          label: `${owner} fix r${round}`,
        },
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
