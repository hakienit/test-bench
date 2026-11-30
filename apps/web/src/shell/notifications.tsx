import { useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { Badge, Button, Dialog, EmptyState, ErrorBlock, Loading, Switch } from "@test-bench/ui";
import { errorMessage } from "../api";
import { KIND_LABELS, NOTIFICATION_KINDS, type NotificationItem, type NotificationKind, notificationsApi } from "../api-notifications";
import { useResource } from "../hooks";
import { href } from "../router";
import { ago, usePolling } from "../run-ui";

/** The bell in the header (local mode only) and its drawer: the list, and the settings as a second view. */
export function NotificationBell() {
  const list = useResource(() => notificationsApi.list(), "notifications");
  // A failed poll keeps the last data, so the count stays.
  usePolling(true, list.reload, 5000);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"list" | "settings">("list");
  const items = list.data?.items ?? [];
  const unread = list.data?.unread ?? 0;

  // Live region: the first list only sets the highest id seen; later polls announce what is above it, reads announce nothing.
  const seen = useRef<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!list.data) return;
    const ids = (list.data.items ?? []).map((item) => item.id);
    const top = Math.max(0, ...ids);
    if (seen.current !== null) {
      const fresh = (list.data.items ?? []).filter((item) => item.id > seen.current!);
      if (fresh.length) {
        const text = fresh.length === 1 ? "New notification: " + fresh[0]!.text : fresh.length + " new notifications";
        // Empty the region first: the same text twice in a row is a DOM change only when it passes through "".
        clearTimeout(timer.current);
        setAnnouncement("");
        timer.current = setTimeout(() => setAnnouncement(text), 50);
      }
    }
    seen.current = Math.max(seen.current ?? 0, top);
  }, [list.data]);

  const close = (next: boolean) => {
    setOpen(next);
    if (!next) setView("list");
  };
  const wrapper = useRef<HTMLDivElement>(null);
  // Following a link: the route effect focuses the page title, then the closing modal gives focus back to the bell, and a page
  // that loads replaces its title. For up to 1 s, each frame puts focus on the current title unless the person moved it elsewhere.
  const follow = () =>
    setTimeout(() => {
      close(false);
      const until = performance.now() + 1000;
      const retake = () => {
        const active = document.activeElement;
        const title = document.querySelector<HTMLElement>("main h1");
        if (title && active !== title && (!active || active === document.body || !active.isConnected || wrapper.current?.contains(active))) title.focus();
        if (performance.now() < until) requestAnimationFrame(retake);
      };
      requestAnimationFrame(retake);
    }, 0);

  return (
    <div ref={wrapper} className="relative">
      <Button variant="secondary" size="icon" aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"} onPress={() => setOpen(true)}>
        <Bell aria-hidden="true" />
      </Button>
      {unread > 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-danger px-1 text-[10px] leading-none font-bold text-on-accent tabular-nums"
        >
          {unread > 99 ? "99+" : unread}
        </span>
      )}
      {/* data-live-announcer: react-aria keeps it readable while the modal drawer hides the rest of the page. */}
      <span role="status" data-live-announcer="true" className="sr-only">
        {announcement}
      </span>
      <Dialog title={view === "list" ? "Notifications" : "Notification settings"} placement="drawer" isOpen={open} onOpenChange={close}>
        {view === "list" ? (
          <ListView
            items={items}
            unread={unread}
            pending={list.data === undefined && !list.error}
            failed={list.data === undefined && Boolean(list.error)}
            reload={list.reload}
            onSettings={() => setView("settings")}
            onFollow={follow}
          />
        ) : (
          <SettingsView onBack={() => setView("list")} />
        )}
      </Dialog>
    </div>
  );
}

/** Focus moves here when the view changes, so the button that was pressed leaving the page does not drop it. */
function useFocusOnMount() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return ref;
}

function ListView({
  items,
  unread,
  pending,
  failed,
  reload,
  onSettings,
  onFollow,
}: {
  items: NotificationItem[];
  unread: number;
  pending: boolean;
  failed: boolean;
  reload: () => void;
  onSettings: () => void;
  onFollow: () => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const run = (action: Promise<unknown>) => action.then(() => setProblem(null), (error) => setProblem(errorMessage(error))).then(reload);
  const ref = useFocusOnMount();
  return (
    <div ref={ref} tabIndex={-1} className="flex flex-col gap-3 outline-none">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" isDisabled={unread === 0} onPress={() => void run(notificationsApi.readAll())}>
          Mark all read
        </Button>
        <Button variant="ghost" size="sm" onPress={onSettings}>
          Notification settings
        </Button>
      </div>
      {problem && <ErrorBlock>{problem}</ErrorBlock>}
      {pending ? (
        <Loading label="Loading notifications" />
      ) : failed ? (
        <ErrorBlock onRetry={reload}>Notifications are not available</ErrorBlock>
      ) : items.length === 0 ? (
        <EmptyState>No notifications yet</EmptyState>
      ) : (
        <ul className="flex flex-col">
          {items.map((item) => (
            <li key={item.id} className="flex items-start gap-3 border-b border-border py-3 last:border-b-0">
              <div className="min-w-0 flex-1">
                <p className={item.read ? "text-fg-muted" : "font-semibold text-fg"}>
                  {item.link ? (
                    <a
                      href={href(item.link)}
                      className="rounded-sm underline-offset-2 outline-none [overflow-wrap:anywhere] hover:underline focus-visible:ring-2 focus-visible:ring-focus"
                      onClick={() => {
                        if (!item.read) void notificationsApi.read(item.id).then(reload, () => undefined);
                        onFollow();
                      }}
                    >
                      {item.text}
                    </a>
                  ) : (
                    <span className="[overflow-wrap:anywhere]">{item.text}</span>
                  )}
                </p>
                <p className="mt-0.5 text-xs text-fg-subtle">
                  <span className="[overflow-wrap:anywhere]">{item.projectName}</span> · {ago(item.createdAt)}
                  {!item.link && " · No longer available"}
                </p>
              </div>
              {!item.read && (
                <>
                  <Badge tone="accent">New</Badge>
                  <Button variant="ghost" size="sm" onPress={() => void run(notificationsApi.read(item.id))}>
                    Mark read
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SettingsView({ onBack }: { onBack: () => void }) {
  const ref = useFocusOnMount();
  const settings = useResource(() => notificationsApi.settings(), "notification-settings");
  // Switches the person changed here; they win over the loaded value until a save fails.
  const [changed, setChanged] = useState<Partial<Record<NotificationKind | "desktop", boolean>>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const toggle = (key: NotificationKind | "desktop", on: boolean) => {
    setChanged((previous) => ({ ...previous, [key]: on }));
    setProblem(null);
    notificationsApi.saveSettings(key === "desktop" ? { desktop: on } : { kinds: { [key]: on } }).catch((error) => {
      setChanged((previous) => ({ ...previous, [key]: !on }));
      setProblem(errorMessage(error));
    });
  };
  return (
    <div ref={ref} tabIndex={-1} className="flex flex-col gap-3 outline-none">
      <div>
        <Button variant="ghost" size="sm" onPress={onBack}>
          Back
        </Button>
      </div>
      {problem && <ErrorBlock>{problem}</ErrorBlock>}
      {settings.data ? (
        <div className="flex flex-col gap-3">
          {NOTIFICATION_KINDS.map((kind) => (
            <Switch key={kind} help={false} isSelected={changed[kind] ?? settings.data!.kinds[kind]} onChange={(on) => toggle(kind, on)}>
              {KIND_LABELS[kind]}
            </Switch>
          ))}
          {settings.data?.desktop?.available && (
            <div className="flex flex-col gap-1 border-t border-border pt-3">
              <Switch help={false} aria-describedby="desktop-notifications-note" isSelected={changed.desktop ?? settings.data.desktop?.on} onChange={(on) => toggle("desktop", on)}>
                Desktop notifications
              </Switch>
              <p id="desktop-notifications-note" className="text-xs text-fg-muted">
                Your operating system can also block these in its own settings.
              </p>
            </div>
          )}
        </div>
      ) : settings.error ? (
        <ErrorBlock onRetry={settings.reload}>{errorMessage(settings.error)}</ErrorBlock>
      ) : (
        <Loading label="Loading notification settings" />
      )}
    </div>
  );
}
