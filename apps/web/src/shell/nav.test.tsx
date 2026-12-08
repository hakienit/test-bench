import { describe, expect, it } from "vitest";
import { readLocation } from "../router";
import { crumbs, navGroups } from "./nav";

// Criterion 19: sibling items must not share an icon ("Failing", "Never run", "Flaky" all used Star).
describe("sidebar icons", () => {
  const groups = navGroups(undefined);

  for (const group of groups)
    it(`no two items in ${group.label} share an icon`, () => {
      const seen = new Map<unknown, string>();
      for (const item of group.items) {
        expect(seen.get(item.icon), `${item.label} reuses the icon of ${seen.get(item.icon)}`).toBeUndefined();
        seen.set(item.icon, item.label);
      }
    });

  it("the three saved views have their own icons", () => {
    const views = groups.flatMap((g) => g.items).filter((i) => ["Failing", "Never run", "Flaky"].includes(i.label));
    expect(views).toHaveLength(3);
    expect(new Set(views.map((v) => v.icon)).size).toBe(3);
  });
});

describe("#/ai/generate", () => {
  it("has its own breadcrumb and no sidebar item claims it", () => {
    location.hash = "#/ai/generate?document=d1";
    const here = readLocation();
    expect(crumbs(here)).toEqual(["AI", "Generate cases"]);
    expect(navGroups(undefined).flatMap((g) => g.items).filter((item) => item.current(here))).toEqual([]);
    location.hash = "";
  });
});

describe("the current job in the sidebar", () => {
  const label = (status: string) => {
    const summary = { views: {}, currentJob: { id: "j1", title: "Job", status } } as unknown as Parameters<typeof navGroups>[0];
    return navGroups(summary).flatMap((g) => g.items).find((item) => item.label.startsWith("Job ·"))?.label;
  };

  it("names a queued, a running and a reviewed job by what it is", () => {
    expect(label("queued")).toBe("Job · queued");
    expect(label("running")).toBe("Job · running");
    expect(label("review")).toBe("Job · review gate");
  });
});
