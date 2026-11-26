import { audit } from "./audit.ts";
import { createCase, createRequirement } from "./cases.ts";
import { createCycle } from "./cycles.ts";
import { type Db, getMeta, setMeta, transaction } from "./db.ts";
import { createEnvironment, createProject } from "./projects.ts";
import { ingestResults } from "./quality.ts";

// The sample project (TB-057, ADR 0054): demo data written by the ordinary create functions, marked by one meta key.
// No suite, repository, secret, file, process or network; the ordinary project delete removes all of it.

export const SAMPLE_KEY = "sample_project";

/** The sample project's id while that project exists; a stale id (project deleted) counts as none. */
export function sampleProjectId(db: Db): string | null {
  const id = getMeta(db, SAMPLE_KEY);
  return id && db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id) ? id : null;
}

const FILE = "tests/cart.test.mjs";
const passed = (caseId: string, title: string, durationMs: number) => ({
  caseId, title, file: FILE, status: "passed" as const, durationMs, retries: 0, flaky: false, errorCode: null, message: null,
});

/** Creates the sample project once; a second call answers the existing one. Synchronous, so two calls never both create. */
export function createSampleProject(db: Db): { id: string; created: boolean } {
  return transaction(db, () => {
    const existing = sampleProjectId(db);
    if (existing) return { id: existing, created: false };
    // LIKE ignores case, the unique name does not: the exact set below decides.
    const taken = new Set((db.prepare("SELECT name FROM projects WHERE name LIKE 'Sample project%'").all() as Array<{ name: string }>).map((row) => row.name));
    let name = "Sample project";
    for (let n = 2; taken.has(name); n++) name = `Sample project ${n}`;
    const { id } = createProject(db, { name, description: "Demo data from Try the sample project. Delete it like any project." });
    const environment = createEnvironment(db, id, { name: "staging", baseUrl: "https://shop.example.test", allowedOrigins: [] });
    createRequirement(db, id, { key: "FR-1", title: "Sign in" });
    createRequirement(db, id, { key: "FR-2", title: "Apply a coupon" });
    createRequirement(db, id, { key: "FR-3", title: "Check out" });
    const login = createCase(db, id, {
      key: "LOGIN-01",
      title: "Sign in with email and password",
      folder: "Shop",
      status: "ready",
      requirementKeys: ["FR-1"],
      steps: [
        { action: "Open the sign-in page", expected: "The email and password fields show" },
        { action: "Enter a registered email and its password, then press Sign in", expected: "The account page opens with the user's name" },
      ],
    });
    const coupon = createCase(db, id, {
      key: "COUPON-01",
      title: "Apply a valid coupon at checkout",
      folder: "Shop",
      status: "ready",
      requirementKeys: ["FR-2"],
      steps: [
        { action: "Add an item priced 40.00 to the cart and open checkout", expected: "The total reads 40.00" },
        { action: "Enter the coupon SAVE10 and press Apply", expected: "The coupon shows as applied" },
        { action: "Read the total", expected: "The total reads 36.00" },
      ],
    });
    createCycle(db, id, { name: "First manual round", environmentId: environment.id, caseIds: [login.id, coupon.id] });
    ingestResults(db, id, {
      label: "Sample run",
      suiteId: null,
      durationMs: 4200,
      results: [
        passed("CART-01", "adds an item to the cart", 410),
        passed("CART-02", "removes an item from the cart", 380),
        passed("CART-03", "updates the quantity of an item", 520),
        passed("CART-04", "keeps the cart after a page reload", 690),
        passed("CART-05", "refuses an expired coupon", 450),
        {
          caseId: "CART-06",
          title: "applies the coupon discount to the total",
          file: FILE,
          status: "failed",
          durationMs: 1750,
          retries: 0,
          flaky: false,
          errorCode: "assertion-failed",
          message: "AssertionError: expected total 36.00 after coupon SAVE10, received 40.00\n    at tests/cart.test.mjs:42:5",
        },
      ],
    });
    setMeta(db, SAMPLE_KEY, id);
    audit(db, "sample-project.create", id, { projectId: id });
    return { id, created: true };
  });
}
