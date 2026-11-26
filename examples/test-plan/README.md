# Test Bench test plan as a Test Bench project

The scenarios of [docs/test-scenarios.md](../../docs/test-scenarios.md) as cases you can import into Test Bench
and run by hand in its own manual runner. Running the plan on Test Bench itself is also the quickest way to learn the
product. The plan behind it is [docs/test-plan.md](../../docs/test-plan.md).

## What is in the file

`test-bench-test-plan.json` is one case file (schema 2) with 202 cases, one for each scenario `TS-<area>-<nn>`.

| Field | What it holds |
| ----- | ------------- |
| Key | `TP-<area>-<nn>`, for example `TP-RUN-06` is scenario `TS-RUN-06` |
| Folder | The area: Setup, start-up and first use; Projects, environments, repositories, secrets and integrations; Automated runs; Test cases; Requirements and documents; AI drafting; Manual testing; Results, overview and reports; Team sharing (shared folder, local mode); Desktop app (install, launch, update); Hosted mode (accounts, roles, external users); Data safety and security sweeps; Accessibility, responsive layout, help and plain words |
| Priority | P0 is `critical`, P1 is `high`, P2 is `medium`, P3 is `low` |
| Category | `security` for security scenarios, `authorization` for permission scenarios, `accessibility`, `performance`, otherwise `functional` |
| Objective, preconditions, test data, steps, postconditions | The scenario's own text. Every step has an action and an expected result. |
| Risks | The risk the scenario protects against: `R-DATA`, `R-SECRET`, `R-PERM`, `R-AIOUT`, `R-WRONG`, `R-FIRSTUSE`, `R-PLATFORM` |
| Tags | `area:<code>`, `type:<functional, negative, boundary, security, accessibility, usability, data, performance>`, `priority:P0..P3`, `coverage:<auto, part, gap, manual>`, `needs:<real-ai, tracker, second-os, desktop, hosted>` and `finding:<F-nn or D-n>` where the scenario describes behaviour that is still open |
| Status, type | `ready` and `manual`, so a new cycle takes them |

The cases are written to the case template and pass the Review tab (Clear). Every case links a risk, not a
requirement, so no requirement document has to be loaded first.

`coverage:auto` means automated tests already prove the scenario, `part` that they prove part of it, `gap` that no
automated test does, `manual` that it cannot be automated. A case tagged `finding:` describes the correct behaviour
of something the product does not do yet: it is expected to fail until the finding is fixed.

## Import it

1. Start a throwaway Test Bench (see the test plan, Environments):
   `node packages/cli/bin/test-bench.mjs start --data-dir <temp>/data --port 4430 --insecure-memory-key`, and open the
   link it prints.
2. Create a project (Projects, New project), for example `Test Bench test plan`.
3. Open Test cases, press Import (or use Import in the sidebar), choose `test-bench-test-plan.json`.
4. The page says `Imported test-bench-test-plan.json: 202 new, 0 updated, 0 unchanged.` Test cases now lists 202
   cases in 13 folders. Importing the same file again changes nothing (`0 new, 0 updated, 202 unchanged`).

The API route is `POST /api/v1/projects/<id>/cases/import?format=json` with the file as the body.

## Plan a cycle and run it

1. Open Manual QC and press New cycle. A cycle takes cases by Folder, Tag and Priority filters; it does not let you
   pick single cases. Leave Include drafts off.
2. Useful cycles:
   - First look at the product: Folder `Setup, start-up and first use`.
   - Release smoke: Priority `critical` (all P0 scenarios).
   - The next end-to-end work: Tag `coverage:gap`.
   - What needs a real Claude: Tag `needs:real-ai`.
3. Open the cycle and run it with the keyboard: `P` pass, `F` fail, `B` blocked, `S` skip, `A` pass the rest, `D` fail
   and open a defect, `Esc` leave a text box, `Enter` save, `?` all keys. Paste a screenshot onto a step with Ctrl+V.
4. A scenario that needs something you do not have (a real Claude, GitLab or Jira, a second computer, the desktop app,
   a hosted instance) is tagged `needs:...`; mark it Blocked with a note, not Passed.
5. Reports and exports, Manual QC report, gives the executed cycle as a document.

## Keeping it in step

The catalogue in `docs/test-scenarios.md` and this file were written from one list of scenarios and must say the same.
There is no generator in the repository, so when a scenario changes, change both by hand, and keep the keys: a key
that is reused for a different scenario overwrites the case on the next import and makes a new version. Export the
project from Test Bench (Test cases, JSON) after a change if you prefer to keep the file in step that way.
