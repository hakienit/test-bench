import { type Artifact, MESSAGES, request } from "./api";

// The desktop app's manual browser (TB-053). Every route answers 404 unless the server was started by the desktop app.
export interface BrowserEvent {
  seq: number;
  kind: "window" | "download" | "origin";
  origin: string | null;
  at: string;
}

export interface BrowserState {
  open: boolean;
  cycleId: string | null;
  environment: { id: string; name: string; baseUrl: string } | null;
  /** Top-frame address; null before the first load. */
  url: string | null;
  loading: boolean;
  crashed: boolean;
  unresponsive: boolean;
  /** Chromium's name of the last failed load, such as ERR_CERT_AUTHORITY_INVALID. */
  loadError: string | null;
  /** The last 20 blocked attempts; `seq` rises for the server's life. */
  events: BrowserEvent[];
}

export type BrowserAction =
  | { action: "open"; cycleId: string; environmentId: string }
  | { action: "navigate"; url: string }
  | { action: "reload" | "reset" | "close" }
  | { action: "layout"; bounds: { x: number; y: number; width: number; height: number } | null };

export interface Capture {
  artifacts: Artifact[];
  notice: null | "evidence-cap" | "not-captured";
}

export const browserApi = {
  state: () => request<BrowserState>("GET", "/browser"),
  act: (body: BrowserAction) => request<BrowserState>("POST", "/browser", body),
  capture: (cycleId: string, caseId: string, step: number) => request<Capture>("POST", `/cycles/${cycleId}/items/${caseId}/capture`, { step }),
};

Object.assign(MESSAGES, {
  "browser-not-open": "The browser is not open. Choose an environment to open it.",
  "environment-not-allowed": "This environment does not allow the manual browser. Turn it on in the project's settings; a production environment cannot use it.",
});
