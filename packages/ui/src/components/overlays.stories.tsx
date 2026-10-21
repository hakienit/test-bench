import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button } from "./button";
import { TextField } from "./field";
import { Dialog } from "./overlay";

const meta = { title: "Overlays" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const footer = (
  <>
    <Button variant="secondary">Cancel</Button>
    <Button>Save</Button>
  </>
);

export const DialogOpen: Story = {
  render: () => (
    <Dialog title="Rename project" isOpen footer={footer}>
      <TextField label="Project name" defaultValue="Sample project" />
    </Dialog>
  ),
};

export const DrawerOpen: Story = {
  render: () => (
    <Dialog title="Case L01: Sign in with a valid account" placement="drawer" isOpen>
      <p>Steps, expected results and the last ten outcomes appear here.</p>
    </Dialog>
  ),
};
