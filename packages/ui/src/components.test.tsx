import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  Button,
  Checkbox,
  Dialog,
  DialogTrigger,
  Select,
  Switch,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextField,
} from "./index";

describe("ui components", () => {
  it("presses a button by keyboard and ignores presses when disabled", async () => {
    const onPress = vi.fn();
    render(
      <>
        <Button onPress={onPress}>Run</Button>
        <Button onPress={onPress} isDisabled>
          Off
        </Button>
      </>,
    );
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Off" }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("labels fields and announces the error message", () => {
    render(<TextField label="Base URL" isInvalid errorMessage="Enter a full URL." />);
    const input = screen.getByRole("textbox", { name: "Base URL" });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const describedBy = input.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy.split(" ")[0] ?? "")?.textContent).toBe(
      "Enter a full URL.",
    );
  });

  it("toggles checkbox and switch", async () => {
    render(
      <>
        <Checkbox>Only failed</Checkbox>
        <Switch>Show browser</Switch>
      </>,
    );
    const checkbox = screen.getByRole("checkbox", { name: "Only failed" });
    const toggle = screen.getByRole("switch", { name: "Show browser" });
    await userEvent.click(checkbox);
    await userEvent.click(toggle);
    expect((checkbox as HTMLInputElement).checked).toBe(true);
    expect((toggle as HTMLInputElement).checked).toBe(true);
  });

  it("selects an option", async () => {
    const onSelectionChange = vi.fn();
    render(
      <Select
        label="Environment"
        items={[
          { id: "dev", label: "Development" },
          { id: "uat", label: "UAT" },
        ]}
        onSelectionChange={onSelectionChange}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Environment/ }));
    await userEvent.click(await screen.findByRole("option", { name: "UAT" }));
    expect(onSelectionChange).toHaveBeenCalledWith("uat");
  });

  it("moves between tabs with arrow keys", async () => {
    render(
      <Tabs>
        <TabList aria-label="Run">
          <Tab id="a">Results</Tab>
          <Tab id="b">Events</Tab>
        </TabList>
        <TabPanel id="a">Results panel</TabPanel>
        <TabPanel id="b">Events panel</TabPanel>
      </Tabs>,
    );
    await userEvent.tab();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Events" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").textContent).toBe("Events panel");
  });

  it("opens a titled dialog and closes it with Escape", async () => {
    render(
      <DialogTrigger>
        <Button>Rename</Button>
        <Dialog title="Rename project">Body</Dialog>
      </DialogTrigger>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(screen.getByRole("dialog", { name: "Rename project" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
