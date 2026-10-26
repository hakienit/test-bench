import type { Meta, StoryObj } from "@storybook/react-vite";
import { CircleCheck, Play, Trash2 } from "lucide-react";
import { Badge } from "./badge";
import { Button, LinkButton } from "./button";

const meta = { title: "Actions" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Buttons: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button>
          <Play aria-hidden="true" />
          Run suite
        </Button>
        <Button variant="secondary">Import cases</Button>
        <Button variant="ghost">Cancel</Button>
        <Button variant="danger">
          <Trash2 aria-hidden="true" />
          Delete
        </Button>
        <Button variant="danger-outline">Cancel run</Button>
        <Button variant="secondary" size="icon" aria-label="Delete case">
          <Trash2 aria-hidden="true" />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm">Small</Button>
        <Button size="sm" variant="secondary">
          Small secondary
        </Button>
        <Button isDisabled>Disabled</Button>
      </div>
    </div>
  ),
};

export const LinkButtons: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-3">
      <LinkButton href="#runs">Open run</LinkButton>
      <Button>Button</Button>
      <LinkButton href="#runs" variant="secondary">
        Open run
      </LinkButton>
      <Button variant="secondary">Button</Button>
      <LinkButton href="#runs" variant="ghost">
        Back to Live runs
      </LinkButton>
      <LinkButton href="#runs" size="sm" variant="secondary">
        Small link
      </LinkButton>
    </div>
  ),
};

export const Badges: Story = {
  render: () => (
    <div className="flex flex-wrap gap-2">
      <Badge>Draft</Badge>
      <Badge tone="accent">AI</Badge>
      <Badge tone="success">
        <CircleCheck aria-hidden="true" />
        Passed
      </Badge>
      <Badge tone="warning">Flaky</Badge>
      <Badge tone="danger">Failed</Badge>
      <Badge tone="info">Blocked</Badge>
      <Badge tone="ai">✦ AI draft</Badge>
    </div>
  ),
};
