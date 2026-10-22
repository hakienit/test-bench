export const meta = {
  name: 'review',
  description: 'Review a Test Bench branch: security, correctness and test coverage in parallel, each finding verified by a skeptic',
  whenToUse: 'Before a release or merge. Args: { base: "main" } (default main); reviews base...HEAD plus uncommitted work',
  phases: [
    { title: 'Review', detail: 'security-reviewer, code-reviewer, qa-engineer (coverage)' },
    { title: 'Verify', detail: 'a second reviewer tries to refute each medium-or-worse finding' },
  ],
}

const BASE = (args && args.base) || 'main'
const SCOPE = `the changes in git diff ${BASE}...HEAD plus uncommitted work`
const FINDINGS = {
  type: 'object',
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'file', 'problem', 'scenario', 'fix'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          file: { type: 'string' },
          problem: { type: 'string' },
          scenario: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
  },
}
const VERDICT = {
  type: 'object',
  required: ['real', 'reason'],
  properties: { real: { type: 'boolean' }, reason: { type: 'string' } },
}
const LENSES = [
  { agentType: 'security-reviewer', prompt: `Security review of ${SCOPE}.` },
  { agentType: 'code-reviewer', prompt: `Correctness and simplicity review of ${SCOPE}.` },
  { agentType: 'qa-engineer', prompt: `Do not write tests. List behaviour in ${SCOPE} that no test covers, as findings (what could break unnoticed). Do not edit files.` },
]

phase('Review')
const results = await pipeline(
  LENSES,
  // A release review is where certainty matters most: every lens at its model's ceiling (opus high, sonnet xhigh).
  (lens) => agent(lens.prompt, { agentType: lens.agentType, effort: lens.agentType === 'qa-engineer' ? 'xhigh' : 'high', schema: FINDINGS, phase: 'Review', label: lens.agentType }),
  (found, lens) =>
    parallel(
      (found ? found.findings : []).map((f) => () =>
        f.severity === 'low'
          ? Promise.resolve({ ...f, lens: lens.agentType, verdict: { real: true, reason: 'low severity, not verified' } })
          : agent(
              `Try to refute this finding about ${SCOPE}. Read the code. Default to real=false if it does not hold.\n` +
                `[${f.severity}] ${f.file}: ${f.problem}\nScenario: ${f.scenario}`,
              { agentType: lens.agentType === 'security-reviewer' ? 'code-reviewer' : 'security-reviewer', effort: 'high', schema: VERDICT, phase: 'Verify', label: `verify ${f.file}` },
            ).then((verdict) => ({ ...f, lens: lens.agentType, verdict })),
      ),
    ),
)

const order = { critical: 0, high: 1, medium: 2, low: 3 }
const all = results.filter(Boolean).flat().filter(Boolean)
const confirmed = all.filter((f) => f.verdict && f.verdict.real).sort((a, b) => order[a.severity] - order[b.severity])
log(`${confirmed.length} of ${all.length} findings confirmed`)
return { base: BASE, confirmed, refuted: all.filter((f) => !f.verdict || !f.verdict.real).map((f) => `${f.file}: ${f.problem}`) }
