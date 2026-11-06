import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Loads data once per key and on `reload()`; ignores answers that arrive after the key changed.
 * `loading` is true for the first load, after a key change, or when a reload has no data to keep;
 * a reload with data on screen sets `refreshing` instead, so polled views do not flash "Loading".
 */
export function useResource<T>(load: () => Promise<T>, key: string) {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean; refreshing: boolean }>({ loading: true, refreshing: false });
  const [version, setVersion] = useState(0);
  const loadedKey = useRef<string>(undefined);
  useEffect(() => {
    let current = true;
    const sameKey = loadedKey.current === key;
    loadedKey.current = key;
    setState((previous) => (sameKey && previous.data !== undefined ? { ...previous, refreshing: true } : { ...previous, loading: true }));
    load().then(
      (data) => current && setState({ data, loading: false, refreshing: false }),
      // Keep the last data so a failed refresh does not blank the page.
      (error) => current && setState((previous) => ({ data: previous.data, error, loading: false, refreshing: false })),
    );
    return () => {
      current = false;
    };
    // `load` is recreated on every render; `key` names what it loads.
  }, [key, version]);
  const reload = useCallback(() => setVersion((value) => value + 1), []);
  return { ...state, reload };
}
