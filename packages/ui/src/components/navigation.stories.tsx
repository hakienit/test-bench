import type { Meta, StoryObj } from "@storybook/react-vite";
import { Copy, MoreHorizontal, Trash2 } from "lucide-react";
import { Button } from "./button";
import { Menu, MenuItem, MenuTrigger } from "./menu";
import { Tab, TabList, TabPanel, Tabs } from "./tabs";

const meta = { title: "Navigation" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const TabsStory: Story = {
  name: "Tabs",
  render: () => (
    <Tabs className="max-w-xl">
      <TabList aria-label="Run details">
        <Tab id="results">Results</Tab>
        <Tab id="events">Events</Tab>
        <Tab id="visual">Visual</Tab>
        <Tab id="ai" isDisabled>
          AI triage
        </Tab>
      </TabList>
      <TabPanel id="results">120 passed, 2 failed.</TabPanel>
      <TabPanel id="events">Event log.</TabPanel>
      <TabPanel id="visual">Screenshots.</TabPanel>
      <TabPanel id="ai">Not available.</TabPanel>
    </Tabs>
  ),
};

export const MenuOpen: Story = {
  render: () => (
    <div className="h-48">
      <MenuTrigger defaultOpen>
        <Button variant="secondary" size="icon" aria-label="Case actions">
          <MoreHorizontal aria-hidden="true" />
        </Button>
        <Menu>
          <MenuItem>
            <Copy aria-hidden="true" />
            Duplicate
          </MenuItem>
          <MenuItem isDisabled>Move to plan</MenuItem>
          <MenuItem tone="danger">
            <Trash2 aria-hidden="true" />
            Delete
          </MenuItem>
        </Menu>
      </MenuTrigger>
    </div>
  ),
};
