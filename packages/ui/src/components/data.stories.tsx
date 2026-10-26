import type { Meta, StoryObj } from "@storybook/react-vite";
import { Badge } from "./badge";
import { Kbd, PageHeader, Panel } from "./layout";
import { Button } from "./button";
import { ProgressBar } from "./progress-bar";
import { Cell, Column, Row, Table, TableBody, TableHeader } from "./table";

const meta = { title: "Data" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const rows = [
  { id: "L01", name: "Sign in with a valid account", status: "Passed", tone: "success" },
  { id: "L02", name: "Reject a wrong password", status: "Failed", tone: "danger" },
  { id: "L03", name: "Lock after five attempts", status: "Flaky", tone: "warning" },
] as const;

export const ResultsTable: Story = {
  render: () => (
    <Table aria-label="Run results" selectionMode="multiple">
      <TableHeader>
        <Column isRowHeader>Case</Column>
        <Column>Name</Column>
        <Column>Status</Column>
      </TableHeader>
      <TableBody items={rows}>
        {(row) => (
          <Row id={row.id}>
            <Cell>{row.id}</Cell>
            <Cell>{row.name}</Cell>
            <Cell>
              <Badge tone={row.tone}>{row.status}</Badge>
            </Cell>
          </Row>
        )}
      </TableBody>
    </Table>
  ),
};

export const NarrowTable: Story = {
  render: () => (
    <div className="w-72 rounded-xl border border-border bg-surface">
      <Table aria-label="Run results in a narrow frame">
        <TableHeader>
          <Column isRowHeader>Case</Column>
          <Column>Name</Column>
          <Column>Status</Column>
        </TableHeader>
        <TableBody items={rows}>
          {(row) => (
            <Row id={row.id}>
              <Cell>{row.id}</Cell>
              <Cell className="whitespace-nowrap">{row.name}</Cell>
              <Cell>
                <Badge tone={row.tone}>{row.status}</Badge>
              </Cell>
            </Row>
          )}
        </TableBody>
      </Table>
    </div>
  ),
};

export const Progress: Story = {
  render: () => (
    <div className="grid max-w-md gap-5">
      <ProgressBar label="Cases completed" value={64} />
      <ProgressBar label="Discovering cases" isIndeterminate />
    </div>
  ),
};

export const Layout: Story = {
  render: () => (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Overview"
        description="Latest runs across every suite."
        actions={<Button>Run suite</Button>}
      />
      <Panel title="Shortcuts">
        <p className="text-sm text-fg-muted">
          Press <Kbd>/</Kbd> to search and <Kbd>?</Kbd> for all shortcuts.
        </p>
      </Panel>
    </div>
  ),
};
