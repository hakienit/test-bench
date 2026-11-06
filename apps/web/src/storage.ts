// Browser preferences (theme, project, shortcuts, help). A blocked localStorage must not crash the app:
// the value then lives in memory for this session only.
const memory = new Map<string, string>();

export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
}

export function writePref(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    if (value === null) memory.delete(key);
    else memory.set(key, value);
  }
}
