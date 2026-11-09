import { createContext, useContext, useEffect, type ReactNode } from "react";
import { ApiError, AUTH_EVENT } from "./api";
import { accountsApi, type Me, type Permission, type User } from "./api-accounts";
import { useResource } from "./hooks";

interface MeContextValue {
  me: Me | undefined;
  /** Signed-in account on a hosted instance; null on a local one. */
  user: User | null;
  hosted: boolean;
  /** The desktop app's manual browser exists here; false until /me answers, in a plain browser and on a hosted instance. */
  manualBrowser: boolean;
  /** Always true on a local instance; the server enforces it either way. */
  can: (projectId: string | null, permission: Permission) => boolean;
  /** No session on a hosted instance: show the sign-in screen. */
  signIn: boolean;
  loading: boolean;
  /** /me failed for a reason other than a missing session; there is no earlier answer to fall back on. */
  error: unknown;
  reload: () => void;
}

const MeContext = createContext<MeContextValue | null>(null);

/** Who is signed in, read once at start and again whenever a call says the session ended or the password must change. */
export function MeProvider({ children }: { children: ReactNode }) {
  const me = useResource(accountsApi.me, "me");
  useEffect(() => {
    addEventListener(AUTH_EVENT, me.reload);
    return () => removeEventListener(AUTH_EVENT, me.reload);
  }, [me.reload]);
  const data = me.data;
  const hosted = data?.mode === "hosted";
  const can = (projectId: string | null, permission: Permission) => !hosted || Boolean(projectId && data.projects[projectId]?.includes(permission));
  const signIn = me.error instanceof ApiError && me.error.message === "login-required";
  return (
    <MeContext.Provider value={{ me: data, user: hosted ? data.user : null, hosted, manualBrowser: data?.manualBrowser === true, can, signIn, loading: me.loading, error: data || signIn ? undefined : me.error, reload: me.reload }}>{children}</MeContext.Provider>
  );
}

export function useMe() {
  const value = useContext(MeContext);
  if (!value) throw new Error("useMe outside MeProvider");
  return value;
}
