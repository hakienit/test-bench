import { useEffect, useState } from "react";

export interface Location {
  /** `#/runs/RUN-1` gives ["runs", "RUN-1"]; the leading slash is optional so older `#runs` links still work. */
  path: string[];
  query: URLSearchParams;
}

export function readLocation(): Location {
  const [path = "", query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  };
  return { path: path.split("/").filter(Boolean).map(decode), query: new URLSearchParams(query) };
}

export function href(path: string, query?: Record<string, string | undefined>) {
  const search = new URLSearchParams(Object.entries(query ?? {}).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();
  return "#/" + path + (search ? "?" + search : "");
}

export function navigate(path: string, query?: Record<string, string | undefined>) {
  location.hash = href(path, query);
}

let leaveGuard: (() => boolean) | null = null;
/** A page with unsaved work sets a guard; it returns false to stay. Every hash change, link or `navigate` goes through it. */
export function setLeaveGuard(guard: (() => boolean) | null) {
  leaveGuard = guard;
}

export function useLocation() {
  const [current, setCurrent] = useState(readLocation);
  useEffect(() => {
    let shown = location.hash;
    const onHash = () => {
      if (location.hash !== shown && leaveGuard && !leaveGuard()) {
        // Declined: put the old address back; the page was never replaced.
        location.hash = shown;
        return;
      }
      shown = location.hash;
      setCurrent(readLocation());
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  return current;
}
