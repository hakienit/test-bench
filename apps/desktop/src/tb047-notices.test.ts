import assert from "node:assert/strict";
import test from "node:test";
import { badgeText, Burst, LINK, OS_TEXT, overlayBitmap, parseNotifications, shouldShow, UPDATE_TEXT, type NoticeKind } from "./notices.ts";

// TB-047 acceptance, the rules that need no Electron (ADR 0024), written from the contract of `notices.ts`: the pure decisions of
// the spec's feasibility list (criteria 1-4, 6-12, 20-22, 24-28). The flow with real windows is in e2e/notifications.spec.ts;
// each test names its criterion. No test here asserts elapsed time: `Burst` gets a fake clock.

const RUN = "runs/RUN-20261130T101010123Z-0A1B2C3D";
const UUID = "123e4567-e89b-12d3-a456-426614174000";
const JOB = "ai/jobs/" + UUID;
const PROJECT = "projects/" + UUID;
const OVERVIEW = "overview?project=" + UUID;
const ELIGIBLE: NoticeKind[] = ["run.passed", "run.failed", "run.error", "repository.cloned", "repository.failed", "ai.review", "ai.failed", "schedule.missed"];
const ALL: NoticeKind[] = [...ELIGIBLE, "share.conflict", "quarantine.expiring"];
const idle = { desktop: true, focused: false, stopping: false, lastId: 0 };
const created = (kind: NoticeKind, link: string | null = RUN, id = 1) => ({ id, kind, link });
const message = (extra: Record<string, unknown> = {}) => ({ type: "notifications", unread: 3, desktop: true, created: { id: 5, kind: "run.failed", link: RUN }, ...extra });

test("AC1: with the switch on and no window focused, each eligible kind is shown once, from a valid message", () => {
  for (const kind of ELIGIBLE) {
    const link = kind === "schedule.missed" ? OVERVIEW : RUN;
    const parsed = parseNotifications(message({ created: { id: 4, kind, link } }));
    assert.deepEqual(parsed?.created, { id: 4, kind, link }, kind);
    assert.equal(shouldShow(idle, parsed!.created), true, kind);
    assert.ok(OS_TEXT[kind], kind + " has its fixed text");
  }
});

test("AC2: a kind with no OS text (share.conflict, TB-083b quarantine.expiring) is never shown, and has no entry in the table", () => {
  assert.equal(OS_TEXT["share.conflict"], undefined);
  assert.equal(shouldShow(idle, created("share.conflict", PROJECT + "?tab=share")), false);
  assert.equal(OS_TEXT["quarantine.expiring"], undefined);
  assert.equal(LINK.test(PROJECT + "?tab=integrations"), false, "no link shape either: the kind is in-app only");
  const expiring = parseNotifications(message({ unread: 2, created: { id: 6, kind: "quarantine.expiring", link: PROJECT + "?tab=integrations" } }));
  assert.ok(expiring, "TB-083b AC35: the kind is known, so the message (and the badge count) is not dropped");
  assert.equal(expiring.unread, 2);
  assert.equal(expiring.created?.link, null, "a link outside the whitelist becomes null, harmlessly");
  assert.equal(shouldShow(idle, expiring.created), false, "with the switch on and no focus, still no OS notice");
  assert.deepEqual(Object.keys(OS_TEXT).sort(), [...ELIGIBLE].sort(), "the table holds exactly the eight eligible kinds");
});

test("AC4: with the switch off, nothing is shown", () => {
  for (const kind of ELIGIBLE) assert.equal(shouldShow({ ...idle, desktop: false }, created(kind)), false, kind);
});

test("AC10, AC11: a focused window (the dashboard, the Updates window or any other) suppresses the notice", () => {
  for (const kind of ELIGIBLE) assert.equal(shouldShow({ ...idle, focused: true }, created(kind)), false, kind);
});

test("AC12: while the app is stopping or installing, nothing is shown", () => {
  for (const kind of ELIGIBLE) assert.equal(shouldShow({ ...idle, stopping: true }, created(kind)), false, kind);
});

test("AC6: a message without created (the one right after ready, a read, a settings change) shows nothing", () => {
  assert.equal(shouldShow(idle, null), false);
  assert.equal(parseNotifications({ type: "notifications", unread: 7, desktop: true })?.created, null);
});

test("AC7: an id at or below the highest one handled is not shown; the next one is", () => {
  const at = { ...idle, lastId: 9 };
  assert.equal(shouldShow(at, created("run.failed", RUN, 9)), false, "the same id again");
  assert.equal(shouldShow(at, created("run.failed", RUN, 3)), false, "an older id");
  assert.equal(shouldShow(at, created("run.failed", RUN, 10)), true, "the next id");
  assert.equal(shouldShow({ ...idle, lastId: 0 }, created("run.failed", RUN, 1)), true, "the first id");
});

test("AC8, AC9: 10 events within 10 seconds give 3 single notices and one summary 'N more events in Test Bench.'", () => {
  let now = 0;
  const burst = new Burst(() => now);
  const steps: string[] = [];
  for (let event = 0; event < 10; event++) {
    steps.push(burst.add().show);
    now += 900; // the last event at 8.1 s
    assert.equal(burst.tick(), null, "no summary while the window is open (event " + event + ")");
  }
  assert.deepEqual(steps, ["single", "single", "single", "none", "none", "none", "none", "none", "none", "none"]);
  now = 9_999;
  assert.equal(burst.tick(), null, "one millisecond before the window closes");
  now = 10_000;
  assert.deepEqual(burst.tick(), { title: "Test Bench", body: "7 more events in Test Bench." });
  assert.equal(burst.tick(), null, "a summary is shown once");
  assert.equal(steps.filter((step) => step === "single").length + 1, 4, "at most 4 notices for 10 events");
});

test("AC8: a flood is still 3 singles and one summary that counts the rest", () => {
  let now = 0;
  const burst = new Burst(() => now);
  const shown = Array.from({ length: 100 }, () => burst.add().show).filter((show) => show === "single").length;
  assert.equal(shown, 3);
  now = 10_000;
  assert.equal(burst.tick()?.body, "97 more events in Test Bench.");
});

test("AC9: the summary says '1 more event' for one and 'N more events' for more", () => {
  for (const [extra, body] of [[1, "1 more event in Test Bench."], [2, "2 more events in Test Bench."]] as const) {
    let now = 0;
    const burst = new Burst(() => now);
    for (let event = 0; event < 3 + extra; event++) burst.add();
    now = 10_000;
    assert.deepEqual(burst.tick(), { title: "Test Bench", body });
  }
});

test("AC8: three events or fewer give no summary", () => {
  let now = 0;
  const burst = new Burst(() => now);
  assert.deepEqual([burst.add().show, burst.add().show, burst.add().show], ["single", "single", "single"]);
  now = 10_000;
  assert.equal(burst.tick(), null);
});

test("AC8: after a quiet window the burst is over, and the next event is shown singly again (3 more singles)", () => {
  let now = 0;
  const burst = new Burst(() => now);
  for (let event = 0; event < 10; event++) burst.add();
  now = 10_000;
  assert.ok(burst.tick(), "the summary of the first window");
  now = 20_000;
  assert.equal(burst.tick(), null, "the second window closes with no event: the burst ends");
  now = 25_000;
  assert.deepEqual([burst.add().show, burst.add().show, burst.add().show, burst.add().show], ["single", "single", "single", "none"]);
});

test("AC20, AC21: titles and bodies are the fixed table; no name, number, path or error text can be in them", () => {
  assert.deepEqual(OS_TEXT, {
    "run.passed": { title: "Run finished", body: "A run has finished." },
    "run.failed": { title: "Run failed", body: "A run has failed." },
    "run.error": { title: "Run failed", body: "A run has failed." },
    "ai.review": { title: "AI job finished", body: "An AI job has finished." },
    "ai.failed": { title: "AI job failed", body: "An AI job has failed." },
    "repository.cloned": { title: "Repository ready", body: "A repository clone or update has finished." },
    "repository.failed": { title: "Repository failed", body: "A repository clone or update has failed." },
    "schedule.missed": { title: "Scheduled run missed", body: "A scheduled run did not start." },
  });
  assert.deepEqual(UPDATE_TEXT, { title: "Update available", body: "A new version of Test Bench is available." });
  for (const text of [...Object.values(OS_TEXT), UPDATE_TEXT]) for (const part of [text!.title, text!.body]) assert.match(part, /^[A-Za-z ]+\.?$/, part);
});

test("AC21: a message that carries title, body, text or names changes nothing: only five fields are read", () => {
  const plain = parseNotifications(message());
  const rich = parseNotifications({
    ...message(),
    title: "Pwned",
    body: "secret project",
    text: "Checkout: 3 failed",
    projectName: "Confidential",
    created: { id: 5, kind: "run.failed", link: RUN, title: "Pwned", body: "secret project", text: "Checkout: 3 failed", projectName: "Confidential" },
  });
  assert.deepEqual(rich, plain);
  assert.deepEqual(rich, { unread: 3, desktop: true, created: { id: 5, kind: "run.failed", link: RUN } });
  assert.doesNotMatch(JSON.stringify(rich), /Pwned|secret|Confidential|Checkout/);
});

test("AC22: a link that is not a relative page of the dashboard gives no link and no notice and no navigation", () => {
  const bad = [
    "//host",
    "//host/runs/" + RUN,
    "https://host",
    "http://127.0.0.1:4319/" + RUN,
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "runs/../x",
    "../runs/RUN-20261130T101010123Z-0A1B2C3D",
    "/" + RUN,
    "\\\\host\\share",
    "#/" + RUN,
    RUN + " ",
    RUN + "\n",
    // The link goes into script source: quotes, backslash, template and tag characters, and line separators must never pass.
    RUN + '"',
    RUN + "'",
    RUN + "`",
    RUN + "\\",
    RUN + "${x}",
    RUN + " ",
    RUN + " ",
    RUN + " ",
    RUN + "</script>",
    JOB + '"',
    PROJECT + "?tab=share'",
    " " + RUN,
    RUN + "/extra",
    RUN + "?x=1",
    "runs/RUN-20261130T101010123Z-0a1b2c3d",
    "runs/RUN-20261130T101010123Z-0A1B2C3",
    "runs/",
    "ai/jobs/" + UUID.slice(1),
    "ai/jobs/" + UUID + "0",
    "ai/jobs/" + UUID.toUpperCase(),
    PROJECT + "?tab=other",
    PROJECT + "?tab=share&x=1",
    PROJECT + "?tab=",
    PROJECT + "/runs",
    "projects/..",
    // TB-078b: the Overview link has exactly one shape.
    "overview",
    "overview?project=x",
    "overview?project=",
    OVERVIEW + "&tab=share",
    "overview?tab=share&project=" + UUID,
    "#/" + OVERVIEW,
    "/" + OVERVIEW,
    OVERVIEW + " ",
    OVERVIEW + "\n",
    OVERVIEW + '"',
    OVERVIEW + "'",
    OVERVIEW + "`",
    OVERVIEW + "\\",
    OVERVIEW + "/",
    OVERVIEW.replace("overview", "Overview"),
    "overview?project=" + UUID.toUpperCase(),
    "overview?project=" + UUID + "0",
    "overview?project=" + UUID.slice(1),
    "overview?project=" + UUID + "#x",
    "overview/" + UUID,
    "//" + OVERVIEW,
    "",
  ];
  for (const link of bad) {
    assert.equal(LINK.test(link), false, JSON.stringify(link) + " is outside the whitelist");
    const parsed = parseNotifications(message({ created: { id: 5, kind: "run.failed", link } }));
    assert.equal(parsed?.created?.link, null, JSON.stringify(link));
    assert.equal(shouldShow(idle, parsed!.created), false, "no notice for " + JSON.stringify(link));
  }
  assert.equal(shouldShow(idle, created("run.failed", null)), false, "a null link");
  assert.equal(parseNotifications(message({ created: { id: 5, kind: "run.failed", link: 42 } }))?.created?.link, null, "a link that is not a string");
});

test("AC22: the whitelisted links are accepted as they are", () => {
  for (const link of [RUN, JOB, PROJECT, PROJECT + "?tab=repositories", PROJECT + "?tab=share", OVERVIEW]) {
    assert.equal(LINK.test(link), true, link);
    assert.equal(parseNotifications(message({ created: { id: 5, kind: "run.failed", link } }))?.created?.link, link);
  }
});

test("TB-078b AC30: a schedule.missed notice (with the real link of AC28) is parsed, shown when idle, and silent with the switch off or a focused window; the OS text names nothing", () => {
  const parsed = parseNotifications(message({ unread: 4, created: { id: 8, kind: "schedule.missed", link: OVERVIEW } }));
  assert.deepEqual(parsed, { unread: 4, desktop: true, created: { id: 8, kind: "schedule.missed", link: OVERVIEW } }, "not null: the message is accepted whole, so the badge count is kept");
  assert.equal(shouldShow(idle, parsed!.created), true);
  assert.equal(shouldShow({ ...idle, desktop: false }, parsed!.created), false, "desktop off");
  assert.equal(shouldShow({ ...idle, focused: true }, parsed!.created), false, "a focused window");
  assert.equal(shouldShow({ ...idle, stopping: true }, parsed!.created), false, "stopping");
  assert.deepEqual(OS_TEXT["schedule.missed"], { title: "Scheduled run missed", body: "A scheduled run did not start." });
  // With a link outside the whitelist the notice is dropped, but the message (and its badge count) still parses.
  const bad = parseNotifications(message({ unread: 4, created: { id: 9, kind: "schedule.missed", link: "overview?project=x" } }));
  assert.equal(bad?.unread, 4);
  assert.equal(shouldShow(idle, bad!.created), false);
});

test("AC5, AC22: a message that is not a valid notifications message is refused whole (null)", () => {
  const refused: unknown[] = [
    undefined,
    null,
    "notifications",
    7,
    [],
    {},
    { type: "ready", unread: 1, desktop: true },
    { type: "notifications", desktop: true },
    { type: "notifications", unread: 1 },
    message({ unread: -1 }),
    message({ unread: 1.5 }),
    message({ unread: "3" }),
    message({ unread: Number.NaN }),
    message({ unread: Infinity }),
    message({ unread: 2 ** 53 }),
    message({ desktop: "true" }),
    message({ desktop: 1 }),
    message({ desktop: undefined }),
    message({ created: { id: 0, kind: "run.failed", link: RUN } }),
    message({ created: { id: -1, kind: "run.failed", link: RUN } }),
    message({ created: { id: 1.5, kind: "run.failed", link: RUN } }),
    message({ created: { id: "5", kind: "run.failed", link: RUN } }),
    message({ created: { id: 2 ** 53, kind: "run.failed", link: RUN } }),
    message({ created: { id: 5, kind: "run.nope", link: RUN } }),
    message({ created: { id: 5, link: RUN } }),
    message({ created: "run.failed" }),
  ];
  for (const bad of refused) assert.equal(parseNotifications(bad), null, JSON.stringify(bad));
  assert.deepEqual(parseNotifications({ type: "notifications", unread: 0, desktop: false }), { unread: 0, desktop: false, created: null }, "zero and off are valid");
});

test("AC24, AC25, AC27: the badge text is empty for 0 (and so removes the badge), the count up to 99, '99+' above", () => {
  assert.equal(badgeText(0), "");
  assert.equal(badgeText(1), "1");
  assert.equal(badgeText(5), "5");
  assert.equal(badgeText(99), "99");
  assert.equal(badgeText(100), "99+");
  assert.equal(badgeText(100_000), "99+");
});

test("AC25: the overlay bitmap is 16 x 16 RGBA (1024 bytes) for every badge text, draws something, and differs between texts", () => {
  const drawn = ["1", "5", "42", "99", "99+"].map((text) => overlayBitmap(text));
  for (const bitmap of drawn) {
    assert.ok(Buffer.isBuffer(bitmap));
    assert.equal(bitmap.length, 1024);
    assert.ok(bitmap.some((byte) => byte !== 0), "something is drawn");
  }
  assert.equal(new Set(drawn.map((bitmap) => bitmap.toString("hex"))).size, drawn.length, "each text has its own picture");
  assert.deepEqual(overlayBitmap("5"), overlayBitmap("5"), "the same text, the same picture");
});

test("AC26: the badge text follows the count down to nothing, so reading the last entry removes the badge", () => {
  assert.deepEqual([3, 2, 1, 0].map(badgeText), ["3", "2", "1", ""]);
});

test("AC28: a message of any shape is parsed without throwing (the shell keeps running whatever the channel carries)", () => {
  assert.doesNotThrow(() => parseNotifications({ type: "notifications", unread: 0, desktop: true, created: Object.create(null) }));
  assert.doesNotThrow(() => parseNotifications(Object.create(null)));
});
