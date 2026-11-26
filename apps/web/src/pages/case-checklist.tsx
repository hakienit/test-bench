import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { Badge, Checkbox } from "@test-bench/ui";
// The subpath only: the package root pulls in the database and Node modules.
import { CASE_RULES, RULE_BASIS, type RuleCase, ruleResults } from "@test-bench/core/case-rules";

export type { RuleCase };

/** How many of the computed rules (the ones with a Met or Not met verdict) the case meets. */
export function checklistCount(value: RuleCase) {
  const computed = ruleResults(value).filter(({ met }) => met !== null);
  return { met: computed.filter(({ met }) => met).length, total: computed.length };
}

/**
 * The 11 case authoring rules (TB-050). Computed rules show met or not met as text and icon; the others are
 * tick boxes for the author's own use: ticks are not stored and nothing here blocks a save, not even for Ready.
 */
export function CaseChecklist({ value }: { value: RuleCase }) {
  const { met, total } = checklistCount(value);
  const results = new Map(ruleResults(value).map(({ id, met }) => [id, met]));
  return (
    <details open className="text-sm">
      <summary data-checklist-summary className="cursor-pointer font-semibold text-fg">
        Case checklist ({met} of {total} checked rules met)
      </summary>
      <p className="mt-2 text-xs text-fg-muted">Advice only: it never stops you saving, not even as Ready, and ticks are not saved.</p>
      <ol aria-label="Case rules" className="mt-2 flex flex-col gap-1.5">
        {CASE_RULES.map((rule) => {
          const result = results.get(rule.id);
          return (
            <li key={rule.id} className="flex items-start gap-2 text-xs">
              <span className="w-5 shrink-0 text-right font-semibold tabular-nums text-fg-muted">{rule.id}.</span>
              <Badge className="shrink-0">
                <span aria-hidden="true">{rule.basis}</span>
                <span className="sr-only">Basis: {RULE_BASIS[rule.basis]}.</span>
              </Badge>
              {result === null || result === undefined ? (
                <Checkbox help={false} className="min-w-0 flex-1 items-start">
                  {rule.text}
                </Checkbox>
              ) : (
                <>
                  <span className="min-w-0 flex-1 break-words text-fg">{rule.text}</span>
                  <Badge tone={result ? "success" : "warning"} className="shrink-0">
                    {result ? <Check aria-hidden="true" /> : <X aria-hidden="true" />}
                    {result ? "Met" : "Not met"}
                  </Badge>
                </>
              )}
            </li>
          );
        })}
      </ol>
      <p className="mt-2 text-[11px] text-fg-muted">
        Basis: {Object.entries(RULE_BASIS).map(([mark, text]) => `${mark} ${text}`).join(" · ")}. Rules with a tick box are for you to judge.
      </p>
    </details>
  );
}

/**
 * The checklist inside an uncontrolled form: reads the form's fields on every edit, so computed rules follow what
 * is typed. `toCase` turns the field values (by name) into a case; it may use state of the parent, such as step rows.
 */
export function FormChecklist({ toCase, onCount }: { toCase: (values: Record<string, string>) => RuleCase; onCount?: (count: { met: number; total: number }) => void }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    const form = anchor.current?.closest("form");
    if (!form) return;
    const read = () => setValues(Object.fromEntries([...new FormData(form)].filter((entry): entry is [string, string] => typeof entry[1] === "string")));
    read();
    form.addEventListener("input", read);
    form.addEventListener("change", read);
    return () => (form.removeEventListener("input", read), form.removeEventListener("change", read));
  }, []);
  const value = toCase(values);
  const { met, total } = checklistCount(value);
  useEffect(() => onCount?.({ met, total }), [met, total]);
  return (
    <div ref={anchor}>
      <CaseChecklist value={value} />
    </div>
  );
}
