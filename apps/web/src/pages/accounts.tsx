import { useState } from "react";
import { MoreHorizontal, Plus, Trash2, UserPlus } from "lucide-react";
import { Badge, Button, Cell, Checkbox, Column, Menu, MenuItem, MenuTrigger, Panel, Row, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { errorMessage } from "../api";
import { accountsApi, PERMISSION_LABELS, type Permission, type Role, type User } from "../api-accounts";
import { ConfirmDialog, FormDialog, formatTime, LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";

// Settings sections for admins of a hosted instance.

const formatDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" });

export function UsersPanel() {
  const users = useResource(accountsApi.users, "users");
  const [editing, setEditing] = useState<User | "new" | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);
  const [failure, setFailure] = useState<string>();

  const act = (user: User, key: string) => {
    setFailure(undefined);
    if (key === "edit") setEditing(user);
    if (key === "password") setResetting(user);
    if (key === "toggle") accountsApi.updateUser(user.id, { disabled: !user.disabled }).then(users.reload, (error) => setFailure(errorMessage(error)));
  };

  return (
    <Panel
      title="Users"
      help={helpText("settings.users")}
      aside={
        <Button size="sm" onPress={() => setEditing("new")}>
          <UserPlus aria-hidden="true" />
          New user
        </Button>
      }
    >
      <p className="text-sm text-fg-muted">Admins manage users, roles and every project. External accounts (clients, partners) can only view the projects they are added to, until their end date.</p>
      {failure && (
        <p role="alert" className="text-sm text-danger-fg">
          {failure}
        </p>
      )}
      <LoadState loading={users.loading} error={users.error} onRetry={users.reload} empty={!users.data?.length} emptyText="No users.">
        <Table aria-label="Users">
          <TableHeader>
            <Column isRowHeader>Username</Column>
            <Column>Name</Column>
            <Column>Kind</Column>
            <Column>Status</Column>
            <Column>End date</Column>
            <Column>Last sign-in</Column>
            <Column>
              <span className="sr-only">Actions</span>
            </Column>
          </TableHeader>
          <TableBody items={users.data ?? []}>
            {(user) => (
              <Row id={user.id}>
                <Cell className="font-mono font-semibold">{user.username}</Cell>
                <Cell>{user.name}</Cell>
                <Cell>{user.kind === "external" ? <Badge tone="warning">External</Badge> : <Badge>Internal</Badge>}</Cell>
                <Cell>
                  <div className="flex flex-wrap gap-1">
                    {user.admin && <Badge tone="accent">Admin</Badge>}
                    {user.disabled && <Badge tone="danger">Disabled</Badge>}
                    {user.mustChangePassword && <Badge>Temporary password</Badge>}
                  </div>
                </Cell>
                <Cell className="whitespace-nowrap text-fg-muted">{user.expiresAt ? formatDate(user.expiresAt) : "—"}</Cell>
                <Cell className="whitespace-nowrap text-fg-muted">{user.lastLoginAt ? formatTime(user.lastLoginAt) : "Never"}</Cell>
                <Cell className="text-right">
                  <MenuTrigger>
                    <Button variant="ghost" size="icon" aria-label={"Actions for " + user.username}>
                      <MoreHorizontal aria-hidden="true" />
                    </Button>
                    <Menu onAction={(key) => act(user, String(key))}>
                      <MenuItem id="edit">Edit</MenuItem>
                      <MenuItem id="password">Reset password</MenuItem>
                      <MenuItem id="toggle" tone={user.disabled ? "default" : "danger"}>
                        {user.disabled ? "Enable" : "Disable"}
                      </MenuItem>
                    </Menu>
                  </MenuTrigger>
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>
      {editing && <UserDialog key={editing === "new" ? "new" : editing.id} user={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={users.reload} />}
      <FormDialog
        title={"Reset password for " + (resetting?.username ?? "")}
        submitLabel="Reset password"
        isOpen={resetting !== null}
        onOpenChange={(open) => !open && setResetting(null)}
        onSubmit={async (values) => {
          await accountsApi.resetPassword(resetting!.id, values.password ?? "");
          users.reload();
        }}
      >
        {(errors) => (
          <TextField
            name="password"
            label="Temporary password"
            help={helpText("settings.user.password")}
            description="At least 12 characters. Their sessions end, and they choose their own password at the next sign-in."
            autoFocus
            isInvalid={!!errors.password}
            errorMessage={errors.password}
          />
        )}
      </FormDialog>
    </Panel>
  );
}

function UserDialog({ user, onClose, onSaved }: { user: User | null; onClose: () => void; onSaved: () => void }) {
  const [kind, setKind] = useState<User["kind"]>(user?.kind ?? "internal");
  const external = kind === "external";
  return (
    <FormDialog
      title={user ? "Edit " + user.username : "New user"}
      submitLabel={user ? "Save" : "Create user"}
      isOpen
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        const admin = !external && values.admin !== undefined;
        // Send the end date only when it changed, so an expired account can still be edited.
        if (user) await accountsApi.updateUser(user.id, { name: values.name, kind, admin, expiresAt: external && values.expiresAt !== user.expiresAt?.slice(0, 10) ? values.expiresAt : undefined });
        else await accountsApi.createUser({ username: values.username, name: values.name, kind, admin, expiresAt: external ? values.expiresAt : undefined, password: values.password });
        onSaved();
      }}
    >
      {(errors) => (
        <>
          {!user && (
            <TextField
              name="username"
              label="Username"
              help={helpText("settings.user.username")}
              description="3 to 40 lowercase letters, digits, dots, dashes or underscores."
              autoFocus
              isInvalid={!!errors.username}
              errorMessage={errors.username}
            />
          )}
          <TextField name="name" label="Full name" help={helpText("settings.user.name")} defaultValue={user?.name} autoFocus={!!user} isInvalid={!!errors.name} errorMessage={errors.name} />
          <Select
            name="kind"
            label="Kind"
            help={helpText("settings.user.kind")}
            items={[
              { id: "internal", label: "Internal (staff)" },
              { id: "external", label: "External (client or partner)" },
            ]}
            selectedKey={kind}
            onSelectionChange={(key) => setKind(key === "external" ? "external" : "internal")}
            description={external ? "Can only view the projects it is added to, and never repositories, secrets, integrations or AI jobs." : undefined}
            isInvalid={!!errors.kind}
            errorMessage={errors.kind}
          />
          {external && (
            <TextField
              name="expiresAt"
              label="End date"
              help={helpText("settings.user.expires")}
              type="date"
              description="Signing in stops after this day."
              defaultValue={user?.expiresAt?.slice(0, 10)}
              isInvalid={!!errors.expiresAt}
              errorMessage={errors.expiresAt}
            />
          )}
          {!user && (
            <TextField
              name="password"
              label="Temporary password"
              help={helpText("settings.user.password")}
              description="At least 12 characters. Give it to the user; they choose their own at the first sign-in."
              isInvalid={!!errors.password}
              errorMessage={errors.password}
            />
          )}
          <div className="flex flex-col gap-1.5">
            <Checkbox name="admin" help={helpText("settings.user.admin")} helpSubject="Admin" defaultSelected={user?.admin} isDisabled={external}>
              Admin: manages users, roles and every project
            </Checkbox>
            {errors.admin && <p className="text-xs text-danger-fg">{errors.admin}</p>}
          </div>
        </>
      )}
    </FormDialog>
  );
}

export function RolesPanel() {
  const roles = useResource(accountsApi.roles, "roles");
  const [editing, setEditing] = useState<Role | "new" | null>(null);
  const [deleting, setDeleting] = useState<Role | null>(null);
  const all = roles.data?.permissions ?? [];

  return (
    <Panel
      title="Roles"
      help={helpText("settings.roles")}
      aside={
        <Button size="sm" onPress={() => setEditing("new")}>
          <Plus aria-hidden="true" />
          New role
        </Button>
      }
    >
      <p className="text-sm text-fg-muted">A member's role in a project decides what they may change there. Every member can view the project. Lead and Viewer are built in.</p>
      <LoadState loading={roles.loading} error={roles.error} onRetry={roles.reload} empty={!roles.data?.roles.length} emptyText="No roles.">
        <Table aria-label="Roles">
          <TableHeader>
            <Column isRowHeader>Name</Column>
            <Column>Permissions</Column>
            <Column>
              <span className="sr-only">Actions</span>
            </Column>
          </TableHeader>
          <TableBody items={roles.data?.roles ?? []}>
            {(role) => (
              <Row id={role.id}>
                <Cell className="font-semibold whitespace-nowrap">
                  {role.name} {role.locked && <Badge>Built-in</Badge>}
                </Cell>
                <Cell className="text-fg-muted">
                  {role.permissions.length === 0 ? "View only" : role.permissions.length === all.length ? "Everything" : role.permissions.map((permission) => PERMISSION_LABELS[permission] ?? permission).join(" · ")}
                </Cell>
                <Cell className="text-right whitespace-nowrap">
                  {!role.locked && (
                    <>
                      <Button variant="ghost" size="sm" onPress={() => setEditing(role)}>
                        Edit
                      </Button>
                      <Button variant="ghost" size="icon" aria-label={"Delete role " + role.name} onPress={() => setDeleting(role)}>
                        <Trash2 aria-hidden="true" />
                      </Button>
                    </>
                  )}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>
      <FormDialog
        key={editing === "new" ? "new" : editing?.id}
        title={editing === "new" ? "New role" : "Edit " + (editing?.name ?? "role")}
        submitLabel={editing === "new" ? "Create role" : "Save"}
        isOpen={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        onSubmit={async (values) => {
          const input = { name: values.name, permissions: all.filter((permission) => values["permission:" + permission] !== undefined) };
          if (editing === "new") await accountsApi.createRole(input);
          else if (editing) await accountsApi.updateRole(editing.id, input);
          roles.reload();
        }}
      >
        {(errors) => (
          <>
            <TextField name="name" label="Name" help={helpText("settings.role.name")} defaultValue={editing === "new" ? "" : editing?.name} autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-xs font-semibold text-fg">Permissions</legend>
              {all.map((permission: Permission) => (
                <Checkbox key={permission} help={false} name={"permission:" + permission} defaultSelected={editing !== "new" && editing?.permissions.includes(permission)}>
                  <span>
                    {PERMISSION_LABELS[permission] ?? permission} <span className="font-mono text-fg-muted">{permission}</span>
                  </span>
                </Checkbox>
              ))}
            </fieldset>
          </>
        )}
      </FormDialog>
      <ConfirmDialog
        title={"Delete role " + (deleting?.name ?? "") + "?"}
        body="Only a role no member has can be deleted."
        confirmLabel="Delete"
        isOpen={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        onConfirm={async () => {
          await accountsApi.deleteRole(deleting!.id);
          roles.reload();
        }}
      />
    </Panel>
  );
}
