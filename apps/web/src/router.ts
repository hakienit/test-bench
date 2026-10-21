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

export function useLocation() {
  const [current, setCurrent] = useState(readLocation);
  useEffect(() => {
    const onHash = () => setCurrent(readLocation());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  return current;
}
