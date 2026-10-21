import { tmpdir } from "node:os";

const BASE_KEYS = ["PATH", "HOME", "TMPDIR"];
// Windows system and profile directories: without them Node children lose crypto and sockets,
// and browsers cannot be found. None of them carry credentials.
const WINDOWS_KEYS = [
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
];

/** The only variables a Test Bench process or child starts with; everything else is dropped. */
export function safeEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const environment: Record<string, string> = {};
  const keys = process.platform === "win32" ? [...BASE_KEYS, ...WINDOWS_KEYS] : BASE_KEYS;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) environment[key] = value;
  }
  if (!environment.TMPDIR) environment.TMPDIR = tmpdir();
  return environment;
}
