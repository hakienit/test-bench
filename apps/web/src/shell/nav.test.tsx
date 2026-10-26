import { describe, expect, it } from "vitest";
import { navGroups } from "./nav";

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
