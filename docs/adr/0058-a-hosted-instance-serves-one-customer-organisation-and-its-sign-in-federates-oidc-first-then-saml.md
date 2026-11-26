# 0058: A hosted instance serves one customer organisation, and its sign-in federates with OIDC first, then SAML

Status: accepted
Ticket: TB-076

## Context
Hosted mode is one instance per deployment stage (dev, staging, production), each fully separate on its own VM
([architecture.md](../architecture.md) sections 6, 7 and 9). Single sign-on, provisioning, hosted AI and proof that
customers never see each other's data all depend on the unit of tenancy, so it is fixed before they are built.

In the code `workspace_id` is a column on `projects`, `users` and `roles` only, always `local`, read by nothing but two
UNIQUE constraints. Everything else is instance-wide: the vault data key, the AI switches and provider probe results
(`meta`), accounts and roles, the audit log, artifact and repository folders, the run queue, and the `runner` service
that holds the Docker socket. Inside an instance the route policy (`access.ts`) separates projects.

## Decision
- **Tenancy.** A customer organisation gets its own instance, on its own VM, with its own database, vault key, data
  volume, admin, runner, proxy and certificate. "Workspace" in the product means that instance. Two customers'
  stacks never share a Docker engine, because each `runner` controls the whole engine.
- **`workspace_id`** stays constant `local`, unexposed and unused for access; new tables do not add it. A shared
  instance needs a new ADR that partitions everything listed in Context.
- **Identity.** Accounts, roles, the admin flag, memberships and external accounts stay rows in the instance's own
  database; no account directory spans customers. Federation is configured per instance: OIDC first, SAML 2.0
  second. Enforced mode turns password sign-in off for internal accounts except named break-glass admins; external
  accounts keep Test Bench passwords and end dates. Roles stay managed in Test Bench until SCIM 2.0 and group mapping
  (TB-091); deprovisioning disables, never deletes.
- **AI.** Provider and credential are chosen per instance, sealed in its vault, write-only. A hosted instance accepts
  only credentials under commercial or API terms, never a login tied to a personal subscription. Where the login
  type cannot be detected, the admin attests it when turning AI on, and the attestation is audited (TB-087).
  Local mode keeps the user's own login.
- **Residency.** No region feature: data stays where the instance is deployed. AI calls leave the instance; the
  admin switch says so.

## Isolation test plan
Each tenant is seeded with its own canary values (the pattern of section 11). Across instances, a deployment test
runs two instances from one image on two volumes. A session, CI token or sealed secret of A is refused or unreadable
by B; a run container of A neither reads B's volume nor reaches B's app. Inside an instance, `access.test.ts` and
`server.test.ts` extend per asset, and a shared mode would re-run them per workspace:
- Prompts: AI jobs, events and proposals of project A are 404 to non-members; no prompt carries another project's text.
- Results: runs, results, cycles, reports and exports of A never include B's rows.
- Caches: in-memory state holding project data (document previews, live run frames) answers only its own project
  and account.
- Files: artifacts, evidence and repository folders resolve only inside A's folders.
- Audit: no audit view or export shows A's canaries to an account without access to A, and no row holds a secret.

## Consequences
- No migration and no build in this ticket. Local mode is unchanged: no accounts, no SSO, AI under the user's login.
- Hosted: isolation rests on separate infrastructure, which is easy to show a buyer and gives residency for free.
  The cost is operational: upgrades, backups, monitoring and secrets multiply per customer, and a small team pays for
  a VM. `deploy/` and CI target three fixed stages today; provisioning per customer has no ticket yet. TB-098 becomes
  one database per customer; TB-092 builds its hierarchy inside one instance.
- Reversibility: merging separate instances into a later shared one is easier than splitting a shared database. It
  depends on the project export (TB-085), which does not carry accounts, roles, secrets or the audit log.
- TB-090 inherits: a federated identity links to one `users` row by issuer and subject, never by e-mail; client
  secrets and signing keys live in the vault, not the environment; the callback arrives through the proxy with the
  server on loopback; the app gains outbound calls to the identity provider only; pre-sign-in routes get `access.ts`
  rules.

## Alternatives
- Many organisations in one instance: one deployment to run, cheaper for small teams. It needs workspace scope on
  every query, plus a data key, settings, audit, quotas and queue fairness per workspace; one missed filter leaks data.
- SAML first: older identity providers favour it, but OIDC is simpler to build safely, and SAML follows with no data
  change.

## Open questions for the PM
1. May several small customers share one VM to save cost? This ADR says no until a separate decision.
2. Who provisions and upgrades a new customer's instance, and when does that get a ticket?
3. A first OIDC sign-in with no Test Bench account: refuse (admins create accounts first) or create an internal
   account with no project? Default for TB-090: refuse.
4. Legal check still open: may a team share one AI login under commercial terms, and what must the admin attest?
5. What buyer request would justify a region choice or customer-managed keys before TB-098?
