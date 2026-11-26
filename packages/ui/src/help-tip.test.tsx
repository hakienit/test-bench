import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Checkbox, HelpContext, HelpTip, PageHeader, Panel, Select, Switch, TextField } from "./index";

const items = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Beta" },
];

describe("HelpTip", () => {
  it("names the button after the subject, in order label, (?), control", () => {
    render(<TextField label="Base URL" help="Where the app runs." />);
    const input = screen.getByLabelText("Base URL");
    const tip = screen.getByRole("button", { name: "Help: Base URL" });
    expect(tip.hasAttribute("title")).toBe(false);
    expect(screen.getByText("Base URL").compareDocumentPosition(tip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tip.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The label element keeps its own name: the (?) is outside it.
    expect(screen.getByText("Base URL").contains(tip)).toBe(false);
  });

  it("puts the (?) between label and trigger on a Select", () => {
    render(<Select label="Kind" items={items} help="Who it is for." />);
    const tip = screen.getByRole("button", { name: "Help: Kind" });
    const trigger = screen.getAllByRole("button").find((b) => b.getAttribute("aria-haspopup") === "listbox")!;
    expect(screen.getByText("Kind").compareDocumentPosition(tip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tip.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens by click, Enter and Space with aria-expanded, and shows the text", async () => {
    const user = userEvent.setup({ delay: null });
    render(<TextField label="Name" help="Shown in lists." />);
    const tip = screen.getByRole("button", { name: "Help: Name" });
    expect(tip.getAttribute("aria-expanded")).toBe("false");
    const expanded = (value: "true" | "false") => waitFor(() => expect(tip.getAttribute("aria-expanded")).toBe(value));

    await user.click(tip);
    await expanded("true");
    expect((await screen.findByRole("dialog", { name: "Help: Name" })).textContent).toBe("Shown in lists.");
    await user.click(tip);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    tip.focus();
    await user.keyboard("{Enter}");
    await expanded("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // React Aria gives focus back to the (?) on the next frame; a key sent before that reaches the body, not the button.
    await waitFor(() => expect(document.activeElement).toBe(tip));

    await user.keyboard(" ");
    await expanded("true");
  });

  it("closes on Esc and returns focus to the (?)", async () => {
    const user = userEvent.setup();
    render(<TextField label="Name" help="Shown in lists." />);
    const tip = screen.getByRole("button", { name: "Help: Name" });
    await user.click(tip);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    // React Aria restores focus on the next frame.
    await waitFor(() => expect(document.activeElement).toBe(tip));
  });

  it("closes on an outside click, and stays open when the pointer only moves away", async () => {
    const user = userEvent.setup();
    render(
      <>
        <TextField label="Name" help="Shown in lists." />
        <p>Elsewhere</p>
      </>,
    );
    await user.click(screen.getByRole("button", { name: "Help: Name" }));
    await user.hover(screen.getByText("Elsewhere"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    await user.click(screen.getByText("Elsewhere"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("scrolls long text inside a popover limited to the viewport width", async () => {
    const user = userEvent.setup();
    render(<TextField label="Name" help={"long ".repeat(60)} />);
    await user.click(screen.getByRole("button", { name: "Help: Name" }));
    const popover = screen.getByRole("dialog").parentElement!;
    expect(popover.className).toContain("max-w-[min(20rem,calc(100vw-1rem))]");
    expect(popover.className).toContain("overflow-auto");
  });

  it("opens help, not the list, from inside a Select, and the Select still opens its list", async () => {
    const user = userEvent.setup();
    render(<Select label="Kind" items={items} help="Who it is for." />);
    await user.click(screen.getByRole("button", { name: "Help: Kind" }));
    expect(screen.getByRole("dialog", { name: "Help: Kind" })).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{Escape}");

    // The Select trigger is the other button; its name is the label plus the shown value.
    const trigger = screen.getAllByRole("button").find((b) => b.getAttribute("aria-haspopup") === "listbox")!;
    expect(trigger).not.toBe(screen.getByRole("button", { name: "Help: Kind" }));
    await user.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Help: Kind" })).toBeNull();
    await user.click(screen.getByRole("option", { name: "Beta" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("renders no (?) when HelpContext is false, and the same markup as without a help prop", () => {
    const withoutHelp = render(
      <>
        <TextField label="Name" />
        <Select label="Kind" items={items} />
        <Checkbox>Admin</Checkbox>
        <Switch>Dark</Switch>
        <Panel title="Panel">x</Panel>
        <PageHeader title="Page" />
      </>,
    );
    const plain = withoutHelp.container.innerHTML;
    withoutHelp.unmount();
    const hidden = render(
      <HelpContext value={false}>
        <TextField label="Name" help="a" />
        <Select label="Kind" items={items} help="a" />
        <Checkbox help="a">Admin</Checkbox>
        <Switch help="a">Dark</Switch>
        <Panel title="Panel" help="a">
          x
        </Panel>
        <PageHeader title="Page" help="a" />
      </HelpContext>,
    );
    expect(screen.queryByRole("button", { name: /^Help:/ })).toBeNull();
    // React Aria ids differ between renders; compare the structure without them.
    const strip = (html: string) => html.replace(/ (id|for|aria-labelledby|aria-describedby|aria-controls)="[^"]*"/g, "");
    expect(strip(hidden.container.innerHTML)).toBe(strip(plain));
  });

  it("renders nothing for help={false}", () => {
    render(
      <>
        <TextField label="Name" help={false} />
        <Checkbox help={false}>Admin</Checkbox>
        <Panel title="Panel" help={false}>
          x
        </Panel>
        <PageHeader title="Page" help={false} />
      </>,
    );
    expect(screen.queryByRole("button", { name: /^Help:/ })).toBeNull();
  });

  it("keeps the (?) of a Checkbox and Switch outside their label", () => {
    render(
      <>
        <Checkbox help="Grants all rights.">Admin</Checkbox>
        <Switch help="Hides the icons." helpSubject="Show help icons">
          Show help icons (?)
        </Switch>
      </>,
    );
    const admin = screen.getByRole("button", { name: "Help: Admin" });
    const sw = screen.getByRole("button", { name: "Help: Show help icons" });
    expect(admin.closest("label")).toBeNull();
    expect(sw.closest("label")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Admin" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Show help icons (?)" })).toBeTruthy();
  });

  it("puts the (?) after the page title and the panel title, outside the headings", () => {
    render(
      <>
        <PageHeader title="Projects" help="Your projects." />
        <Panel title="Quarantine" help="Parks flaky cases.">
          x
        </Panel>
      </>,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Projects" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Quarantine" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Help: Projects" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Help: Quarantine" })).toBeTruthy();
  });

  it("uses helpSubject for a Panel whose title is not a string", () => {
    render(
      <Panel title={<span>Tracker</span>} helpSubject="Issue tracker" help="Files bugs.">
        x
      </Panel>,
    );
    expect(screen.getByRole("button", { name: "Help: Issue tracker" })).toBeTruthy();
  });

  it("works standalone and uses only the house tokens", async () => {
    const user = userEvent.setup();
    render(<HelpTip subject="Thing">{"Plain text, never <b>HTML</b>."}</HelpTip>);
    await user.click(screen.getByRole("button", { name: "Help: Thing" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toBe("Plain text, never <b>HTML</b>.");
    expect(dialog.className).toContain("text-fg");
    expect(dialog.parentElement!.className).toContain("bg-surface");
  });
});
