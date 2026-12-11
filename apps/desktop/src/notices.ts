// OS notifications and the unread badge (TB-047, ADR 0024): the policy, kept pure so it is tested without Electron.
// The server's message is untrusted input: five fields are read, the text is fixed here, and the link must match LINK.

export type NoticeKind = "run.passed" | "run.failed" | "run.error" | "repository.cloned" | "repository.failed" | "ai.review" | "ai.failed" | "share.conflict" | "schedule.missed" | "quarantine.expiring";

export interface NoticesMessage {
  unread: number;
  desktop: boolean;
  created: { id: number; kind: NoticeKind; link: string | null } | null;
}

const KINDS = new Set<string>(["run.passed", "run.failed", "run.error", "repository.cloned", "repository.failed", "ai.review", "ai.failed", "share.conflict", "schedule.missed", "quarantine.expiring"]);

/** The only targets a click may open, as `<origin>/#/<link>`: a run, an AI job, a project with a known tab, or a project's Overview. */
export const LINK = /^(runs\/RUN-[0-9TZ]+-[A-F0-9]{8}|ai\/jobs\/[0-9a-f-]{36}|projects\/[0-9a-f-]{36}(\?tab=(repositories|share))?|overview\?project=[0-9a-f-]{36})$/;

/** No names, paths, errors or AI text: the lock screen and a shared screen show these (criterion 20). share.conflict and quarantine.expiring stay in-app. */
export const OS_TEXT: Partial<Record<NoticeKind, { title: string; body: string }>> = {
  "run.passed": { title: "Run finished", body: "A run has finished." },
  "run.failed": { title: "Run failed", body: "A run has failed." },
  "run.error": { title: "Run failed", body: "A run has failed." },
  "ai.review": { title: "AI job finished", body: "An AI job has finished." },
  "ai.failed": { title: "AI job failed", body: "An AI job has failed." },
  "repository.cloned": { title: "Repository ready", body: "A repository clone or update has finished." },
  "repository.failed": { title: "Repository failed", body: "A repository clone or update has failed." },
  "schedule.missed": { title: "Scheduled run missed", body: "A scheduled run did not start." },
};

export const UPDATE_TEXT = { title: "Update available", body: "A new version of Test Bench is available." };

/** The message box after 7 days of failing automatic checks (ADR 0080): not an OS notice, so focus does not mute it. */
export const CHECKS_FAILING_BOX = {
  type: "warning", title: "Update checks keep failing",
  message: "Test Bench could not check for updates for 7 days.",
  detail: "Choose Check for Updates… to try now and see what failed.",
  buttons: ["Check for Updates…", "Later"], defaultId: 0, cancelId: 1,
} as const;

const count = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;

/**
 * null: not a valid `notifications` message (wrong type, unread not a safe integer >= 0, desktop not boolean, a bad
 * created id or an unknown kind). A link outside the whitelist becomes null; every other field is ignored.
 */
export function parseNotifications(message: unknown): NoticesMessage | null {
  const m = message as { type?: unknown; unread?: unknown; desktop?: unknown; created?: unknown } | null;
  if (typeof m !== "object" || m === null || m.type !== "notifications" || !count(m.unread, 0) || typeof m.desktop !== "boolean") return null;
  if (m.created === undefined) return { unread: m.unread, desktop: m.desktop, created: null };
  const c = m.created as { id?: unknown; kind?: unknown; link?: unknown } | null;
  if (typeof c !== "object" || c === null || !count(c.id, 1) || typeof c.kind !== "string" || !KINDS.has(c.kind)) return null;
  // typeof first: a one-element array would pass the test through its string form.
  const link = typeof c.link === "string" && LINK.test(c.link) ? c.link : null;
  return { unread: m.unread, desktop: m.desktop, created: { id: c.id, kind: c.kind as NoticeKind, link } };
}

/**
 * Decides one created event; false when desktop is off, a window is focused, the app is stopping, the id <= lastId,
 * the kind has no OS text, or the link is null.
 */
export function shouldShow(state: { desktop: boolean; focused: boolean; stopping: boolean; lastId: number }, created: NoticesMessage["created"]): boolean {
  return created !== null && state.desktop && !state.focused && !state.stopping && created.id > state.lastId && OS_TEXT[created.kind] !== undefined && created.link !== null;
}

export type BurstStep = { show: "single" } | { show: "none" };

const WINDOW_MS = 10_000;
const SINGLES = 3;

/**
 * The burst rule (TB-047 Q6): fixed 10 s windows from the first event. The first 3 events of a burst show singly, the
 * rest are counted, and each window that counted any gives one summary. A window that closes with no event ends the burst.
 */
export class Burst {
  private readonly now: () => number;
  /** Start of the current window; null: no burst. */
  private start: number | null = null;
  private events = 0;
  private counted = 0;
  private singles = 0;
  /** Counted in windows that closed, not yet summarised (a late tick still gives one summary). */
  private due = 0;

  constructor(now: () => number) {
    this.now = now;
  }

  private roll() {
    const now = this.now();
    while (this.start !== null && now >= this.start + WINDOW_MS) {
      this.due += this.counted;
      if (this.events === 0) this.start = null;
      else this.start += WINDOW_MS;
      this.events = this.counted = 0;
    }
  }

  /** Call per event that passed shouldShow. */
  add(): BurstStep {
    this.roll();
    if (this.start === null) {
      this.start = this.now();
      this.singles = 0;
    }
    this.events++;
    if (this.singles < SINGLES) {
      this.singles++;
      return { show: "single" };
    }
    this.counted++;
    return { show: "none" };
  }

  /**
   * Call on a 1 s timer (and in tests); returns the summary to show when a 10 s window that counted events closed:
   * "N more events in Test Bench.", "1 more event" for one.
   */
  tick(): { title: "Test Bench"; body: string } | null {
    this.roll();
    const n = this.due;
    this.due = 0;
    return n === 0 ? null : { title: "Test Bench", body: n === 1 ? "1 more event in Test Bench." : `${n} more events in Test Bench.` };
  }

  /** No burst open and no summary due: the caller's timer may stop. */
  get idle(): boolean {
    return this.start === null && this.due === 0;
  }
}

/** "" for 0, "N" up to 99, "99+" above. */
export function badgeText(unread: number): string {
  return unread <= 0 ? "" : unread > 99 ? "99+" : String(unread);
}

// 3x5 digits and "+", one row per number, the high bit on the left.
const FONT: Record<string, number[]> = {
  "0": [7, 5, 5, 5, 7], "1": [2, 6, 2, 2, 7], "2": [7, 1, 7, 4, 7], "3": [7, 1, 7, 1, 7], "4": [5, 5, 7, 1, 1],
  "5": [7, 4, 7, 1, 7], "6": [7, 4, 7, 5, 7], "7": [7, 1, 1, 1, 1], "8": [7, 5, 7, 5, 7], "9": [7, 5, 7, 1, 7], "+": [0, 2, 7, 2, 0],
};
const SIZE = 16;
// R equals B and alpha is 0 or 255, so the bytes mean the same in RGBA and BGRA and premultiplied or not: dark grey, white text.
const BACK = [0x40, 0x40, 0x40, 0xff];
const FORE = [0xff, 0xff, 0xff, 0xff];

/** 16x16 RGBA (1024 bytes) for nativeImage.createFromBitmap: a square with cut corners and the text in white. */
export function overlayBitmap(text: string): Buffer {
  const image = Buffer.alloc(SIZE * SIZE * 4);
  const paint = (x: number, y: number, colour: number[]) => image.set(colour, (y * SIZE + x) * 4);
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) paint(x, y, BACK);
  for (const [x, y] of [[0, 0], [15, 0], [0, 15], [15, 15]] as const) paint(x, y, [0, 0, 0, 0]);
  const glyphs = [...text].filter((char) => FONT[char]);
  // Two characters at double size are 14 px wide; three only fit at single size.
  const scale = glyphs.length > 0 && glyphs.length < 3 ? 2 : 1;
  const width = glyphs.length * 4 * scale - scale;
  const left = Math.floor((SIZE - width) / 2);
  const top = Math.floor((SIZE - 5 * scale) / 2);
  glyphs.forEach((char, index) =>
    FONT[char]!.forEach((row, y) => {
      for (let x = 0; x < 3; x++) {
        if (!(row & (4 >> x))) continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) paint(left + (index * 4 + x) * scale + dx, top + y * scale + dy, FORE);
      }
    }),
  );
  return image;
}
