import type { Meta, StoryObj } from "@storybook/react-vite";
import { Checkbox, Switch, TextField } from "./field";
import { Select } from "./select";

const meta = { title: "Forms" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const environments = [
  { id: "dev", label: "Development" },
  { id: "staging", label: "Staging" },
  { id: "uat", label: "UAT" },
];

export const Fields: Story = {
  render: () => (
    <div className="grid max-w-md gap-5">
      <TextField label="Project name" placeholder="My project" description="Shown in the sidebar." />
      <TextField label="Base URL" defaultValue="not a url" isInvalid errorMessage="Enter a full URL." />
      <TextField label="Notes" multiline placeholder="Anything testers should know" />
      <Select label="Environment" items={environments} defaultSelectedKey="staging" />
      <TextField label="Read-only" defaultValue="locked" isDisabled />
    </div>
  ),
};

export const Choices: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <Checkbox defaultSelected>Include flaky tests</Checkbox>
      <Checkbox>Only failed cases</Checkbox>
      <Checkbox isIndeterminate>Some modules</Checkbox>
      <Checkbox isDisabled>Disabled</Checkbox>
      <Switch defaultSelected>Show browser</Switch>
      <Switch>Dark mode</Switch>
    </div>
  ),
};

export const SelectOpen: Story = {
  render: () => (
    <div className="h-64 max-w-xs">
      <Select label="Environment" items={environments} defaultSelectedKey="dev" defaultOpen />
    </div>
  ),
};
