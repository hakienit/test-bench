import { describe, expect, it } from "vitest";
import type { Artifact } from "../api";
import { groupBySteps, isImage, MAX_PICK, pasteName, pickFiles } from "./cycle-evidence";

const file = (name: string) => new File(["x"], name);
const artifact = (id: string, step: number | null) => ({ id, step }) as Artifact;

describe("TB-051c evidence logic", () => {
  it("a paste is named paste.<ext> by its type, png when unknown", () => {
    expect(pasteName("image/png")).toBe("paste.png");
    expect(pasteName("image/jpeg")).toBe("paste.jpg");
    expect(pasteName("")).toBe("paste.png");
  });

  it("takes 1 to 5 files and refuses more as a whole", () => {
    const five = Array.from({ length: MAX_PICK }, (_, at) => file(`f${at}.png`));
    expect(pickFiles(five)).toEqual({ files: five });
    expect(pickFiles([...five, file("six.png")])).toEqual({ files: [], error: "too-many-picked" });
  });

  it("shows only stored images inline", () => {
    expect(isImage("image/png")).toBe(true);
    expect(isImage("image/svg+xml")).toBe(false);
    expect(isImage("application/pdf")).toBe(false);
    expect(isImage("text/plain; charset=utf-8")).toBe(false);
  });

  it("groups the server's order into runs of one step, the whole case last", () => {
    const groups = groupBySteps([artifact("a", 1), artifact("b", 1), artifact("c", 3), artifact("d", null)]);
    expect(groups.map((group) => [group.step, group.items.map((item) => item.id)])).toEqual([
      [1, ["a", "b"]],
      [3, ["c"]],
      [null, ["d"]],
    ]);
    expect(groupBySteps([])).toEqual([]);
  });
});
