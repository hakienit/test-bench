import type { ScheduleSignals } from "./api-schedules";

// Mirrors the server's response shapes (apps/server/src/api.ts); kept here so the browser bundle has no server code.
export interface Project {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  /** Local mode only: this is the demo project made by "Try the sample project" (TB-057). */
  sample?: boolean;
}

export interface Environment {
  id: string;
  projectId: string;
  name: string;
  /** The four fields below are absent for hosted external accounts, who get id and name only. */
  baseUrl?: string;
  allowedOrigins?: string[];
  /** Runs on it need the environment's ID as confirmation and AI jobs never reach it (TB-052). */
  production?: boolean;
  /** Read once before each Playwright run to record the app version; null when not set. */
  versionUrl?: string | null;
  /** The desktop app's manual browser may open it; never true together with `production` (TB-053). */
  manualBrowser?: boolean;
}

export interface Repository {
  id: string;
  projectId: string;
  name: string;
  location: string;
  defaultBranch: string;
  protectedBranches: string[];
  /** Hosted instances only. */
  presence?: Presence;
  git?: Git | null;
  /** Local instances only: a repository Test Bench cloned from GitLab (TB-042). */
  clone?: CloneView;
  /** Local instances, repositories with an absolute folder: the dependency setup (TB-095). */
  setup?: SetupView;
}

/** Local instances: installing the repository's dependencies after a clone or a lockfile change (TB-095). */
export interface SetupView {
  state: "none" | "setting-up" | "installed" | "failed" | "manual" | "cancelled";
  reason: string | null;
  /** "pnpm" or "npm" for a missing package manager; the lockfile's name for an unsupported one. */
  detail: string | null;
  /** Installed only: whether the dependencies' install scripts ran. */
  scripts: boolean | null;
  warning: "browsers-failed" | "browsers-skipped" | null;
  /** While setting up. */
  progress: { step: "dependencies" | "browsers"; tool: "pnpm" | "npm" | null; line: string | null } | null;
  /** Failed or warned only: the last 50 lines, redacted. */
  output: string[];
  /** The switch is on and Test Bench cloned this repository: it sets itself up. */
  automatic: boolean;
  updatedAt: string | null;
}

/** Local instances: the state of a clone made with the user's own git and SSH key. */
export interface CloneView {
  url: string;
  host: string;
  branch: string | null;
  state: "cloning" | "cloned" | "failed" | "cancelled" | "updating" | "up-to-date" | "update-skipped" | "update-failed";
  reason: string | null;
  /** While cloning: "Connecting", "Receiving objects 42%". */
  progress: string | null;
  checkedOutBranch: string | null;
  commit: string | null;
  updatedAt: string | null;
}

export interface GitSetup {
  git: { found: boolean; version: string | null };
  ssh: { found: boolean; version: string | null };
  host: string | null;
  /** True when the desktop app can open its native folder dialog. */
  folderPicker: boolean;
}

/** The 201 answer of `POST /environments/:id/starter-tests` (TB-074). */
export interface StarterTests {
  folder: string;
  files: string[];
  repository: { id: string; name: string; location: string };
  suites: Array<{ id: string; name: string; kind: "playwright" | "lighthouse" }>;
  installCommand: string;
  production: boolean;
}

/** Hosted: whether the folder is a real directory on the VM, as the runner service sees it. */
export type Presence = "on-vm" | "missing" | "unknown" | "not-runnable";
export type GitState = "waiting" | "cloning" | "updating" | "up-to-date" | "adopted" | "failed";
export type Dependencies = "none" | "waiting" | "installing" | "installed" | "failed" | "manual";

/** GitLab connection of a hosted repository. The server never sends the token or the token user name. */
export interface Git {
  state: GitState;
  reason: string | null;
  /** The code is on the VM: a clone finished or an existing folder was adopted, and nothing is copying now. */
  ready: boolean;
  updatedAt: string | null;
  dependencies: Dependencies;
  dependenciesReason: string | null;
  // Only for members whose role is not Viewer.
  url?: string;
  branch?: string | null;
  checkedOutBranch?: string | null;
  commit?: string | null;
  adopted?: boolean;
  output?: string[];
}

/** What an external account sees of a hosted repository: codes only. */
export interface RepositoryState {
  presence: Presence;
  state: GitState | null;
  reason: string | null;
  dependencies: Dependencies | null;
  dependenciesReason: string | null;
}

export interface SecretInfo {
  id: string;
  projectId: string;
  environmentId: string | null;
  name: string;
  kind: "env" | "file";
  version: number;
  updatedAt: string;
}

/** An environment's sign-in recipe (TB-054a): selectors and the names of two `env` secrets, never a secret value. Local only. */
export interface TestAccount {
  environmentId: string;
  signInPath: string;
  usernameField: string;
  passwordField: string;
  submitButton: string;
  signedInMarker: string;
  usernameSecret: string;
  passwordSecret: string;
  /** Null after a later change of base URL, allowed origins or production mark. */
  confirmedAt: string | null;
  updatedAt: string;
}

/** The answer of the sign-in check (TB-054a): a failure carries a code, and `field` only with `field-not-found`. Never a URL, page text or secret. */
export interface SignInCheck {
  signedIn: boolean;
  code?: string;
  field?: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  action: string;
  target: string;
  detail: Record<string, string | number | null>;
  projectId?: string | null;
  /** Who acted; null on rows written before the actor was recorded (TB-072). */
  actor?: { kind: "account" | "local" | "anonymous" | "token" | "cli" | "system"; id: string | null; name: string } | null;
}

/** All optional; `from` and `to` are instants, `to` exclusive; `format` makes the server answer a download. */
export interface AuditFilters {
  projectId?: string;
  action?: string;
  actor?: string;
  from?: string;
  to?: string;
  before?: number;
  limit?: number;
  format?: "csv" | "jsonl";
}

export interface Health {
  ok: boolean;
  version: string;
  dataDir: string;
  vault: "keyring" | "passphrase" | "memory";
}

export class ApiError extends Error {
  readonly status: number;
  readonly field?: string;
  /** Extra word from the server (a header, a limit, a field name); only some routes send it. */
  readonly detail?: string;
  constructor(status: number, code: string, field?: string, detail?: string) {
    super(code);
    this.status = status;
    this.field = field;
    this.detail = detail;
  }
}

export const AUTH_EVENT = "test-bench:auth";

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch("/api/v1" + path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => ({}));
  // Hosted: an ended session or a temporary password sends the app to its sign-in screens (me-context.tsx re-reads /me).
  if ((data.error === "login-required" || data.error === "password-change-required") && path !== "/me") dispatchEvent(new Event(AUTH_EVENT));
  if (!response.ok) throw new ApiError(response.status, data.error ?? "request-failed", data.field, typeof data.detail === "string" ? data.detail : undefined);
  return data as T;
}

export type Input = Record<string, unknown>;

export const api = {
  health: () => request<Health>("GET", "/health"),
  projects: () => request<Project[]>("GET", "/projects"),
  project: (id: string) => request<Project>("GET", `/projects/${id}`),
  createProject: (input: Input) => request<Project>("POST", "/projects", input),
  updateProject: (id: string, input: Input) => request<Project>("PATCH", `/projects/${id}`, input),
  deleteProject: (id: string) => request<void>("DELETE", `/projects/${id}`),
  exportProject: (id: string) => request<unknown>("GET", `/projects/${id}/export`),
  environments: (id: string) => request<Environment[]>("GET", `/projects/${id}/environments`),
  createEnvironment: (id: string, input: Input) => request<Environment>("POST", `/projects/${id}/environments`, input),
  updateEnvironment: (id: string, input: Input) => request<Environment>("PATCH", `/environments/${id}`, input),
  deleteEnvironment: (id: string) => request<void>("DELETE", `/environments/${id}`),
  repositories: (id: string) => request<Repository[]>("GET", `/projects/${id}/repositories`),
  createRepository: (id: string, input: Input) => request<Repository>("POST", `/projects/${id}/repositories`, input),
  deleteRepository: (id: string) => request<void>("DELETE", `/repositories/${id}`),
  // Hosted instances only; a local server answers 404.
  connectRepository: (projectId: string, input: Input) => request<Repository>("POST", `/projects/${projectId}/repositories/connect`, input),
  setRepositoryGit: (id: string, input: Input) => request<Repository>("PUT", `/repositories/${id}/git`, input),
  disconnectRepository: (id: string) => request<void>("DELETE", `/repositories/${id}/git`),
  repositoryJob: (id: string, kind: "clone" | "install" | "update") => request<Repository>("POST", `/repositories/${id}/git/jobs`, { kind }),
  // Local instances only; a hosted server answers 404.
  gitSetup: (url?: string) => request<GitSetup>("GET", "/git-setup" + (url ? "?url=" + encodeURIComponent(url) : "")),
  pickFolder: () => request<{ path: string | null }>("POST", "/folder-picker"),
  cloneRepository: (projectId: string, input: { name: string; url: string; parent: string; branch?: string }) =>
    request<Repository>("POST", `/projects/${projectId}/repositories/clone`, input),
  cancelClone: (id: string) => request<Repository>("POST", `/repositories/${id}/clone/cancel`),
  /** Local only (TB-095); `scripts: true` only from the confirm dialog. */
  setupRepository: (id: string, scripts = false) => request<Repository>("POST", `/repositories/${id}/setup`, scripts ? { scripts: true } : {}),
  cancelSetup: (id: string) => request<Repository>("POST", `/repositories/${id}/setup/cancel`),
  autoSetup: () => request<{ autoSetup: boolean }>("GET", "/settings/repository-setup"),
  setAutoSetup: (autoSetup: boolean) => request<{ autoSetup: boolean }>("PUT", "/settings/repository-setup", { autoSetup }),
  /** Local only (TB-074): writes four files into a new or empty folder and records a repository and two suites. */
  createStarterTests: (environmentId: string, folder: string) => request<StarterTests>("POST", `/environments/${environmentId}/starter-tests`, { folder }),
  repositoryStates: (projectId: string) => request<RepositoryState[]>("GET", `/projects/${projectId}/repository-states`),
  secrets: (id: string) => request<SecretInfo[]>("GET", `/projects/${id}/secrets`),
  setSecret: (id: string, input: Input) => request<SecretInfo>("PUT", `/projects/${id}/secrets`, input),
  deleteSecret: (id: string) => request<void>("DELETE", `/secrets/${id}`),
  // Test account of an environment (TB-054a): local instances only; a hosted server answers 404.
  testAccount: (environmentId: string) => request<{ testAccount: TestAccount | null }>("GET", `/environments/${environmentId}/test-account`).then((body) => body.testAccount),
  saveTestAccount: (environmentId: string, input: Input) => request<TestAccount>("PUT", `/environments/${environmentId}/test-account`, input),
  removeTestAccount: (environmentId: string) => request<void>("DELETE", `/environments/${environmentId}/test-account`),
  checkSignIn: (environmentId: string) => request<SignInCheck>("POST", `/environments/${environmentId}/test-account/check`),
  // The most one AI job of a project may spend, in dollars (TB-054a).
  aiBudget: (projectId: string) => request<{ ceiling: number }>("GET", `/projects/${projectId}/ai-budget`),
  saveAiBudget: (projectId: string, ceiling: number) => request<{ ceiling: number }>("PUT", `/projects/${projectId}/ai-budget`, { ceiling }),
  audit: (filters: AuditFilters = {}) => request<AuditEntry[]>("GET", "/audit" + params({ limit: 200, ...filters })),
  /** The same filters as a CSV or JSON Lines download (at most 10,000 rows, newest first). */
  auditUrl: (format: "csv" | "jsonl", filters: AuditFilters = {}) => "/api/v1/audit" + params({ ...filters, limit: undefined, before: undefined, format }),
  /** Local only (a hosted server answers 404): 201 when created, 200 with the same id when it already exists. */
  sampleProject: () => request<{ id: string }>("POST", "/sample-project"),
  /** The newest finished run's numbered steps for a case; `result` is null when no run has recorded any. */
  caseAutomated: (caseId: string) => request<{ result: AutomatedResult | null }>("GET", `/cases/${caseId}/automated`),
};

export const MESSAGES: Record<string, string> = {
  required: "Required.",
  taken: "This name is already used.",
  "too-long": "Too long.",
  invalid: "Not valid.",
  "date-in-future": "Dated more than a day ahead. Check the teammate's clock, then sync again.",
  "invalid-url": "Enter a full http or https URL.",
  "credentials-in-url": "Remove the user name and password from the URL and store them as secrets.",
  "origin-only": "Enter origins only, like https://api.example.com.",
  "invalid-location": "Use an absolute path, an https URL or git@host:group/repo.git.",
  "invalid-branch": "Not a valid branch name.",
  "invalid-secret-name": "Use UPPER_SNAKE_CASE, starting with a letter.",
  "session-required": "Test Bench needs its sign-in link. Open the link printed when you started it, or open the desktop app. This address alone does not sign you in.",
  "not-found": "It no longer exists.",
  "case-in-cycle": "This case is in a cycle, so it cannot be deleted. Mark it deprecated instead.",
  "queue-full": "The queue is full. Wait for a run to finish.",
  "rerun-not-supported": "Only Playwright suites can rerun single cases.",
  "nothing-to-rerun": "No failed case has an ID that can be rerun.",
  "not-active": "The run is not running.",
  "project-busy": "Runs or agent jobs are still queued or running. Cancel them first.",
  "invalid-target-id": "Target IDs use lowercase letters, digits and dashes, and must be unique.",
  "reserved-argument": "Test Bench sets --reporter and --output itself.",
  "invalid-argument": "Arguments cannot contain line breaks.",
  "invalid-variable": "Use UPPER_SNAKE_CASE names; PATH, NODE_OPTIONS and TEST_BENCH_* are reserved.",
  "secret-as-variable": "This name is a secret; do not repeat it as a plain variable.",
  "unknown-key": "Origin keys must be listed as secrets or variables.",
  "relative-path-required": "Use a path inside the repository, like apps/web.",
  "invalid-address": "Enter the repository's https address, like https://gitlab.example.com/group/project.git, without a user name or token.",
  "host-not-allowed": "This instance may not send a token to that host. Ask whoever operates the VM to add it to TB_GIT_HOSTS.",
  "invalid-token": "Paste the token as it is: up to 512 characters, no spaces.",
  "invalid-name": "Use letters, digits, ., _ or -, starting with a letter or digit.",
  // The server's `invalid-username` also means a bad account name (api-accounts.ts); the GitLab forms remap it to this key.
  "invalid-token-username": "Enter the user name GitLab showed with the deploy token, like gitlab+deploy-token-12, or leave it empty for an access token.",
  "folder-in-use": "This folder is used by another repository or holds other code. Choose another folder.",
  "token-required": "A new address or token user name needs a new token.",
  "repository-busy": "A job for this repository is already running or waiting.",
  "repository-not-ready": "The repository is still cloning, or its clone failed or was cancelled. Check it on the Repositories tab.",
  "runner-unavailable": "The runner service is not available. Ask an admin to check it.",
  // Local clone from GitLab over SSH (TB-042).
  "git-not-found": "Git is not installed or not on your PATH. Install Git, then try again.",
  "ssh-not-found": "SSH is not installed or not on your PATH. Install an SSH client, then try again.",
  "use-ssh": "Use the SSH address from GitLab's Clone button.",
  "invalid-ssh-address": "Enter the SSH address from GitLab's Clone button, like git@gitlab.example.com:group/project.git.",
  "invalid-repository-name": "The address must end in the project's name, like group/project.git.",
  "not-absolute": "Enter a full path to a folder.",
  "parent-not-found": "This folder does not exist.",
  "parent-not-folder": "This is a file, not a folder.",
  "parent-not-writable": "Test Bench cannot create a folder here.",
  "inside-data-dir": "Choose a folder outside Test Bench's data directory.",
  "folder-not-empty": "This folder already exists and is not empty. Choose another parent folder.",
  "unknown-field": "The request had a field Test Bench does not accept.",
  "picker-busy": "A folder dialog is already open.",
  "not-cloning": "This clone has already ended.",
  // Local repository setup (TB-095).
  "not-setting-up": "This setup has already ended.",
  "not-local": "This repository is not a folder on this computer, so it cannot be set up here.",
  // Evidence (TB-059).
  "kind-invalid": "This kind of evidence cannot be uploaded.",
  "empty-file": "The file is empty.",
  "unsupported-type": "Only PNG, JPEG, WebP, GIF, PDF, TXT or LOG files can be attached.",
  "body-too-large": "The file is larger than 10 MB. Attach a smaller one.",
  // Client-made: more than five files chosen, dropped or pasted at once.
  "too-many-picked": "Attach up to 5 files at a time.",
  "too-many-files": "This item already holds 20 files.",
  "item-quota-exceeded": "This item's evidence is full (50 MB).",
  "cycle-quota-exceeded": "This cycle's evidence is full (100 MB).",
  "trace-viewer-unavailable": "The trace viewer of this project's Playwright was not found; the trace is downloaded instead.",
  "too-many-attachments": "A defect holds at most 20 files of evidence. Untick some, then try again.",
  // Accepting a visual baseline (TB-059c).
  "result-not-failed": "This test did not fail, so its image is not a new baseline.",
  "baseline-path-invalid": "The baseline path of this image is not recorded or is not a Playwright snapshot path, so it cannot be accepted.",
  "image-changed": "This image changed since the run was registered. Run the test again and review the new image.",
  "baseline-changed": "A newer image for this baseline was already accepted. Review that one instead.",
  // Client-made: the gallery's 400 `invalid` on field `range`.
  "invalid-range": "Use dates like 2026-11-30, with the end on or after the start.",
  // The "Already on the VM" form: invalid-location reads differently where only /data/repos/<name> runs suites.
  "invalid-location-hosted": "On this instance use /data/repos/<name>.",
  // Environments and runs (TB-052). `origin-not-allowed` here is the version URL's; a run that ends with it reads RUN_ERRORS.
  "origin-not-allowed": "The version URL must use one of the allowed origins.",
  "production-confirmation-required": "This environment is marked production. Type its name to confirm the run.",
  "production-blocked-for-ai": "AI jobs never run on a production environment.",
  // Test account and AI budget ceiling (TB-054a). `secret-missing` here is the dialog's; a run that ends with it reads RUN_ERRORS.
  "confirmation-required": "Tick the box to confirm that this environment holds no real personal data.",
  "secret-missing": "This environment has no variable secret of that name. Add it on the Secrets tab, then choose it again.",
  "test-account-missing": "This environment has no test account yet. Save one first.",
  "check-running": "A sign-in check is already running. Wait for it to end, then try again.",
  "browser-missing": "Install Google Chrome or Microsoft Edge on this computer, then check again.",
  // Client-made: the check's 409 `confirmation-required` and 400 `secret-missing` (the save form's sentences above do not fit).
  "check-confirmation-required": "Confirm again: tick the box that this environment holds no real personal data, save the test account, then check sign-in.",
  "check-secret-missing": "A secret of the test account no longer exists. Add it on the Secrets tab or choose another one, save the test account, then check again.",
  // Client-made: the server's `invalid` on `signInPath`, on `passwordSecret` and on `ceiling`.
  "sign-in-path-invalid": "Use a path on this environment's site, like /login: one leading /, no backslash, no other address.",
  "sign-in-secrets-same": "Choose two different secrets, one for the user name and one for the password.",
  "ai-budget-range": "Enter an amount in US dollars from 0.5 to 50, like 2.5.",
  "production-not-allowed": "A production environment cannot allow the manual browser. Turn one of the two switches off.",
  "environment-missing": "The environment was deleted before the run started.",
  "no-matching-tests": "No test matched the requested case keys.",
  "config-invalid": "The test configuration could not be loaded. Run the test tool in a terminal to see why.",
  // Starter tests (TB-074); the other codes of that action read in STARTER_MESSAGES.
  "sample-project": "The sample project holds demo data. Create your own project to add starter tests.",
  // Plans (TB-075).
  "plan-changed": "Someone else saved this plan. The latest version is loaded; check it, then make your change again.",
  "unknown-case": "A case key does not exist in this project. Check the keys, then save again.",
  // Notifications (TB-046).
  "unknown-kind": "This notification kind does not exist.",
  // Client-made: the server's `too-many` on field `scope` or `plans` (the plain `too-many` is the cycle's, api-testing.ts).
  "too-many-scope": "A plan holds at most 200 case keys and 50 folders.",
  "too-many-plans": "A project holds at most 200 plans.",
  // Baseline, revision and cycles of a frozen plan (TB-075b).
  "already-frozen": "Someone froze this baseline first.",
  "baseline-frozen": "This plan's baseline is frozen, so its cases, environment and exit criteria cannot change. Create a revision to change them.",
  "not-frozen": "Only a frozen plan can be revised. Freeze its baseline first.",
  // Client-made: the server's `no-cases` and `too-many` on field `scope` when a baseline is frozen (the plain codes are the cycle's).
  "freeze-no-cases": "The saved scope holds no ready case. Add case keys or a folder with ready cases, save the plan, then freeze it.",
  "freeze-too-many": "The saved scope holds more than 2,000 ready cases, the most one baseline can hold. Narrow the scope, save the plan, then freeze it.",
  "not-in-baseline": "This plan's baseline is frozen and does not hold one of these cases. Choose cases from the baseline, or create a revision of the plan.",
  "case-in-baseline": "This case is in a release baseline, so it cannot be deleted. Mark it deprecated instead.",
  // Release decision (TB-075c).
  "baseline-missing": "Freeze the baseline before you record a decision.",
  // Client-made: the decision's `already-decided` and `environment-missing`, whose plain codes are the proposal queue's and the run's (plan.tsx).
  "decision-already-decided": "A decision is already recorded for this plan. The plan is loaded; close this to read it.",
  "decision-no-environment": "This plan has no environment, so there is no gate to judge. Create a revision, choose an environment, freeze it, then record the decision.",
  "evaluation-changed": "The gate changed since you opened this. Review it again.",
  "plan-decided": "This plan has a recorded decision, so it takes no new cycle and cannot be deleted. Create a revision for further work.",
  // Live view and headed runs (TB-052).
  "headed-not-available": "Showing the browser works only in the desktop or local app.",
  // Security findings (TB-081a). `body-too-large` reads differently there (20 MB; findings.tsx).
  "report-invalid": "This is not a SARIF 2.1.0 report. Export it from your scanner as SARIF and try again.",
  "unsupported-version": "Only SARIF version 2.1.0 is supported. Export the report in that version.",
  "too-many-findings": "A file may hold at most 20 runs and 5,000 results. Split it and upload the parts.",
  "register-full": "This project holds the most findings it can (20,000), so nothing from this file was imported.",
  changed: "This finding changed since you opened it. The latest version is loaded; check it, then try again.",
  // Client-made: the server's `invalid` on one field of a finding form (api-findings.ts).
  "finding-status": "Choose a status other than the current one.",
  "finding-reason": "Enter a reason of 10 to 500 characters.",
  "finding-days": "Enter a whole number of days from 1 to 365.",
  "finding-owner": "Use 1 to 80 printable characters, or leave it empty.",
  "finding-due": "Use a real date, or leave it empty.",
  "finding-requirement-keys": "Enter at most 10 keys of 1 to 60 characters, separated by commas, or leave it empty.",
  "finding-risk-keys": "Enter at most 10 keys of 1 to 60 printable characters, separated by commas, or leave it empty.",
  "finding-unknown-requirement": "A key is not a requirement of this project.",
};

/** Hosted overrides of MESSAGES, read only when `errorMessage(error, true)` is called, as `HOSTED_RUN_ERRORS` overrides `RUN_ERRORS`. */
export const HOSTED_MESSAGES: Record<string, string> = {
  "repository-not-ready": "The repository's code is not on the VM yet. Check its state on the project's Repositories tab.",
};

/** Read first by `starterError`: the clone form's folder codes name a parent folder, the starter tests' folder is the one written. */
export const STARTER_MESSAGES: Record<string, string> = {
  required: "Enter the folder to put the files in.",
  invalid: "This path holds a character Test Bench cannot use, or it is too long. Enter another folder.",
  "not-absolute": "Enter the full path to the folder, starting from the drive or the root.",
  "parent-not-found": "The folder above this one does not exist. Create it first, or enter another folder.",
  "parent-not-folder": "A file sits where the folder above this one should be. Enter another folder.",
  "parent-not-writable": "Test Bench cannot create a folder here. Enter another folder.",
  "folder-in-use": "Another repository uses this folder, or a request for it is still running. Enter another folder.",
  "folder-not-empty": "This folder is not empty, or other accounts can write to it. Choose a new or empty folder only you can write to.",
  "inside-repository": "This folder is inside a repository, or holds one. Choose a folder outside any code.",
  "name-taken": "This project already has starter tests for this environment. Rename or delete them first.",
  "write-failed": "Test Bench could not write the files and changed nothing. Check the folder's permissions, then try again.",
  "invalid-url": "The environment's base URL is not a full http or https address. Edit the environment, then try again.",
  "credentials-in-url": "The environment's base URL holds a user name or password. Edit the environment to remove them, then try again.",
  "not-found": "This environment no longer exists.",
};

/** The message of a refused starter-tests request. */
export function starterError(error: unknown): string {
  return (error instanceof ApiError && STARTER_MESSAGES[error.message]) || errorMessage(error);
}

const SIGN_IN_FIELDS: Record<string, string> = { usernameField: "username field", passwordField: "password field", submitButton: "sign-in button" };
const SIGN_IN_FAILURES: Record<string, string> = {
  "environment-unreachable": "The sign-in page could not be opened. Check that the environment is running and that its base URL and the sign-in path are right, then check again.",
  "origin-blocked": "The browser was sent to an address outside the base URL and the allowed origins, and was stopped. Fix the sign-in path or add the origin to the environment, then check again.",
  "marker-not-found": "The browser did not show the signed-in marker after signing in. Check the two secrets and the marker selector, then check again.",
  "state-not-accepted": "The first browser signed in, but a second browser started from the saved session was not signed in. AI jobs cannot use this sign-in; the site may not keep it in cookies or browser storage.",
  timeout: "The check took longer than 90 seconds and was stopped. Check that the environment answers quickly, then check again.",
  "browser-failed": "The browser stopped before the check ended. Close other copies of Chrome or Edge if you can, then check again.",
};

/** One plain sentence for a failed sign-in check; never the raw code. */
export function signInFailureMessage(code: string | undefined, field?: string): string {
  if (code === "field-not-found") return `The ${SIGN_IN_FIELDS[field ?? ""] ?? "field"} was not found on the sign-in page. Check its selector, then check again.`;
  return (code && SIGN_IN_FAILURES[code]) || "The sign-in check failed. Check again.";
}

export function errorMessage(error: unknown, hosted = false): string {
  if (error instanceof ApiError) return (hosted ? HOSTED_MESSAGES[error.message] : undefined) ?? MESSAGES[error.message] ?? "The request failed (" + error.message + ").";
  return "The server cannot be reached.";
}

export type SuiteKind = "vitest" | "playwright" | "lighthouse";
export type RunStatus = "queued" | "running" | "passed" | "failed" | "error" | "cancelled";

export interface Suite {
  id: string;
  projectId: string;
  name: string;
  kind: SuiteKind;
  repositoryId: string | null;
  workingDir: string;
  environmentId: string | null;
  targets: Array<{ id: string; label: string; args: string[] }>;
  env: Record<string, string>;
  secretNames: string[];
  originKeys: string[];
  scriptPin: { script: string; expected: string } | null;
  timeoutMinutes: number;
}

/** Hosted runs on a connected repository only (TB-004); every other run has no `code`. */
export interface RunCode {
  phase: "waiting" | "updating" | "installing" | "ready";
  /** Members only: the 12-character commit the suite ran on. */
  commit?: string | null;
  /** The failed update's reason code: the run used older code. */
  updateReason: string | null;
  /** Dependencies were `failed` when the suite started. */
  dependenciesReason: string | null;
  /** Local runs on a cloned repository (TB-043): what the update warning names. */
  local?: { host: string; branch: string | null; defaultBranch: string };
}

export interface Run {
  id: string;
  projectId: string;
  suiteId: string | null;
  /** The suite's kind; null when the suite is gone. Only a Lighthouse run gets the Performance panel. */
  suiteKind?: SuiteKind | null;
  label: string;
  target: string;
  environmentId: string | null;
  status: RunStatus;
  errorCode: string | null;
  rerunOf: string | null;
  caseFilter: string[] | null;
  source: "native" | "legacy";
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  durationMs: number;
  options?: { workers?: number; retries?: number; headed?: boolean };
  /** Null for a run made before TB-052. */
  record?: RunRecord | null;
  /** The running Playwright run's picture and steps; null otherwise, and left out for external accounts. */
  live?: LiveView | null;
  progress?: { completed: number; total: number | null; currentCaseId: string | null; passed: number; failed: number; flaky: number } | null;
  queuePosition?: number;
  /** Local runs only (TB-095): the setup of the suite's repository; null without one. */
  repositorySetup?: SetupView | null;
  code?: RunCode;
  /** TB-083c: how many CI uploads made this run; null when it has no run key (older servers leave it out). */
  uploads?: number | null;
}

export interface LiveStep {
  id: number;
  caseId: string;
  attempt: number;
  kind: "pw:api" | "expect" | "step";
  title: string;
  state: "running" | "passed" | "failed";
  durationMs: number | null;
}

/** Waiting: no picture yet; unavailable: Playwright older than 1.59; headed: the browser window is the view. */
export interface LiveView {
  picture: "waiting" | "live" | "unavailable" | "headed";
  frameAt: string | null;
  frameCaseId: string | null;
  steps: LiveStep[];
}

/** The latest picture; `at` changes with each new one, so the browser fetches it again. */
export const liveFrameUrl = (runId: string, at: string) => `/api/v1/runs/${runId}/frame?at=${encodeURIComponent(at)}`;

/** What a run ran on (TB-052). `null` means not recorded; a key that is absent is hidden from this account. */
export interface RunRecord {
  environment?: { id: string; name: string; baseUrl: string; production: boolean } | { name: string } | null;
  appVersion?: { version: string | null; commit: string | null } | "unknown" | "not-exposed" | null;
  testCommit?: { sha: string; dirty: boolean | null } | "unknown" | null;
  notFound?: string[];
}

export interface ResultStep {
  number: number;
  title: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  error?: string;
}

export interface AutomatedResult {
  runId: string;
  runLabel: string;
  finishedAt: string | null;
  environment: string | null;
  status: "passed" | "failed" | "skipped";
  caseVersion: number | null;
  steps: ResultStep[];
}

export interface Result {
  seq: number;
  caseId: string;
  title: string;
  file: string | null;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  retries: number;
  flaky: boolean;
  errorCode: string | null;
  message: string | null;
  caseKey?: string | null;
  caseVersion?: number | null;
  /** Null: not recorded; empty: a Playwright test without numbered steps. */
  steps?: ResultStep[] | null;
}

export interface Page<T> {
  total: number;
  items: T[];
}

export interface RunEvent {
  seq: number;
  at: string;
  code: string;
  caseId?: string;
  title?: string;
  status?: string;
  durationMs?: number;
  attempt?: number;
  retrying?: boolean;
}

export interface FlakyCase {
  caseId: string;
  title: string;
  passed: number;
  failed: number;
  retried: number;
}

export interface OverviewEntry {
  project: Project;
  suites: Array<{ suite: { id: string; name: string; kind: SuiteKind }; latestRun: Run | null }>;
}

export const params = (values: Record<string, string | number | undefined>) =>
  "?" +
  new URLSearchParams(
    Object.entries(values)
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => [key, String(value)]),
  ).toString();

export const runsApi = {
  overview: () => request<OverviewEntry[]>("GET", "/overview"),
  suites: (projectId: string) => request<Suite[]>("GET", `/projects/${projectId}/suites`),
  createSuite: (projectId: string, input: Input) => request<Suite>("POST", `/projects/${projectId}/suites`, input),
  updateSuite: (id: string, input: Input) => request<Suite>("PATCH", `/suites/${id}`, input),
  deleteSuite: (id: string) => request<void>("DELETE", `/suites/${id}`),
  flaky: (suiteId: string) => request<FlakyCase[]>("GET", `/suites/${suiteId}/flaky`),
  start: (suiteId: string, input: Input) => request<Run>("POST", `/suites/${suiteId}/runs`, input),
  /** `environmentId` is an environment ID (a deleted one still matches its runs) or `none` for runs that never had one. */
  runs: (filters: { projectId?: string; suiteId?: string; environmentId?: string; status?: string; from?: string; to?: string; limit?: number; offset?: number }) =>
    request<Page<Run>>("GET", "/runs" + params(filters)),
  run: (id: string) => request<Run>("GET", `/runs/${id}`),
  results: (id: string, filters: { status?: string; search?: string; limit?: number; offset?: number }) =>
    request<Page<Result>>("GET", `/runs/${id}/results` + params(filters)),
  events: (id: string, since = -1) => request<RunEvent[]>("GET", `/runs/${id}/events?since=${since}`),
  cancel: (id: string) => request<void>("POST", `/runs/${id}/cancel`, {}),
  /** `confirmProduction` is the ID of the environment the previous run used, sent after the name was typed. */
  rerunFailed: (id: string, confirmProduction?: string) =>
    request<Run>("POST", `/runs/${id}/rerun-failed`, confirmProduction ? { confirmProduction } : {}),
  artifacts: (id: string, page: { limit?: number; offset?: number } = {}) =>
    request<RunArtifacts>("GET", `/runs/${id}/artifacts` + params(page)),
  /** 204; 409 `trace-viewer-unavailable` means the caller falls back to the download. */
  openTrace: (artifactId: string) => request<void>("POST", `/artifacts/${artifactId}/open`),
};

export type ArtifactKind = "screenshot" | "video" | "trace" | "visual-diff" | "console-log" | "network-log" | "log" | "error" | "file";

/** One stored file of evidence (TB-059); the server never sends its path. */
export interface Artifact {
  id: string;
  projectId: string;
  source: "run" | "auto" | "manual";
  kind: ArtifactKind;
  runId: string | null;
  resultSeq: number | null;
  cycleId: string | null;
  caseId: string | null;
  caseKey: string | null;
  caseVersion: number | null;
  step: number | null;
  testTitle: string | null;
  attempt: number | null;
  environment: string | null;
  appVersion: string | null;
  testCommit: string | null;
  group: string | null;
  variant: "expected" | "actual" | "diff" | null;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  createdBy: string | null;
  /** SHA-256 of the stored bytes, 64 lower-case hex; null: not recorded (older files, failed hashing). */
  sha256: string | null;
  /** Visual-diff rows: where the baseline lives in the repository (`/` separators); null: not recorded. */
  baselinePath: string | null;
  /** Actual rows accepted as the new baseline (TB-059c); `by` is "" when no tester name was set. */
  baselineAccepted: { at: string; by: string } | null;
}

export interface RunArtifact extends Artifact {
  resultStatus: "passed" | "flaky" | "failed" | "skipped" | null;
}

export interface RunArtifacts extends Page<RunArtifact> {
  /** Why some files were left out, as the server names them. */
  notStored: string[];
  /** True only on a local server started by the desktop shell, which can open a trace. */
  traceViewer: boolean;
}

export const artifactUrl = (id: string) => `/api/v1/artifacts/${id}`;

/** A text artifact (a log, an error) as text; the server caps it at 2 MB. */
export async function artifactText(id: string): Promise<string> {
  const response = await fetch(artifactUrl(id), { credentials: "same-origin" });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new ApiError(response.status, data.error ?? "request-failed", data.field, typeof data.detail === "string" ? data.detail : undefined);
  }
  return response.text();
}

/** Why a run ended, in words; codes come from the server. */
export const RUN_ERRORS: Record<string, string> = {
  "suite-failed": "Some cases failed.",
  "runner-failed": "The test tool stopped before running tests. Run it in a terminal to see why.",
  "tool-not-installed": "The test tool is not installed in the repository. Press Set up on the project's Repositories tab to install its dependencies.",
  "working-dir-missing": "The working directory does not exist.",
  "repository-required": "The suite has no repository.",
  "repository-not-local": "The repository is not a local folder yet.",
  "working-dir-outside-repository": "The working directory points outside the repository.",
  "project-script-changed": "The pinned package script changed; review it and update the suite.",
  "secret-missing": "A secret the suite needs is not set for this environment.",
  "environment-required": "Choose an environment: this suite sends credentials to a URL.",
  "origin-not-allowed": "A URL the suite uses is not in the environment's allowed origins.",
  timeout: "The run took longer than the suite's timeout.",
  "output-limit": "The run printed too much output and was stopped.",
  "spawn-failed": "The test tool could not be started.",
  cancelled: "Cancelled.",
  "server-restarted": "Test Bench restarted during the run.",
  "server-stopped": "Test Bench stopped before the run started.",
  "runner-unavailable": "The isolated runner is not available, so the suite was not started. Ask an admin to check the runner service.",
  "repository-not-allowed":
    "The repository was refused. Check its state on the project's Repositories tab: \"Missing on the VM: connect it\" means its code is not on the VM. On this instance it must be a real folder directly under /data/repos, used by no other project. If the state looks right, ask whoever operates the VM.",
  "repository-not-ready":
    "The repository was not ready when the run started: it was still cloning, or its clone failed or was cancelled. Check it on the Repositories tab.",
  "confinement-failed": "The run could not be isolated, so the suite was not started. Ask an admin to check the runner service.",
  "environment-missing": "The environment was deleted before the run started. Choose another one and run again.",
  "production-confirmation-required": "The environment became production while the run waited. Start it again and type the environment's name to confirm.",
  "production-blocked-for-ai": "AI jobs never run on a production environment. Choose another environment for the suite.",
  "no-matching-tests": "No test matched the requested case keys. Check that the test titles start with the case key.",
  "config-invalid": "The test configuration could not be loaded. Run the test tool in a terminal to see why.",
};

/** Hosted overrides of RUN_ERRORS where the local advice points to a terminal or a local folder. */
export const HOSTED_RUN_ERRORS: Record<string, string> = {
  "runner-failed": "The test tool stopped before running tests. Open the Log tab to see why.",
  "tool-not-installed": "The test tool is not installed in the repository. Check its dependencies on the project's Repositories tab.",
  "repository-not-local": "The repository's code is not on the VM as a folder yet. Check its state on the project's Repositories tab.",
  "repository-not-ready":
    "The repository's code was not on the VM when the run started (it was being copied from GitLab, or the copy failed). Check its state on the project's Repositories tab.",
  "out-of-memory":
    "The run used more memory than this instance allows and was stopped. Try fewer parallel workers in the suite's test configuration, or ask whoever operates the VM to raise TB_RUN_MEMORY.",
};

export type CaseOutcome = "passed" | "failed" | "flaky" | "skipped";

export interface CatalogEntry {
  key: string;
  title: string;
  source: "manual" | "auto" | "both";
  caseId: string | null;
  folder: string;
  priority: string | null;
  owner: string;
  file: string | null;
  suite: string | null;
  latest: CaseOutcome | null;
  latestRunId: string | null;
  latestAt: string | null;
  history: Array<{ runId: string; status: CaseOutcome }>;
  flips: number;
  failedInLast5: number;
  manual: { status: string; at: string } | null;
}

export interface Summary {
  cases: number;
  views: { failing: number; neverRun: number; flaky: number };
  manualLeft: number;
  live: number;
  aiReview: number;
  currentJob: { id: string; title: string; status: string } | null;
}

type RunRow = Pick<Run, "id" | "label" | "status" | "total" | "passed" | "failed" | "createdAt"> & Partial<Pick<Run, "skipped" | "flaky" | "durationMs" | "target">>;

export interface Dashboard {
  counts: { failed: number; flaky: number; noResult: number };
  suites: Array<{ id: string; name: string; kind: SuiteKind; last: RunRow | null; history: RunRow[] }>;
  attention: {
    total: number;
    items: Array<{ key: string; title: string; folder: string; kind: string; tone: "danger" | "warning" | "info" | "neutral" | "ai"; jobId?: string }>;
  };
  qc: { cycleId: string; name: string; tester: string; total: number; counts: Record<string, number>; next: string | null } | null;
  recent: RunRow[];
  /** Requirements with at least one linked case (the traceability rule); total 0 when none are loaded. */
  requirements: { total: number; covered: number };
  /** Local mode, with at least one enabled schedule (TB-078b). */
  schedule?: ScheduleSignals;
}

export interface SearchResults {
  cases: Array<{ key: string; title: string; latest: CaseOutcome | null; caseId: string | null }>;
  runs: Array<{ id: string; label: string; status: RunStatus; createdAt: string }>;
  errors: Array<{ runId: string; caseId: string; message: string; createdAt: string }>;
  /** Internal accounts only; external accounts always get none. */
  requirements: Array<{ id: string; key: string; title: string }>;
}

export interface Live {
  active: Run | null;
  queued: Run[];
}

/** One case's flaky results over the last 30 days (TB-083a): flaky = passed only after a retry. */
export interface FlakyRate {
  caseKey: string;
  flaky: number;
  results: number;
  rate: number;
}
export interface FlakyTrend {
  from: string;
  to: string;
  points: Array<{ day: string; flaky: number; results: number; rate: number }>;
}

export const dashboardApi = {
  summary: (projectId: string) => request<Summary>("GET", `/projects/${projectId}/summary`),
  dashboard: (projectId: string) => request<Dashboard>("GET", `/projects/${projectId}/dashboard`),
  catalog: (projectId: string, filters: { view?: string; search?: string; folder?: string } = {}) =>
    request<CatalogEntry[]>("GET", `/projects/${projectId}/catalog` + params(filters)),
  search: (projectId: string, q: string) => request<SearchResults>("GET", `/projects/${projectId}/search` + params({ q })),
  flakyRates: (projectId: string) => request<{ items: FlakyRate[] }>("GET", `/projects/${projectId}/flaky-rates`),
  flakyTrend: (projectId: string, caseKey: string, environmentId?: string) =>
    request<FlakyTrend>("GET", `/projects/${projectId}/flaky-trend` + params({ caseKey, environmentId })),
  live: () => request<Live>("GET", "/live"),
};
