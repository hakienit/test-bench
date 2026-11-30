import { useState } from "react";
import { Button, Dialog, LinkButton, Loading, Select } from "@test-bench/ui";
import { flowError, type FlowTransition, flowsApi } from "../api-flows";
import type { Step } from "../api-testing";
import { LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { href } from "../router";

const NONE = "none";
const describe = (t: FlowTransition) => `${t.from} -> ${t.action} -> ${t.to} (${t.kind})`;

/** Map a case's steps to the transitions of one flow (TB-061b). Nothing is requested until it is open; the case does not change. */
export function CaseFlowLink({ caseId, version, projectId, steps, isOpen, onOpenChange, onChanged }: { caseId: string; version: number; projectId: string; steps: Step[]; isOpen: boolean; onOpenChange: (open: boolean) => void; onChanged: () => void }) {
  return isOpen ? <Mapping caseId={caseId} version={version} projectId={projectId} steps={steps} onOpenChange={onOpenChange} onChanged={onChanged} /> : null;
}

function Mapping({ caseId, version, projectId, steps, onOpenChange, onChanged }: { caseId: string; version: number; projectId: string; steps: Step[]; onOpenChange: (open: boolean) => void; onChanged: () => void }) {
  const { hosted } = useMe();
  const current = useResource(() => flowsApi.link(caseId), "case-link-" + caseId);
  const flows = useResource(() => flowsApi.list(projectId), "flow-list-" + projectId);
  const [pick, setPick] = useState<string>();
  // The transition chosen per step number; null until the person changes something, so the saved mapping shows.
  const [edits, setEdits] = useState<Record<number, string> | null>(null);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const link = current.data?.link ?? null;
  const flowId = pick ?? link?.flowId;
  const flow = useResource(() => (flowId ? flowsApi.get(flowId) : Promise.resolve(undefined)), "flow-" + flowId);
  const loaded = flow.data && flow.data.id === flowId ? flow.data : undefined;
  const chosen = edits ?? (flowId === link?.flowId ? Object.fromEntries((link?.steps ?? []).map((entry) => [entry.step, entry.transitionId])) : {});

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(undefined);
    try {
      await action();
      onChanged();
      onOpenChange(false);
    } catch (error) {
      setFailure(flowError(error, hosted));
      setBusy(false);
    }
  };
  const save = () =>
    run(() =>
      flowsApi.setLink(
        caseId,
        flowId!,
        // Only transitions the flow still has: a mapping that names a removed one can be saved again without it.
        steps.flatMap((step) => (chosen[step.number] && chosen[step.number] !== NONE && known.has(chosen[step.number]!) ? [{ step: step.number, transitionId: chosen[step.number]! }] : [])),
        version,
      ),
    );

  const retry = () => (current.reload(), flows.reload(), flow.reload());
  const items = [{ id: NONE, label: "Not mapped" }, ...(loaded?.transitions ?? []).map((t) => ({ id: t.id, label: describe(t) }))];
  const known = new Set(items.map((item) => item.id));

  return (
    <Dialog
      title="Map steps to a flow"
      size="wide"
      isOpen
      onOpenChange={onOpenChange}
      footer={
        <>
          <Button variant="secondary" onPress={() => onOpenChange(false)}>
            Cancel
          </Button>
          {link && (
            <Button variant="secondary" isDisabled={busy} onPress={() => void run(() => flowsApi.clearLink(caseId))}>
              Remove mapping
            </Button>
          )}
          <Button isDisabled={busy || !loaded} onPress={() => void save()}>
            Save mapping
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p>{helpText("flows.mapping")}</p>
        <LoadState
          loading={current.loading || flows.loading}
          error={current.error ?? flows.error ?? flow.error}
          onRetry={retry}
          empty={!current.data || !flows.data}
          emptyText="Nothing to show."
        >
          {flows.data?.length === 0 ? (
            <p>
              This project has no flows yet. Create one on the Flows page, then map this case's steps.{" "}
              <LinkButton size="sm" variant="secondary" href={href("flows/new")}>
                New flow
              </LinkButton>
            </p>
          ) : (
            <>
              <Select
                label="Flow"
                help={false}
                placeholder="Choose a flow"
                items={(flows.data ?? []).map((item) => ({ id: item.id, label: item.name }))}
                selectedKey={flowId ?? null}
                onSelectionChange={(key) => {
                  setPick(String(key));
                  // Back to the saved mapping when the linked flow is chosen again, else a clean slate.
                  setEdits(String(key) === link?.flowId ? null : {});
                }}
                className="w-80 max-w-full"
              />
              {flowId && !loaded && !flow.error && <Loading />}
              {loaded &&
                (steps.length ? (
                  <ul className="flex flex-col gap-3">
                    {steps.map((step) => (
                      <li key={step.number}>
                        <Select
                          label={`Step ${step.number}: ${step.action}`.trim()}
                          help={false}
                          items={items}
                          selectedKey={known.has(chosen[step.number] ?? NONE) ? (chosen[step.number] ?? NONE) : NONE}
                          onSelectionChange={(key) => setEdits({ ...chosen, [step.number]: String(key) })}
                        />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>This case has no steps to map.</p>
                ))}
            </>
          )}
        </LoadState>
        {/* Room for a refusal is always there, so the buttons do not jump. */}
        <div className="min-h-5">
          {failure && (
            <p role="alert" className="text-sm text-danger-fg">
              {failure}
            </p>
          )}
        </div>
      </div>
    </Dialog>
  );
}
