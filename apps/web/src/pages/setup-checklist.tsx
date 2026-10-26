import { useId, useState } from "react";
import { Badge, Button, ErrorBlock, LinkButton, Loading, Panel } from "@test-bench/ui";
import { api, errorMessage, type Environment, type Repository } from "../api";
import { accountsApi } from "../api-accounts";
import { testApi } from "../api-testing";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href } from "../router";

// Same shape as REPOSITORY_NAME in packages/runners/src/launcher.ts: a direct child of /data/repos.
// Keep both in step; the web app does not import the runners package.
const VM_REPOSITORY = /^\/data\/repos\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const REPOSITORY_TEXT =
  "Whoever operates the VM puts the checkout in /data/repos/<name>: a real folder directly under /data/repos, not a link, with a name of letters, digits, ., _ or -. They install its dependencies, and the Playwright browsers for Playwright suites, with the runner's prepare step (deploy/README.md, \"Running suites on a hosted instance\"). Then add the repository on the project's Repositories tab with that path. Test Bench cannot check that the folder exists on the VM: a run that ends with \"repository-not-allowed\" means it is missing or wrong.";

interface Step {
  title: string;
  text: string;
  done: boolean;
  link?: { label: string; href: string };
}

/**
 * Hosted admins only; the caller renders it only when `hosted && user?.admin`.
 * projectId: the selected project, or null when the instance has none.
 * suites: suite count from the Overview dashboard; undefined while it loads; pass 0 when projectId is null.
 */
export function SetupChecklist({ projectId, suites }: { projectId: string | null; suites: number | undefined }) {
  const { user } = useMe();
  const { projects } = useProject();
  const [open, setOpen] = useState(false);
  const listId = useId();
  // The project reads are skipped without a project: the loader resolves at once and sends no request.
  const users = useResource(() => accountsApi.users(), "setup:users");
  const repositories = useResource(() => (projectId ? api.repositories(projectId) : Promise.resolve<Repository[]>([])), "setup:repositories:" + projectId);
  const environments = useResource(() => (projectId ? api.environments(projectId) : Promise.resolve<Environment[]>([])), "setup:environments:" + projectId);
  const tokens = useResource(() => (projectId ? testApi.ingestTokens(projectId) : Promise.resolve([])), "setup:tokens:" + projectId);

  const resources = [users, repositories, environments, tokens];
  // First load only: a reload keeps the last answer, so the panel never flashes open and then collapses.
  const loading = !projects || suites === undefined || resources.some((resource) => resource.data === undefined && resource.error === undefined);
  const failed = resources.filter((resource) => resource.error !== undefined);

  const scoped = (label: string, tab: string) => (projectId ? { label, href: href("projects/" + projectId, { tab }) } : undefined);
  const lacksProject = projectId ? "" : " Create a project first.";
  const steps: Step[] = [
    {
      title: "Add accounts and roles",
      text: "Add the people who test on Settings. Internal accounts get a role per project; external accounts are Viewers with an end date.",
      done: Boolean(users.data?.some((account) => account.id !== user?.id)),
      link: { label: "Open Settings", href: href("settings") },
    },
    {
      title: "Create a project",
      text: "Create a project for the application under test.",
      done: Boolean(projects?.length),
      link: { label: "Go to Projects", href: href("projects") },
    },
    {
      title: "Put the repository on the VM",
      text: REPOSITORY_TEXT + lacksProject,
      done: Boolean(repositories.data?.some((repository) => VM_REPOSITORY.test(repository.location))),
      link: scoped("Open Repositories", "repositories"),
    },
    {
      title: "Add an environment",
      text: "Add the base URL your suites test against." + lacksProject,
      done: Boolean(environments.data?.length),
      link: scoped("Open Environments", "environments"),
    },
    {
      title: "Add a suite",
      text: "Add a suite on Run suites: its repository, test tool and command." + lacksProject,
      done: Boolean(suites),
      link: projectId ? { label: "Open Run suites", href: href("run") } : undefined,
    },
    {
      title: "Create a CI upload token",
      text: "Let a pipeline send its test results to this project; the Integrations tab shows how." + lacksProject,
      done: Boolean(tokens.data?.length),
      link: scoped("Open Integrations", "integrations"),
    },
  ];
  const count = steps.filter((step) => step.done).length;
  const allDone = !loading && count === steps.length;

  return (
    <Panel
      title="Set up this instance"
      aside={
        loading ? undefined : (
          <span className="flex items-center gap-3">
            {count} of {steps.length} done
            {allDone && (
              <Button variant="ghost" size="sm" aria-expanded={open} aria-controls={listId} onPress={() => setOpen(!open)}>
                {open ? "Hide steps" : "Show steps"}
              </Button>
            )}
          </span>
        )
      }
    >
      <div id={listId} className="flex flex-col gap-3">
        {loading ? (
          <Loading inset />
        ) : (
          <>
            {failed.length > 0 && (
              <ErrorBlock onRetry={() => failed.forEach((resource) => resource.reload())}>{errorMessage(failed[0]!.error)}</ErrorBlock>
            )}
            {allDone && !open ? (
              <p className="text-[13px] text-fg-muted">Every step is done.</p>
            ) : (
              <ol className="flex flex-col">
                {steps.map((step) => (
                  <li key={step.title} className="flex flex-wrap items-start gap-x-3 gap-y-2 border-t border-border py-3 first:border-t-0 first:pt-0">
                    <Badge tone={step.done ? "success" : "neutral"}>{step.done ? "Done" : "To do"}</Badge>
                    <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5 text-[13px]">
                      <strong className="font-bold text-heading">{step.title}</strong>
                      <span className="text-fg-muted [overflow-wrap:anywhere]">{step.text}</span>
                    </div>
                    {step.link && (
                      <LinkButton variant="secondary" size="sm" href={step.link.href}>
                        {step.link.label}
                      </LinkButton>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}
