# 0007: Hosted repositories are fetched by a token-only container into a git directory no run can write

Status: accepted
Ticket: TB-003

## Context
TB-003 lets a Lead or an admin connect a GitLab repository with a read-only token; Test Bench clones it into
`/data/repos/<folder>`, installs dependencies and browsers, and shows its state. TB-004 (next) updates the
checkout before every run. The token must never reach process arguments, logs, the container configuration
Docker stores, the checkout, or any container that runs project code. Runs may write into their own checkout
([ADR 0005](0005-hosted-runs-in-a-container-per-run.md)), so a `.git` folder inside the checkout is attacker
input for every later git step: a hook, `core.fsmonitor`, `credential.helper`, `include.path`, `http.proxy`
with `http.sslVerify=false`, or a symlink that makes a checkout write into git's own files. The `runner`
service has no network and a read-only data volume and today accepts one request type (`POST /run`); `app`
holds the vault. There is no setting for the instance's GitLab host (architecture section 8).

## Decision
- **Two folders per connected repository.** The checkout is `/data/repos/<folder>` (what runs mount, as
  today) and its git directory is `/data/git/<folder>`, outside it. No run, install or browser container
  ever mounts `/data/git/<folder>`, and no container that mounts the checkout mounts it read-write. A
  clone writes no `.git` into the checkout; every git call names `GIT_DIR` and `GIT_WORK_TREE`, so a `.git`
  that run code plants is never read.
- **A clone is two containers, both from the ADR 0005 template and run-entry stage.** (1) *Fetch*: mounts
  only `/data/git/<folder>` read-write and the job's scratch folder `test-bench/tmp/<jobId>`; resolves the
  branch (`git ls-remote`), fetches `--depth 1 --no-tags` without submodules, moves the branch ref and
  `HEAD`, stores the token-free address as `remote.origin.url`. It never sees a checkout and runs no
  project code. (2) *Checkout*: mounts `/data/git/<folder>` read-only and the checkout read-write, has no
  token, writes the files of `HEAD` with an index in its own tmpfs and removes untracked files that are not
  ignored. Install and browsers run afterwards in their own containers with the checkout only, as
  `prepare.ts` does today.
- **Token delivery.** A credential is a token (8 to 512 printable ASCII characters, no spaces) and its user name: `oauth2` by default (project, group or
  personal access tokens), or the user name GitLab shows with a deploy token (`gitlab+deploy-token-<n>`;
  letters, digits, `.`, `_`, `+`, `-`, never `:`). The vault seals the token and its user name together
  (`sealRepositoryToken`, bound to the repository and token version), so they are replaced only together and
  the user name appears in no response, audit entry, log line or launcher request body; there is no plain-text
  user name column. `app` decrypts the pair only for a fetch, writes the token and the
  user name as `TB_GIT_TOKEN` and `TB_GIT_USERNAME` into the job's 0600 `run.env` (the mechanism suite secrets
  use), and `run-exec.mjs` reads and deletes that file after the drop to uid 1000. The fixed script
  `packages/runners/src/repo-job.mjs` removes both from its own environment and passes the credential only to
  the git children that talk to GitLab, as
  `http.https://<host>/.extraHeader=Authorization: Basic base64(<user name>:<token>)` through
  `GIT_CONFIG_COUNT` variables, so it is sent to that host only. Every git call runs with `GIT_CONFIG_NOSYSTEM=1`,
  `GIT_CONFIG_GLOBAL=/dev/null`, `LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`, `GIT_LFS_SKIP_SMUDGE=1`, and
  `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `protocol.allow=never`, `protocol.https.allow=always`,
  `http.followRedirects=false`, `submodule.recurse=false`, `credential.helper=` (empty). Output is redacted
  for the token and for `<user name>:<token>`, each in plain, URL-encoded and base64 form, before it is stored. The
  bare user name is not redacted: git never prints it, and redacting a short name would show where it was replaced.
- **Second request type.** The launcher accepts `POST /job` beside `POST /run`, on the same one-container
  slot, with a closed set of operations (`clone`, `adopt`, `install`, `browsers`; TB-004 adds `update` with
  the body of `clone`). Each operation has an exact key set and builds its command itself from fixed paths;
  no argument list comes from `app`. Two read-only, container-free calls report what is on the disk:
  `GET /repositories` (real folders directly under `/data/repos`) and `GET /repositories/<name>` (present,
  origin, and whether the origin comes from `/data/git/<name>`), read through `readContained` and parsed
  fail-closed.
- **Allowed hosts.** A new VM setting `TB_GIT_HOSTS` (comma-separated host names, normally the company GitLab
  host) reaches the server as `--git-hosts`; an entry with `:443` is accepted and its port dropped. Empty refuses every connect with `host-not-allowed`. The host is
  checked on connect, address change, token change and "Try again", so a host removed from the list gets no
  token. A new address always needs a new token.
- **Fresh clone only into an absent folder.** The job decides at run time: a clone (an address change included)
  is fresh only when the launcher's presence answer says `/data/repos/<folder>` is absent. A fresh clone cleans
  both folders before the fetch and again after a failure. A launcher that does not answer is never fresh. The
  launcher refuses a fresh clone into a folder that has `.git` (`folder-in-use`). Any other clone reuses both
  folders. A present folder that is not Test Bench's own, for a row that was never adopted, ends the job `failed`
  with `folder-in-use`: a hand clone is never checked out over.
- **Git errors.** With `LC_ALL=C`, git's `Authentication failed`, `could not read Username` (a 401 with the
  credential in a header and prompts off) and HTTP 401 or 403 map to `authentication-failed` (exit 10; also a
  deploy token sent with the wrong user name), `repository '…' not found` (GitLab answers 404 to a token that cannot see the
  project) to `repository-not-found`, an empty `ls-remote` for the branch to `branch-not-found`, resolve,
  connect, TLS and timeout errors to `network-failed`. `repo-job.mjs` reports them as exit codes, which no
  project code can produce in the fetch container.

## Consequences
- Criteria 22 and 25 to 28 of TB-003 and 17 to 19 of TB-004 hold by mounts, not by trusting git's own
  symlink checks: the git directory is written only by a container that has no checkout and runs no project
  code.
- Runs see no git metadata in a connected checkout (a suite that calls `git` fails there); a read-only mount
  of `/data/git/<folder>` into runs is the follow-up if a suite needs it. Hand-cloned folders keep their own
  `.git` and behave as before.
- The token is in the environment of the fetch container's git processes for the length of the fetch. Only
  git runs there; this is the accepted exposure.
- Data: migration 9 adds two tables. `repository_git` holds the token and its user name sealed together
  (AAD `repository-token|<id>|<version>`), never the `secrets` table, so no suite can name it. `repository_folders` (location, owning project; no foreign key, so it survives the
  deletion of its repository or project) keeps each folder's owner, backfilled from existing `/data/repos` rows
  with the first creator as owner. Rollback: deploy the previous image after restoring
  the migration backup; connected repositories become plain hand-cloned ones and their tokens are lost
  (re-enter them). `/data/git/*` can stay on disk.
- Local mode: unchanged; the new routes answer 404 and nothing is cloned or stored. Hosted mode: one more VM
  setting, one more folder tree on the data disk, up to four short containers per connect.
- Company TLS roots are not supported yet; a CA setting is the follow-up when a GitLab needs one.

## Alternatives
- Clone into `/data/repos/<folder>/.git` and sanitise it before each token step (rewrite `config`, delete
  `hooks`, set `core.hooksPath`): the reasonable default, but every config key that can run a command or
  redirect traffic must be known and stripped, and a symlink planted by a run can still steer a write; one
  missed key leaks the token.
- A credential helper reading the token from a file in the scratch folder: same exposure inside the fetch
  container as the environment, plus a helper script to keep and a file that lives as long as the job.
- One container for fetch and checkout: simpler, but the token would share a container with a checkout that
  run code shaped.
- Server-side clone in `app`: `app` has the network and the vault, but ADR 0005 keeps all git and project
  work out of `app`.
