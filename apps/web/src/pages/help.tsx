import { useState } from "react";
import { Button, LinkButton, Loading, PageHeader, Panel, SectionLabel } from "@test-bench/ui";
import { aiHelp, glossaryFor, resetGuidance, stepText, stepTitle, useGuideContext, useGuidanceAccount, visibleSteps } from "../guidance";
import { guide } from "../guidance-texts";
import { useProject } from "../project-context";
import { href } from "../router";
import { GLOBAL, KeyList, pageKeys } from "../shell/shortcuts";
import { TrySampleButton } from "./setup-checklist";

const link = "rounded-md font-bold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus";

// The pages whose own keys Help lists; the data is the one the shortcut sheet reads.
const PAGES = [["runs", "x"], ["manual", "x"], ["cases"], ["run"]].map((path) => pageKeys({ path, query: new URLSearchParams() }));

/** `#/help`: order of work, the app's words, keys, AI, the sample project and a reset. Every sentence is filtered like the checklist. */
export function HelpPage() {
  const ctx = useGuideContext();
  const { projects, loading } = useProject();
  const [reset, setReset] = useState(false);
  useGuidanceAccount();
  // `can` in the selected project is known only once the project list is: until then the steps would flicker.
  const ready = projects !== undefined || !loading;
  const steps = visibleSteps(ctx);
  const ai = aiHelp(ctx);
  const words = glossaryFor(ctx);
  // One-line how-tos for what a first-time user trips over; internal accounts only (they name trackers and evidence).
  const tips = ctx.external ? [] : [ctx.can("defects.write") && "help.tip.defect", ctx.can("cases.write") && "help.tip.link", "help.tip.trace"].filter((key): key is string => Boolean(key));

  return (
    <>
      <PageHeader title={guide("help.title")} help={false} />

      <Panel title={guide("help.order.title")}>
        <p className="text-[13px] text-fg-muted">{guide("help.order.intro")}</p>
        {!ready ? (
          <Loading label={guide("help.order.wait")} />
        ) : steps.length === 0 ? (
          <p className="text-[13px] text-fg-muted">{guide("help.order.none")}</p>
        ) : (
          <ol className="flex flex-col">
            {steps.map((step) => {
              const to = step.link(ctx);
              return (
                <li key={step.id} className="flex flex-wrap items-start gap-x-3 gap-y-2 border-t border-border py-3 first:border-t-0 first:pt-0">
                  <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5 text-[13px]">
                    <strong className="font-bold text-heading">{stepTitle(step.id)}</strong>
                    <span className="text-fg-muted [overflow-wrap:anywhere]">{stepText(step.id, ctx)}</span>
                  </div>
                  {to && (
                    <LinkButton variant="secondary" size="sm" href={to.href}>
                      {to.label}
                    </LinkButton>
                  )}
                </li>
              );
            })}
          </ol>
        )}
        {ready && tips.length > 0 && (
          <div className="flex flex-col gap-1.5 text-[13px] text-fg-muted">
            {tips.map((key) => (
              <p key={key}>{guide(key)}</p>
            ))}
          </div>
        )}
      </Panel>

      <Panel title={guide("help.words.title")}>
        {!ready && <Loading label={guide("help.order.wait")} />}
        <dl className="flex flex-col gap-3 text-[13px]">
          {(ready ? words : []).map((entry) => (
            <div key={entry.term} className="flex flex-col gap-0.5">
              <dt className="font-bold text-heading">{entry.term}</dt>
              <dd className="text-fg-muted [overflow-wrap:anywhere]">
                {entry.text}{" "}
                <span className="whitespace-nowrap">
                  {guide("help.words.where")}{" "}
                  <a href={entry.where.href} className={link}>
                    {entry.where.label}
                  </a>
                </span>
              </dd>
            </div>
          ))}
        </dl>
      </Panel>

      <Panel title={guide("help.keys.title")}>
        <p className="text-[13px] text-fg-muted">{guide("help.keys.intro")}</p>
        <section className="flex flex-col gap-2">
          <SectionLabel>{guide("help.keys.everywhere")}</SectionLabel>
          <KeyList keys={GLOBAL} />
        </section>
        {PAGES.map(
          (page) =>
            page && (
              <section key={page.title} className="flex flex-col gap-2">
                <SectionLabel>{page.title}</SectionLabel>
                <KeyList keys={page.keys} />
              </section>
            ),
        )}
      </Panel>

      {ready && ai && (
        <Panel title={guide("help.ai.title")}>
          <p className="text-[13px] text-fg-muted">{ai.text}</p>
          {ai.link && (
            <div>
              <LinkButton variant="secondary" size="sm" href={href("ai/new")}>
                {guide("help.ai.link")}
              </LinkButton>
            </div>
          )}
        </Panel>
      )}

      {!ctx.hosted && (
        <Panel title={guide("help.sample.title")}>
          <p className="text-[13px] text-fg-muted">{guide("help.sample.text")}</p>
          <TrySampleButton />
        </Panel>
      )}

      <Panel title={guide("help.reset.title")}>
        <p className="text-[13px] text-fg-muted">{guide("help.reset.text")}</p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            onPress={() => {
              resetGuidance();
              setReset(true);
            }}
          >
            {guide("help.reset.button")}
          </Button>
          <p role="status" className="text-[13px] text-fg-muted">
            {reset ? guide("help.reset.done") : ""}
          </p>
        </div>
      </Panel>
    </>
  );
}
