import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  Button,
  Checkbox,
  Dialog,
  DialogTrigger,
  EmptyState,
  HistoryStrip,
  ErrorBlock,
  LinkButton,
  Loading,
  PageHeader,
  PageTitle,
  Panel,
  ScrollArea,
  Select,
  Switch,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Table,
  TableBody,
  TextField,
  Cell,
  Column,
  Row,
  TableHeader,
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

  // TB-001 shared components.

  it("EmptyState shows its sentence and the action; padding only with inset", () => {
    const { container, rerender } = render(<EmptyState action={<Button>Add suite</Button>}>No suites.</EmptyState>);
    expect(screen.getByText("No suites.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add suite" })).toBeTruthy();
    expect(container.firstElementChild?.className).not.toContain("px-4");
    rerender(<EmptyState inset>No suites.</EmptyState>);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.firstElementChild?.className).toContain("px-4");
    expect(container.firstElementChild?.className).toContain("py-3");
  });

  it("ErrorBlock is an alert with a hidden icon, the message, and Retry only with onRetry", async () => {
    const onRetry = vi.fn();
    const { container, rerender } = render(<ErrorBlock>Server said no.</ErrorBlock>);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Server said no.");
    expect(alert.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    rerender(
      <ErrorBlock onRetry={onRetry} inset>
        Server said no.
      </ErrorBlock>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").className).toContain("mx-4");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("Loading is a status with the default or a given label", () => {
    const { rerender } = render(<Loading />);
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.getByRole("status").querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    rerender(<Loading label="Loading runs…" />);
    expect(screen.getByRole("status").textContent).toBe("Loading runs…");
  });

  it("the three states share one type size", () => {
    render(
      <>
        <EmptyState>Empty</EmptyState>
        <ErrorBlock>Broken</ErrorBlock>
        <Loading />
      </>,
    );
    for (const node of [screen.getByText("Empty").parentElement!, screen.getByRole("alert"), screen.getByRole("status")])
      expect(node.className).toContain("text-[13px]");
  });

  it("LinkButton is a link with the Button height, and a secondary variant differs from primary", () => {
    render(
      <>
        <Button>Act</Button>
        <LinkButton href="#projects">Go to Projects</LinkButton>
        <LinkButton href="#x" variant="secondary" size="lg">
          Other
        </LinkButton>
      </>,
    );
    const link = screen.getByRole("link", { name: "Go to Projects" });
    expect(link.getAttribute("href")).toBe("#projects");
    expect(link.className).toContain("h-8");
    expect(link.className).toBe(screen.getByRole("button", { name: "Act" }).className);
    expect(link.className).toContain("bg-accent");
    const other = screen.getByRole("link", { name: "Other" });
    expect(other.className).not.toContain("bg-accent");
    expect(other.className).toContain("h-9");
  });

  it("LinkButton takes keyboard focus and Enter follows it", async () => {
    location.hash = "";
    render(<LinkButton href="#projects">Go to Projects</LinkButton>);
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Go to Projects" }));
    await userEvent.keyboard("{Enter}");
    expect(location.hash).toBe("#projects");
    location.hash = "";
  });

  it("Table sits in a focusable, named scroll region; ScrollArea takes a label", async () => {
    render(
      <>
        <Table aria-label="Suites">
          <TableHeader>
            <Column isRowHeader>Name</Column>
          </TableHeader>
          <TableBody>
            <Row id="a">
              <Cell>Unit</Cell>
            </Row>
          </TableBody>
        </Table>
        <ScrollArea label="Diff">
          <pre>x</pre>
        </ScrollArea>
      </>,
    );
    const region = screen.getByRole("region", { name: "Suites" });
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.className).toContain("overflow-x-auto");
    expect(region.contains(screen.getByRole("grid", { name: "Suites" }))).toBe(true);
    expect(screen.getByRole("region", { name: "Diff" }).getAttribute("tabindex")).toBe("0");
    await userEvent.tab();
    expect(document.activeElement).toBe(region);
  });

  it("an unnamed Table still gets a region name", () => {
    render(
      <Table>
        <TableHeader>
          <Column isRowHeader>Name</Column>
        </TableHeader>
        <TableBody>
          <Row id="a">
            <Cell>Unit</Cell>
          </Row>
        </TableBody>
      </Table>,
    );
    expect(screen.getByRole("region", { name: "Table" })).toBeTruthy();
  });

  it("PageHeader renders exactly one h1 that can take focus; PageTitle matches its class", () => {
    const { container } = render(
      <>
        <PageHeader title="Reports" description="Exports" actions={<Button>Go</Button>} />
        <Panel title="Inner">x</Panel>
      </>,
    );
    const heads = screen.getAllByRole("heading", { level: 1 });
    expect(heads).toHaveLength(1);
    expect(heads[0]?.textContent).toBe("Reports");
    expect(heads[0]?.getAttribute("tabindex")).toBe("-1");
    const title = render(<PageTitle>Run</PageTitle>).container.querySelector("h1");
    expect(title?.className).toBe(heads[0]?.className);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
  });

  it("controls in a page header actions slot share one height whether button or link", () => {
    render(<PageHeader title="Overview" actions={<><Button variant="secondary">A</Button><LinkButton href="#b" variant="secondary">B</LinkButton></>} />);
    const a = screen.getByRole("button", { name: "A" });
    const b = screen.getByRole("link", { name: "B" });
    expect(a.className).toContain("h-8");
    expect(b.className).toContain("h-8");
  });

  it("Checkbox keeps a 24px minimum target", () => {
    render(<Checkbox>Select all</Checkbox>);
    const label = screen.getByRole("checkbox", { name: "Select all" }).closest("label");
    expect(label?.className).toContain("min-h-6");
    expect(label?.className).toContain("min-w-6");
  });

  it("Tab list scrolls inside itself and tabs do not shrink", () => {
    render(
      <Tabs>
        <TabList aria-label="Project">
          <Tab id="a">Environments</Tab>
        </TabList>
        <TabPanel id="a">x</TabPanel>
      </Tabs>,
    );
    expect(screen.getByRole("tablist").className).toContain("overflow-x-auto");
    expect(screen.getByRole("tab").className).toContain("shrink-0");
  });
});

describe("HistoryStrip (TB-045 C3)", () => {
  const strip = (statuses: string[], label = "Last runs") => render(<HistoryStrip label={label} items={statuses.map((status, index) => ({ id: String(index), status }))} />);

  it("C3: the label states the outcome counts and the latest outcome", () => {
    strip(["passed", "failed", "passed", "flaky", "failed"]);
    expect(screen.getByRole("img", { name: "Last runs: 2 passed, 2 failed, 1 flaky. Latest: failed" })).toBeTruthy();
  });

  it("C3: runs that never happened are left out of the counts and the latest outcome; all of them say no runs", () => {
    const { unmount } = strip(["passed", "none", "none"]);
    expect(screen.getByRole("img", { name: "Last runs: 1 passed. Latest: passed" })).toBeTruthy();
    unmount();
    strip(["none", "none"]);
    expect(screen.getByRole("img", { name: "Last runs: no runs" })).toBeTruthy();
  });

  it("C3: an empty strip says no runs", () => {
    strip([]);
    expect(screen.getByRole("img", { name: "Last runs: no runs" })).toBeTruthy();
  });

  it("C3: a failed square differs from a passed one by shape, not only by colour; a missing run is an outline", () => {
    const { container } = strip(["passed", "failed", "flaky", "none"]);
    const [passed, failed, flaky, none] = [...container.querySelectorAll("i")];
    expect(failed!.className).toContain("rounded-full");
    for (const other of [passed!, flaky!, none!]) expect(other.className).not.toContain("rounded-full");
    expect(none!.className).toContain("border");
    expect(passed!.className).not.toContain("border ");
  });
});
