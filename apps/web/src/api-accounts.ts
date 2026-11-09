import { type Input, MESSAGES, request } from "./api";

// Hosted instances only (server started with --public-origin); a local instance has no accounts.
export type Permission =
  | "cases.write"
  | "manual.execute"
  | "runs.start"
  | "defects.write"
  | "quarantine.manage"
  | "suites.manage"
  | "ai.use"
  | "ai.deliver"
  | "settings.manage"
  | "secrets.manage"
  | "integrations.manage"
  | "members.manage";

/** What each permission allows, for the role editor. */
export const PERMISSION_LABELS: Record<Permission, string> = {
  "cases.write": "Write and import cases and requirements",
  "manual.execute": "Plan and run manual QC cycles",
  "runs.start": "Start, cancel and rerun runs",
  "defects.write": "Link and open defects",
  "quarantine.manage": "Quarantine flaky cases",
  "suites.manage": "Add and change suites",
  "ai.use": "Start AI jobs and review their proposals",
  "ai.deliver": "Verify, commit, push and open merge requests for AI code jobs",
  "settings.manage": "Change project details, environments, repositories and tracker",
  "secrets.manage": "Set and delete secrets",
  "integrations.manage": "Create CI upload tokens",
  "members.manage": "Add, change and remove project members",
};

export interface User {
  id: string;
  username: string;
  name: string;
  kind: "internal" | "external";
  admin: boolean;
  disabled: boolean;
  expiresAt: string | null;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface Role {
  id: string;
  name: string;
  permissions: Permission[];
  locked: boolean;
}

export interface Member {
  userId: string;
  username: string;
  name: string;
  kind: User["kind"];
  roleId: string;
  roleName: string;
}

/** `manualBrowser` is true only on a local server started by the desktop app (TB-053). */
export type Me =
  | { mode: "local"; user: null; projects: null; permissions: Permission[]; manualBrowser: boolean }
  | { mode: "hosted"; user: User; projects: Record<string, Permission[]>; permissions: Permission[]; manualBrowser: boolean };

export const accountsApi = {
  me: () => request<Me>("GET", "/me"),
  login: (input: Input) => request<{ user: User }>("POST", "/auth/login", input),
  logout: () => request<void>("POST", "/auth/logout"),
  changePassword: (input: Input) => request<void>("PUT", "/me/password", input),
  users: () => request<User[]>("GET", "/users"),
  createUser: (input: Input) => request<User>("POST", "/users", input),
  updateUser: (id: string, input: Input) => request<User>("PATCH", `/users/${id}`, input),
  resetPassword: (id: string, password: string) => request<void>("PUT", `/users/${id}/password`, { password }),
  roles: () => request<{ permissions: Permission[]; roles: Role[] }>("GET", "/roles"),
  createRole: (input: Input) => request<Role>("POST", "/roles", input),
  updateRole: (id: string, input: Input) => request<Role>("PATCH", `/roles/${id}`, input),
  deleteRole: (id: string) => request<void>("DELETE", `/roles/${id}`),
  members: (projectId: string) => request<Member[]>("GET", `/projects/${projectId}/members`),
  setMember: (projectId: string, input: Input) => request<Member[]>("PUT", `/projects/${projectId}/members`, input),
  removeMember: (projectId: string, userId: string) => request<void>("DELETE", `/projects/${projectId}/members/${userId}`),
};

Object.assign(MESSAGES, {
  "login-required": "Sign in to continue.",
  "password-change-required": "Choose a new password first.",
  forbidden: "Your role does not allow this.",
  "invalid-credentials": "The username or password is wrong.",
  "account-locked": "Too many failed attempts. Try again in 15 minutes.",
  "wrong-password": "The current password is wrong.",
  unchanged: "Choose a password different from the current one.",
  "too-short": "Use at least 12 characters.",
  mismatch: "The passwords do not match.",
  "invalid-username": "Use 3 to 40 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.",
  taken: "This name is already used.",
  "external-not-admin": "External accounts cannot be admins.",
  "external-viewer-only": "External accounts can only have the Viewer role.",
  "last-admin": "At least one active admin must remain.",
  "last-lead": "A project needs at least one lead.",
  "locked-role": "Built-in roles cannot be changed.",
  "role-in-use": "Members still have this role. Give them another role first.",
  "unknown-user": "No account has this username.",
  "in-the-past": "Choose a date from today on.",
});
