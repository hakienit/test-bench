import { useState } from "react";
import { Trash2, UserPlus } from "lucide-react";
import { Badge, Button, Cell, Column, Row, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { errorMessage } from "../api";
import { accountsApi, type Member } from "../api-accounts";
import { ConfirmDialog, FormDialog, LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";

/** Hosted only: who belongs to the project and with which role. Every member sees the list; members.manage edits it. */
export function Members({ projectId }: { projectId: string }) {
  const { can, reload } = useMe();
  const manage = can(projectId, "members.manage");
  const members = useResource(() => accountsApi.members(projectId), projectId + "-members");
  // Changing your own role changes what you may do; re-read it.
  const changed = () => (members.reload(), reload());
  // External accounts may not read roles; only managers need them.
  const roles = useResource(() => (manage ? accountsApi.roles() : Promise.resolve(undefined)), projectId + "-roles-" + manage);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [failure, setFailure] = useState<string>();
  const roleItems = (roles.data?.roles ?? []).map((role) => ({ id: role.id, label: role.name }));

  const change = (member: Member, roleId: string) => {
    setFailure(undefined);
    accountsApi.setMember(projectId, { username: member.username, roleId }).then(changed, (error) => setFailure(errorMessage(error)));
  };

  return (
    <div className="flex flex-col gap-4">
      {manage && (
        <div>
          <Button size="sm" onPress={() => setAdding(true)}>
            <UserPlus aria-hidden="true" />
            Add member
          </Button>
        </div>
      )}
      {failure && (
        <p role="alert" className="text-sm text-danger-fg">
          {failure}
        </p>
      )}
      <LoadState loading={members.loading} error={members.error} onRetry={members.reload} empty={!members.data?.length} emptyText="No members.">
        <Table aria-label="Members">
          <TableHeader>
            <Column isRowHeader>Username</Column>
            <Column>Name</Column>
            <Column>Kind</Column>
            <Column>Role</Column>
            <Column>
              <span className="sr-only">Actions</span>
            </Column>
          </TableHeader>
          <TableBody items={members.data ?? []}>
            {(member) => (
              <Row id={member.userId}>
                <Cell className="font-mono font-semibold">{member.username}</Cell>
                <Cell>{member.name}</Cell>
                <Cell>{member.kind === "external" ? <Badge tone="warning">External</Badge> : <Badge>Internal</Badge>}</Cell>
                <Cell>
                  {manage && roleItems.length ? (
                    <Select
                      label={"Role of " + member.username}
                      hideLabel
                      help={false}
                      className="w-40"
                      items={member.kind === "external" ? roleItems.filter((role) => role.id === "viewer") : roleItems}
                      selectedKey={member.roleId}
                      onSelectionChange={(key) => key !== member.roleId && change(member, String(key))}
                    />
                  ) : (
                    member.roleName
                  )}
                </Cell>
                <Cell className="text-right">
                  {manage && (
                    <Button variant="ghost" size="icon" aria-label={"Remove " + member.username} onPress={() => setRemoving(member)}>
                      <Trash2 aria-hidden="true" />
                    </Button>
                  )}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>

      <FormDialog
        title="Add member"
        submitLabel="Add member"
        isOpen={adding}
        onOpenChange={setAdding}
        onSubmit={async (values) => {
          await accountsApi.setMember(projectId, { username: values.username, roleId: values.roleId });
          changed();
        }}
      >
        {(errors) => (
          <>
            <TextField name="username" label="Username" help={helpText("members.add.username")} autoFocus isInvalid={!!errors.username} errorMessage={errors.username} />
            <Select
              name="roleId"
              label="Role"
              help={helpText("members.add.role")}
              items={roleItems}
              defaultSelectedKey={roleItems.some((role) => role.id === "member") ? "member" : roleItems[0]?.id}
              description="External accounts can only be viewers."
              isInvalid={!!errors.roleId}
              errorMessage={errors.roleId}
            />
          </>
        )}
      </FormDialog>
      <ConfirmDialog
        title={"Remove " + (removing?.username ?? "") + "?"}
        body="They lose access to this project. Their account stays."
        confirmLabel="Remove"
        isOpen={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        onConfirm={async () => {
          await accountsApi.removeMember(projectId, removing!.userId);
          changed();
        }}
      />
    </div>
  );
}
