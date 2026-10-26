import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button, LinkButton } from "./button";
import { Panel } from "./layout";
import { EmptyState, ErrorBlock, Loading } from "./states";

const meta = { title: "States" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  render: () => (
    <div className="grid max-w-xl gap-4">
      <Panel padding="none">
        <EmptyState inset>No suites.</EmptyState>
      </Panel>
      <Panel padding="none">
        <EmptyState inset action={<Button variant="secondary">Add suite</Button>}>
          No suites yet.
        </EmptyState>
      </Panel>
      <Panel>
        <EmptyState action={<LinkButton href="#projects">Go to Projects</LinkButton>}>
          No project yet. Create one on Projects to start testing.
        </EmptyState>
      </Panel>
    </div>
  ),
};

export const Errors: Story = {
  render: () => (
    <div className="grid max-w-xl gap-4">
      <ErrorBlock onRetry={() => undefined}>Could not load the runs. The server did not answer.</ErrorBlock>
      <ErrorBlock>Not allowed.</ErrorBlock>
      <Panel padding="none">
        <ErrorBlock inset onRetry={() => undefined}>
          Could not load the suites.
        </ErrorBlock>
      </Panel>
    </div>
  ),
};

export const LoadingStates: Story = {
  name: "Loading",
  render: () => (
    <div className="grid max-w-xl gap-4">
      <Loading />
      <Panel padding="none">
        <Loading inset label="Loading runs…" />
      </Panel>
    </div>
  ),
};
