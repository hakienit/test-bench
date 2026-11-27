// Every sentence of the onboarding guidance (TB-057): Getting started, Help, the glossary. One catalog keyed by id;
// `en` is required, another language may add its own key and anything it lacks falls back to `en` (see `guide`).
// A name written in straight double quotes is an on-screen name (a sidebar item, a tab, a button): the catalog test
// checks each one against the rendered source, so a rename fails it. Never quote an example value or a document title.
// An external account sees the glossary words it is allowed (see guidance.ts); those texts avoid member, repository,
// secret, token, tracker and AI job. Texts of the checklist items 1 to 10 never use the word AI.
export const GUIDE: Record<string, { en: string } & Partial<Record<string, string>>> = {
  "start.title": { en: "Getting started" },
  "start.count": { en: "{done} of {total} done" },
  "start.collapsed": { en: "Getting started: {done} of {total} done" },
  "start.next": { en: "Next" },
  "start.optional": { en: "Optional" },
  "start.state.done": { en: "Done" },
  "start.state.todo": { en: "To do" },
  "start.state.error": { en: "Could not check" },
  "start.state.checking": { en: "Checking…" },
  "start.retry": { en: "Retry" },
  "start.show": { en: "Show steps" },
  "start.hideSteps": { en: "Hide steps" },
  "start.hide": { en: "Hide" },
  "start.hidden": { en: "Getting started is hidden. Show it again from the Help menu (?) in the top bar." },
  "start.needsProject": { en: "Create a project first." },
  "start.open": { en: "Open {name}" },
  "start.tab.environments": { en: "Environments" },
  "start.tab.repositories": { en: "Repositories" },
  "start.tab.integrations": { en: "Integrations" },
  "start.run.link": { en: "Start a run" },

  "start.project.title": { en: "Create a project" },
  "start.project.text": { en: "Create a project for the application you want to test. Environments, suites, cases and runs all belong to a project." },
  "start.environment.title": { en: "Add an environment" },
  "start.environment.text": { en: 'Add a name and the base URL your tests run against, for example staging. Do it on the "Environments" tab of the project.' },
  "start.repository.title": { en: "Add a repository" },
  "start.repository.text": {
    en: 'Point Test Bench at the folder that holds your test code, on the "Repositories" tab of the project: an absolute folder path, or a Git address to copy it from.',
  },
  "start.repository.text.hosted": {
    en: 'Connect GitLab on the project\'s "Repositories" tab: enter the repository\'s https address and a read-only token, and Test Bench copies the code to /data/repos/<folder> on the VM and installs its dependencies. A folder already prepared on the VM can be added with "Already on the VM"; see deploy/README.md, section Running suites on a hosted instance.',
  },
  "start.repository.starter": { en: "No test code? Create starter tests" },
  "start.suite.title": { en: "Add a suite" },
  "start.suite.text": { en: 'A suite is one test command to run. Add one on "Run suites": its repository, test tool and command.' },
  "start.run.title": { en: "Run it once" },
  "start.run.text": { en: 'Start the suite on "Run suites" and open the run when it ends. A failed run opens on its "Errors" tab.' },
  "start.case.title": { en: "Write a case by hand" },
  "start.case.text": { en: 'Write one test case with steps and expected results in "Test cases". Cases that runs create on their own do not count.' },
  "start.document.title": { en: "Load a requirements document" },
  "start.document.text": { en: 'Load a PDF, Word, Markdown or Excel file on "Requirement documents", so cases can be linked to requirements and gaps show.' },
  "start.cycle.title": { en: "Run a manual cycle" },
  "start.cycle.text": { en: 'A cycle is one round of manual testing. Start one in "Manual QC", pick the cases and record a result for each.' },
  "start.accounts.title": { en: "Add accounts and roles" },
  "start.accounts.text": { en: 'Add the people who test on "Settings". Internal accounts get a role per project; external accounts are Viewers with an end date.' },
  "start.token.title": { en: "Create a CI upload token" },
  "start.token.text": { en: 'Let a pipeline send its test results to this project; the "Integrations" tab shows how.' },
  "start.ai.title": { en: "Verify an AI engine" },
  "start.ai.text": { en: "Optional. AI features need an engine that has passed Verify: one short test call that records whether the engine kept to its limits." },

  "start.sample.button": { en: "Try the sample project" },
  "start.sample.busy": { en: "Creating the sample project…" },
  "start.sample.title": { en: "Sample data" },
  "start.sample.notice": { en: "This project holds demo data to look around in. Nothing in it ran on this computer. Delete it on \"Projects\" when you are done." },
  "start.sample.create": { en: "Create your own project" },

  "help.title": { en: "Help" },
  "help.order.title": { en: "Order of work" },
  "help.order.intro": { en: "Do these in order the first time. Each step opens the place where you do it. Which steps you see depends on what your account may do." },
  "help.tip.defect": { en: 'Failing a manual step can open a defect, but that needs an issue tracker: set one up on the "Integrations" tab of the project, or type an issue key by hand.' },
  "help.tip.link": { en: 'To link a case to a requirement, use "Link cases" on the "Requirements" tab of Test cases, or the Requirements field of the case. Load the document first so the key exists.' },
  "help.tip.trace": { en: "To open a failed test's trace, download it from the \"Evidence\" tab of the run and open it with the test tool's trace viewer." },
  "help.order.none": { en: "There are no setup steps for your access. Use the sidebar to open what you were given." },
  "help.order.wait": { en: "Loading the steps for your access…" },
  "help.words.title": { en: "Words" },
  "help.words.where": { en: "Where:" },
  "help.keys.title": { en: "Keys" },
  "help.keys.intro": { en: "Letter keys do nothing while focus is in a text field. Press ? anywhere to see this list in a window." },
  "help.keys.everywhere": { en: "Everywhere" },
  "help.ai.title": { en: "AI" },
  "help.ai.local": {
    en: "AI needs an engine verified on this computer. Verify makes one short test call with your own account and records whether the engine kept to its limits: a coding engine stayed inside its folder and off the network; the text engine made no tool call and no secret reached its answer.",
  },
  "help.ai.admin": {
    en: "AI needs an engine verified on this instance. Verify makes one short test call with this instance's sign-in and records whether the engine kept to its limits: a coding engine stayed inside its folder and off the network; the text engine made no tool call and no secret reached its answer.",
  },
  "help.ai.member": { en: "AI needs an engine verified on this instance. Ask an admin to verify one." },
  "help.ai.link": { en: "AI providers" },
  "help.sample.title": { en: "Sample project" },
  "help.sample.text": {
    en: "Not sure where to start? The sample project holds demo data: a failed run to read, a requirement no case covers yet and a manual round to try. Nothing in it ran on this computer. Delete it on \"Projects\" when you are done.",
  },
  "help.reset.title": { en: "Reset guidance" },
  "help.reset.text": { en: "Shows the Getting started panel again and forgets where a guided tour stopped. Your projects, cases, runs, theme and help icons stay as they are." },
  "help.reset.button": { en: "Reset guidance" },
  "help.reset.done": { en: "Guidance reset." },

  "menu.help": { en: "Help and getting started" },
  "menu.show": { en: "Show getting started" },
  "menu.palette": { en: "Help" },

  "word.project": { en: "The application you test. Environments, suites, cases and runs all belong to one project, which you choose in the top bar." },
  "word.environment": { en: "A named place your tests run against, for example staging, with its base URL. Add one on the \"Environments\" tab of a project." },
  "word.repository": { en: 'The code your suites run. Add it on the "Repositories" tab of a project, as a folder path or a Git address.' },
  "word.suite": { en: "One test command to run, with its test tool and environment. Add suites on the page where you start runs." },
  "word.target": { en: "A part of a suite to run, one per line as id: arguments. Leave the default all: to run the whole suite." },
  "word.secret": {
    en: "A variable is a plain setting handed to a run, readable by everyone on the project. A secret is encrypted, never shown again, and given to a suite by name.",
  },
  "word.run": { en: "One execution of a suite, with its results, log and evidence. A pipeline can also send a run in." },
  "word.gate": { en: "The check on a finished run: it fails while a failure is not quarantined. The run page shows how many failures block it." },
  "word.cycle": { en: "A cycle is one round of manual testing over chosen cases, with a result for each. A plan is a saved choice of cases a cycle can start from." },
  "word.case": { en: "One test: written by hand with steps and expected results, or created from an automated run. All cases are listed in \"Test cases\"." },
  "word.requirement": { en: "Something the product must do, with a key such as FR-1. Cases are linked to requirements to show what is covered." },
  "word.document": { en: "A PDF, Word, Markdown or Excel file whose requirements Test Bench reads. You check what it found before anything is saved." },
  "word.draft": { en: 'A case the AI proposes. It waits in the "Drafts inbox" until you accept it; nothing becomes a case without you.' },
  "word.coverage": { en: "How many requirements have at least one case linked to them. Overview shows the total; the traceability view shows which ones." },
  "word.traceability": { en: 'The "Traceability" tab of Test cases: each requirement beside the cases that cover it. A requirement with no case is a gap.' },
  "word.verdict": { en: "Blocked means a blocker check is not met; the checks are advice and never stop saving." },
  "word.quarantine": { en: "A case set aside while a known problem is fixed, with a reason, an owner and an end date. Its failures stop blocking the gate until it is released." },
  "word.flaky": { en: 'A case whose result kept changing in recent runs, or that passed only on a retry. The "Flaky" view lists them.' },
  "word.evidence": { en: "What a run or a manual result leaves behind: error text, screenshots, video, a trace, notes. Open it on the run's \"Evidence\" tab." },
  "word.provider": { en: 'An AI engine Test Bench can call, such as a command-line agent you are signed in to. Listed in "AI providers"; Verify tests it once, and only a verified engine is used.' },
};

/** The sentence for `key` in `lang`; a language without it falls back to English. An unknown key is a bug, so it throws. */
export function guide(key: string, lang = "en"): string {
  const entry = GUIDE[key];
  if (!entry) throw new Error("Unknown guidance key: " + key);
  return entry[lang] ?? entry.en;
}

/** `fill("{done} of {total}", { done: 1, total: 8 })`. */
export const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ""));
