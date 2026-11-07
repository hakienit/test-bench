import { useEffect, useRef } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Button, ScrollArea, SectionLabel, TextField } from "@test-bench/ui";
import type { Step } from "../api-testing";

export interface StepRow {
  /** Stable key while rows move; never sent. */
  id: number;
  action: string;
  data: string;
  expected: string;
}

let counter = 0;
export const newRow = (step?: Pick<Step, "action" | "data" | "expected">): StepRow => ({
  id: ++counter,
  action: step?.action ?? "",
  data: step?.data ?? "",
  expected: step?.expected ?? "",
});
export const rowIncomplete = (row: StepRow) => !row.action.trim() || !row.expected.trim();

/** A titled read-only list of lines (preconditions, test data, postconditions); renders nothing when empty. */
export function LineBlock({ title, lines }: { title: string; lines?: string[] }) {
  // A server older than template v2 sends no list at all.
  if (!lines?.length) return null;
  return (
    <div className="text-xs">
      <SectionLabel>{title}</SectionLabel>
      <ul className="mt-1 list-disc pl-4 [overflow-wrap:anywhere]">
        {lines.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The editable steps of a case: number, Action, Test data, Expected. The number is the row's position and follows
 * every move, add and remove at once. `showErrors` marks rows with an empty Action or Expected.
 */
export function StepTable({ rows, onChange, showErrors, error }: { rows: StepRow[]; onChange: (rows: StepRow[]) => void; showErrors: boolean; error?: string }) {
  const root = useRef<HTMLFieldSetElement>(null);
  // A moved row is a new DOM position, so give focus back to the button that was pressed (or its twin at the end of the list).
  const refocus = useRef<{ id: number; move: "up" | "down" } | "add" | null>(null);
  useEffect(() => {
    const target = refocus.current;
    refocus.current = null;
    if (!target || !root.current) return;
    if (target === "add") return void root.current.querySelector<HTMLElement>("[data-add-step]")?.focus();
    const row = root.current.querySelector(`[data-step="${target.id}"]`);
    const first = row?.querySelector<HTMLButtonElement>(`[data-move="${target.move}"]`);
    (first && !first.disabled ? first : row?.querySelector<HTMLButtonElement>(`[data-move="${target.move === "up" ? "down" : "up"}"]`))?.focus();
  });

  const edit = (id: number, patch: Partial<StepRow>) => onChange(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  const move = (index: number, by: -1 | 1) => {
    const next = [...rows];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    refocus.current = { id: rows[index]!.id, move: by === -1 ? "up" : "down" };
    onChange(next);
  };

  return (
    <fieldset ref={root} name="steps" className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1.5 text-xs font-semibold text-fg">Steps</legend>
      <p id="steps-hint" className="text-xs text-fg-muted">One action and one observable expected result per step. Step numbers follow the order. Do not type passwords or tokens in test data.</p>
      <ScrollArea label="Case steps">
        <table aria-label="Steps" aria-describedby="steps-hint" className="w-full min-w-[34rem] border-separate border-spacing-0 text-xs">
          <thead>
            <tr className="text-left text-fg-muted">
              <th scope="col" className="w-9 border-b border-border px-1.5 py-1.5 font-bold">
                No.
              </th>
              {["Action", "Test data", "Expected"].map((label) => (
                <th key={label} scope="col" className="border-b border-border px-1.5 py-1.5 font-bold">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const number = index + 1;
              const bad = showErrors && rowIncomplete(row);
              return (
                <tr key={row.id} data-step={row.id} className="align-top">
                  <td className="border-b border-border px-1.5 py-2">
                    <span className="block text-center font-bold text-fg tabular-nums">{number}</span>
                    <span className="mt-1 flex flex-col items-center gap-1">
                      <Button variant="ghost" size="icon-sm" data-move="up" aria-label={`Move step ${number} up`} isDisabled={index === 0} onPress={() => move(index, -1)}>
                        <ArrowUp aria-hidden="true" />
                      </Button>
                      <Button variant="ghost" size="icon-sm" data-move="down" aria-label={`Move step ${number} down`} isDisabled={index === rows.length - 1} onPress={() => move(index, 1)}>
                        <ArrowDown aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove step ${number}`}
                        onPress={() => {
                          refocus.current = "add";
                          onChange(rows.filter((item) => item.id !== row.id));
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                      </Button>
                    </span>
                  </td>
                  <td className="border-b border-border px-1.5 py-2">
                    <TextField
                      name="stepAction"
                      label={`Action, step ${number}`}
                      hideLabel
                      help={false}
                      value={row.action}
                      onChange={(action) => edit(row.id, { action })}
                      isInvalid={bad && !row.action.trim()}
                      errorMessage="Enter what the tester does."
                    />
                  </td>
                  <td className="border-b border-border px-1.5 py-2">
                    <TextField name="stepData" label={`Test data, step ${number}`} hideLabel help={false} value={row.data} onChange={(data) => edit(row.id, { data })} />
                  </td>
                  <td className="border-b border-border px-1.5 py-2">
                    <TextField
                      name="stepExpected"
                      label={`Expected, step ${number}`}
                      hideLabel
                      help={false}
                      value={row.expected}
                      onChange={(expected) => edit(row.id, { expected })}
                      isInvalid={bad && !row.expected.trim()}
                      errorMessage="Enter what should be observed."
                    />
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={4} className="px-1.5 py-3 text-fg-muted">
                  No steps yet. Add the first one.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </ScrollArea>
      <div>
        <Button variant="secondary" size="sm" data-add-step onPress={() => onChange([...rows, newRow()])}>
          <Plus aria-hidden="true" />
          Add step
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-danger-fg">
          {error}
        </p>
      )}
    </fieldset>
  );
}
