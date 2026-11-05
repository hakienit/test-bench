# Roadmap and decisions

Test Bench is a local-first web dashboard and AI workbench that manages every testing layer for many
projects. A project is added in Test Bench itself; no project depends on Test Bench and Test Bench
depends on no project.

## Decisions

| Topic | Decision |
| ----- | -------- |
| Deployment | Local-first: one instance per developer on 127.0.0.1. Workspace and user IDs are in the schema so a hosted team mode needs no data migration. |
| Release 0.1.0 | The desktop app (ADR 0016) is how testers use 0.1.0: unsigned installers for macOS arm64, Windows x64 and Ubuntu LTS x64 from a release tag (ADR 0019). The hosted team instance is not part of 0.1.0; its code, `deploy/` and CI jobs stay. |
| Hosted MVP | One instance per environment (dev, staging, production): container on an Azure VM behind Caddy; the server stays on loopback. VM rather than Container Apps while the store is SQLite. See [architecture.md](architecture.md). |
| Accounts | Hosted only: username and password accounts created by admins (Admin is a role several accounts can hold); internal and external accounts, external ones view only and expire; custom roles with permissions, assigned per project; every project keeps a lead. Single sign-on later. Local instances have no accounts. |
| Configuration | Projects, environments, repositories, suites and secrets are configured in the Test Bench UI and stored in the per-user data directory, never in project repositories. |
| Secrets | AES-256-GCM per value, data key wrapped by an OS keystore master key; write-only API; decrypted only for the run that needs them; redacted from everything stored. |
| Results | Native Vitest, Playwright and Lighthouse CI runners with Test Bench reporters; CTRF as the primary exchange format, JUnit XML as the compatibility floor. |
| AI providers | Claude Code CLI and Codex CLI. A provider runs jobs only after its escape probe passed for the installed CLI version. |
| AI isolation | Code-changing jobs prefer an OS sandbox or container. Tool-level isolation (Claude Code restricted mode) is used only after a person allows it. |
| AI delivery | Proposals and diffs wait for a person. Agent branches use the repository's prefix, never the default or a protected branch; no force-push, no merge. |
| Design system | Own package on React Aria Components, Tailwind CSS, Lucide icons and the Inter font; permissive licences only. |
| Attribution | Commits carry no AI attribution. A merge request opened by Test Bench names Test Bench as its contributor in one section; no vendor or model is credited. |

## Milestones

| Milestone | Scope | Status |
| --------- | ----- | ------ |
| M0 | Repository skeleton, CI, coupling guard | Done |
| M1 | Design system and app shell | Done |
| M2 | Data directory, SQLite store, vault, local API, CLI | Done |
| M3 | Runners, queue, reruns, visual compare, history, legacy history import | Done |
| M4 | Case repository, requirements, traceability, cycles, manual execution, run comparison, quarantine, defects, CI ingest, reports, MCP server | Done |
| M5 | AI workbench: text jobs with proposals, code jobs in worktrees with verify, commit, push and merge request | Done |
| M6 | Push to the company GitLab repository; hosted MVP: image, compose stack, CI deploy to dev, staging and production, architecture and runbook | Ready; waiting for the repository and the Azure environments; not part of 0.1.0 |
| M7 | Desktop app and its installers, checksums, install guide and release checklist (0.1.0) | In progress |
| Next | Container and WSL2 isolation providers; CI matrix running escape probes on Windows, macOS and Linux; hosted team mode | Planned |

## Private notes

Material that names pilot clients or other testing products (benchmarks, parity runs) stays outside
the repository. Link it into a local checkout as `private/` with `pnpm private:link <folder>`; the
coupling guard then also blocks the names listed in `private/denylist.txt`.
