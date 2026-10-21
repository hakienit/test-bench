import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { ChoiceChips, CountChip, HistoryStrip, ResultBar, SegmentedControl, StatusIcon, type Outcome } from "./status";

const meta = { title: "Status" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const OUTCOMES: Outcome[] = ["passed", "failed", "flaky", "skipped", "queued", "running", "none"];

export const Outcomes: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-3 text-xs">
        {OUTCOMES.map((outcome) => (
          <span key={outcome} className="flex items-center gap-1.5">
            <StatusIcon outcome={outcome} /> {outcome}
          </span>
        ))}
      </div>
      <ResultBar className="w-72" total={96} passed={56} failed={2} flaky={4} label="56 passed, 2 failed, 4 flaky of 96" />
      <ResultBar className="w-72" size="lg" total={10} passed={7} failed={1} skipped={1} label="7 passed, 1 failed, 1 skipped of 10" />
      <HistoryStrip
        label="Last 10 runs"
        items={["passed", "passed", "failed", "passed", "flaky", "passed", "passed", "none", "failed", "passed"].map((status, index) => ({ id: String(index), status }))}
      />
    </div>
  ),
};

export const Filters: Story = {
  render: function Render() {
    const [view, setView] = useState("results");
    const [scope, setScope] = useState("auth");
    const [failed, setFailed] = useState(true);
    return (
      <div className="flex flex-col gap-4">
        <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-2">
          <CountChip tone="failed" label="Failed" count={5} selected={failed} onPress={() => setFailed(!failed)} />
          <CountChip tone="flaky" label="Flaky" count={3} />
          <CountChip tone="passed" label="Passed" count={84} />
          <CountChip tone="none" label="No result" count={9} />
        </div>
        <SegmentedControl
          label="Run views"
          value={view}
          onChange={setView}
          items={[
            { id: "overview", label: "Overview" },
            { id: "results", label: "Results" },
            { id: "errors", label: "Errors 5" },
            { id: "log", label: "Log" },
          ]}
        />
        <ChoiceChips
          label="Scope"
          value={scope}
          onChange={setScope}
          items={[
            { id: "auth", label: "Authentication" },
            { id: "leave", label: "Leave" },
            { id: "all", label: "All modules" },
          ]}
        />
      </div>
    );
  },
};
