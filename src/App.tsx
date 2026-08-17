import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Archive,
  ArchiveX,
  FileEdit,
  Inbox,
  Loader2,
  RefreshCw,
  Search,
  Send,
  ShieldBan,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
} from "lucide-react";
import {
  api,
  AccountInfo,
  RuleEntry,
  Counts,
  GatekeeperMode,
  SenderSummary,
  MessageBody,
  MessageSummary,
  SyncProgress,
  View,
  isTauri,
} from "@/lib/api";
import { Nav, NavLink } from "@/components/Nav";
import { MailList } from "@/components/MailList";
import { MailDisplay } from "@/components/MailDisplay";
import { GatekeeperQueue } from "@/components/GatekeeperQueue";
import { GatekeeperDetail } from "@/components/GatekeeperDetail";
import { AllowedDetail, BlockedDetail, RuleList } from "@/components/RulesView";
import { AccountSwitcher } from "@/components/AccountSwitcher";
import { PaneHeader } from "@/components/PaneHeader";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Toaster } from "@/components/ui/sonner";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  useDefaultLayout,
} from "@/components/ui/resizable";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

const LAYOUT_KEY = "who-dis.layout";
const COLLAPSED_KEY = "who-dis.sidebar-collapsed";
const SIDEBAR_DEFAULT = 232;
const SIDEBAR_MIN = 56;
const SIDEBAR_MAX = 340;
/** Narrower than this and the sidebar shows icons only. */
const COLLAPSE_AT = 110;

/** Whether the sidebar was left collapsed, read at module load so the first
    paint is already the remembered shape rather than snapping after mount.
    The widths themselves are restored by `useDefaultLayout`. */
function rememberedCollapsed(): boolean {
  return localStorage.getItem(COLLAPSED_KEY) === "true";
}

/** Blocked is a screen of this app, not a Gmail folder. */
type Screen = View | "blocked" | "allowed";

/** The two rule screens, which share a list component and differ only in the
    actions their detail pane offers. */
const RULE_SCREENS = ["allowed", "blocked"] as const;

const PRIMARY: { view: Screen; title: string; icon: typeof Inbox }[] = [
  { view: "inbox", title: "Inbox", icon: Inbox },
  { view: "gatekeeper", title: "Gatekeeper", icon: ShieldQuestion },
  { view: "drafts", title: "Drafts", icon: FileEdit },
  { view: "sent", title: "Sent", icon: Send },
  { view: "spam", title: "Junk", icon: ArchiveX },
  { view: "trash", title: "Trash", icon: Trash2 },
  { view: "archive", title: "Archive", icon: Archive },
];

const SECONDARY: { view: Screen; title: string; icon: typeof Inbox }[] = [
  { view: "allowed", title: "Allowed", icon: ShieldCheck },
  { view: "blocked", title: "Blocked", icon: ShieldBan },
];

const TITLES: Record<string, string> = {
  inbox: "Inbox",
  gatekeeper: "Gatekeeper",
  blocked: "Blocked",
  allowed: "Allowed",
  drafts: "Drafts",
  sent: "Sent",
  spam: "Junk",
  trash: "Trash",
  archive: "Archive",
};

export default function App() {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [accounts, setAccounts] = useState<AccountInfo[]>([]);
  const [switching, setSwitching] = useState(false);
  const [view, setView] = useState<Screen>("inbox");
  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [senders, setSenders] = useState<SenderSummary[]>([]);
  const [rules, setRules] = useState<RuleEntry[]>([]);
  const [ruleSel, setRuleSel] = useState<RuleEntry | null>(null);
  const [senderSel, setSenderSel] = useState<SenderSummary | null>(null);
  const [inboxSenders, setInboxSenders] = useState<SenderSummary[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [selected, setSelected] = useState<MessageSummary | null>(null);
  const [body, setBody] = useState<MessageBody | null>(null);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  // Which accounts have a sync in flight. A sync outlives an account switch,
  // so this can't be a single boolean without disabling the button for a
  // mailbox that isn't syncing at all.
  const [syncingAccounts, setSyncingAccounts] = useState<string[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [collapsed, setCollapsed] = useState(rememberedCollapsed);
  // Restores every panel's width, not just the sidebar's, and ignores layout
  // changes the user didn't cause — window resizes, and the near-zero widths
  // the group reports while the window is being torn down.
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: LAYOUT_KEY,
    storage: localStorage,
    onlySaveAfterUserInteractions: true,
  });
  const [mode, setMode] = useState<GatekeeperMode>("balanced");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [search, setSearch] = useState("");

  // Read inside async callbacks that may outlive the account they started under.
  const accountRef = useRef(account?.email);
  accountRef.current = account?.email;

  const syncing = !!account && syncingAccounts.includes(account.email);

  const isRules = (RULE_SCREENS as readonly string[]).includes(view);
  const isMail = view !== "gatekeeper" && !isRules;

  const refresh = useCallback(async () => {
    try {
      setCounts(await api.counts());
      if (view === "gatekeeper") {
        const rows = await api.listGatekeeperSenders();
        setSenders(rows);
        // Drop the open sender once it has been ruled on and left the queue.
        setSenderSel((cur) =>
          cur
            ? (rows.find((r) => r.sender_email === cur.sender_email) ?? null)
            : null,
        );
      } else if (isRules) {
        const rows =
          view === "allowed"
            ? await api.listAllowed()
            : await api.listBlocked();
        setRules(rows);
        if (view === "allowed") {
          const inbox = await api.listInboxSenders();
          setInboxSenders(inbox);
          setSenderSel((cur) =>
            cur
              ? (inbox.find((r) => r.sender_email === cur.sender_email) ?? null)
              : null,
          );
        }
        // Drop the open rule once it has been lifted.
        setRuleSel((cur) =>
          cur ? (rows.find((r) => r.target === cur.target) ?? null) : null,
        );
      } else {
        setMessages(
          await api.listMessages(view as View, { query: search, unreadOnly }),
        );
      }
    } catch (e) {
      toast.error(String(e));
    }
  }, [view, search, unreadOnly, isRules]);

  useEffect(() => {
    if (!isTauri()) return;
    api
      .currentAccount()
      .then((a) => {
        setAccount(a);
        if (a) {
          void api.listAccounts().then(setAccounts);
          void api.getGatekeeperMode().then(setMode);
        }
      })
      .catch(() => {});
  }, []);

  /** Swaps the live mailbox. Everything on screen belongs to the old one, so
      it is all cleared before the new account's data arrives. */
  async function switchTo(email: string) {
    setSwitching(true);
    try {
      const next = await api.switchAccount(email);
      setSelected(null);
      setSenderSel(null);
      setRuleSel(null);
      setMessages([]);
      setSenders([]);
      setRules([]);
      setInboxSenders([]);
      setSearch("");
      setAccount(next);
      setAccounts(await api.listAccounts());
      setProgress(null);
      // Strictness belongs to the account, so it has to follow the switch.
      setMode(await api.getGatekeeperMode());
    } catch (e) {
      toast.error(String(e));
    } finally {
      setSwitching(false);
    }
  }

  async function disconnect(email: string) {
    try {
      await api.disconnectAccount(email);
      const remaining = await api.listAccounts();
      setAccounts(remaining);
      // Another account may have been promoted in its place.
      const next = await api.currentAccount();
      setAccount(next);
      setSelected(null);
      setSenderSel(null);
      setRuleSel(null);
      toast(`Disconnected ${email}`);
    } catch (e) {
      toast.error(String(e));
    }
  }

  // Debounced so typing in the search box doesn't fire a query per keystroke.
  useEffect(() => {
    if (!account) return;
    const t = setTimeout(() => void refresh(), search ? 180 : 0);
    return () => clearTimeout(t);
  }, [account, refresh, search]);

  useEffect(() => {
    const un = listen<SyncProgress>("sync-progress", (e) => {
      // Ignore progress from a mailbox the user has since switched away from.
      if (e.payload.account !== account?.email) return;
      setProgress(e.payload);
    });
    return () => void un.then((f) => f());
  }, [account?.email]);

  // Keyboard-first, per §12.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        if (e.key === "Escape") (e.target as HTMLElement).blur();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "f") {
        e.preventDefault();
        return document.getElementById("mail-search")?.focus();
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "g") return setView("gatekeeper");
      if (e.key === "i") return setView("inbox");
      if (e.key === "Escape") return setSelected(null);
      if (!isMail || messages.length === 0) return;

      const idx = selected
        ? messages.findIndex(
            (m) => m.gmail_message_id === selected.gmail_message_id,
          )
        : -1;
      if (e.key === "j")
        void open(messages[Math.min(idx + 1, messages.length - 1)]);
      if (e.key === "k") void open(messages[Math.max(idx - 1, 0)]);
      if (e.key === "e" && selected)
        void api.archiveMessage(selected.gmail_message_id).then(refresh);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function open(m: MessageSummary | undefined) {
    if (!m) return;
    setSelected(m);
    setBody(null);
    try {
      setBody(await api.getMessageBody(m.gmail_message_id));
      if (m.is_unread) {
        await api.setRead(m.gmail_message_id, true);
        setMessages((ms) =>
          ms.map((x) =>
            x.gmail_message_id === m.gmail_message_id
              ? { ...x, is_unread: false }
              : x,
          ),
        );
      }
    } catch (e) {
      setBody({ html: null, text: String(e) });
    }
  }

  async function connect() {
    setConnecting(true);
    try {
      setAccount(await api.connectAccount());
      setAccounts(await api.listAccounts());
      await sync();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setConnecting(false);
    }
  }

  async function sync() {
    const target = account?.email;
    if (!target) return;
    setSyncingAccounts((a) => [...a, target]);
    try {
      await api.syncNow();
      // Only touch the screen if this sync's mailbox is still the one on it.
      if (accountRef.current === target) await refresh();
    } catch (e) {
      if (accountRef.current === target) toast.error(String(e));
    } finally {
      setSyncingAccounts((a) => a.filter((e) => e !== target));
      if (accountRef.current === target) setProgress(null);
    }
  }

  function badge(v: Screen): string | undefined {
    if (!counts) return undefined;
    const n =
      v === "inbox"
        ? counts.inbox_unread
        : v === "gatekeeper"
          ? counts.gatekeeper
          : v === "spam"
            ? counts.spam
            : v === "drafts"
              ? counts.drafts
              : 0;
    return n ? n.toLocaleString() : undefined;
  }

  const toLinks = (items: typeof PRIMARY): NavLink[] =>
    items.map((i) => ({
      title: i.title,
      icon: i.icon,
      view: i.view,
      label: badge(i.view),
      variant: view === i.view ? "default" : "ghost",
    }));

  if (!isTauri()) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
        <h1 className="text-[17px] font-semibold tracking-tight">
          Open the app window
        </h1>
        <p className="text-muted-foreground max-w-[46ch] text-[13px] leading-relaxed">
          This page is being served to a browser, where who-dis can't reach
          Gmail or the local database. Run <code>yarn tauri dev</code> and use
          the native window.
        </p>
      </div>
    );
  }

  if (!account) {
    return (
      <>
        <div
          data-tauri-drag-region
          className="flex h-full flex-col items-center justify-center gap-6 px-8 text-center"
        >
          <div className="bg-primary/8 ring-primary/10 grid size-14 place-items-center rounded-2xl ring-1">
            <ShieldQuestion className="text-primary size-6" strokeWidth={2} />
          </div>
          <div className="space-y-2">
            <h1 className="text-[26px] leading-none font-semibold tracking-[-0.03em]">
              who-dis
            </h1>
            <p className="text-muted-foreground max-w-[30ch] text-[13.5px] leading-relaxed">
              People you know get through.
              <br />
              Everyone else has to knock.
            </p>
          </div>
          <button
            onClick={connect}
            disabled={connecting}
            className="bg-primary text-primary-foreground shadow-soft inline-flex h-9 items-center gap-2 rounded-lg px-5 text-[13.5px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            {connecting && <Loader2 className="size-4 animate-spin" />}
            Connect Gmail
          </button>
        </div>
        <Toaster position="bottom-center" />
        <ConfirmDialog />
      </>
    );
  }

  return (
    <>
      <ResizablePanelGroup
        orientation="horizontal"
        className="h-full items-stretch"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
      >
        <ResizablePanel
          id="sidebar"
          defaultSize={SIDEBAR_DEFAULT}
          minSize={SIDEBAR_MIN}
          maxSize={SIDEBAR_MAX}
          onResize={(size) => {
            const px = Math.round(size.inPixels);
            // Only a real drag lands within the panel's own bounds. Sizes
            // outside them come from the group reporting a transient layout —
            // mount, window resize, teardown — and must not be mistaken for the
            // user choosing to collapse the sidebar.
            if (px < SIDEBAR_MIN || px > SIDEBAR_MAX) return;
            const next = px < COLLAPSE_AT;
            setCollapsed(next);
            localStorage.setItem(COLLAPSED_KEY, String(next));
          }}
          className={cn(
            "flex h-full flex-col",
            collapsed && "min-w-[56px] transition-all duration-300",
          )}
        >
          {/* Clears the overlaid traffic lights, since the OS title bar is hidden. */}
          <div data-tauri-drag-region className="h-[38px] shrink-0" />

          <div
            className={cn(
              "flex h-[52px] shrink-0 items-center",
              collapsed ? "px-1" : "px-2",
            )}
          >
            <AccountSwitcher
              accounts={accounts}
              active={account}
              collapsed={collapsed}
              busy={switching}
              onSwitch={switchTo}
              onAdd={connect}
              onDisconnect={disconnect}
            />
          </div>
          <Separator />

          <Nav
            links={toLinks(PRIMARY)}
            isCollapsed={collapsed}
            onSelect={(v) => {
              setView(v as Screen);
              setSelected(null);
            }}
          />
          <Separator />
          <Nav
            links={toLinks(SECONDARY)}
            isCollapsed={collapsed}
            onSelect={(v) => {
              setView(v as Screen);
              setSelected(null);
            }}
          />

          {/* Pinned to the bottom: sync is a background chore, not a
              destination, so it shouldn't sit among the places you navigate to.
              The bar takes the button's place while a sync runs, and both are
              the same height so nothing below shifts. */}
          <div className="mt-auto shrink-0 p-2">
            {syncing ? (
              <SyncBar progress={progress} collapsed={collapsed} />
            ) : (
              <button
                onClick={sync}
                className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 w-full items-center justify-center gap-2 rounded-md text-xs font-medium transition-colors"
              >
                <RefreshCw className="size-3.5" />
                {!collapsed && "Sync"}
              </button>
            )}
          </div>
        </ResizablePanel>

        <ResizableHandle withHandle />

        <ResizablePanel id="list" defaultSize="32" minSize="24">
          {view === "gatekeeper" ? (
            <GatekeeperQueue
              senders={senders}
              selected={senderSel?.sender_email ?? null}
              mode={mode}
              onSelect={setSenderSel}
              onModeChange={async (m) => {
                setMode(m);
                try {
                  await api.setGatekeeperMode(m);
                  toast(`Gatekeeper set to ${m}`, {
                    description: account?.email,
                  });
                } catch (e) {
                  toast.error(String(e));
                }
              }}
              onDecided={refresh}
            />
          ) : isRules ? (
            <RuleList
              side={view === "allowed" ? "allowed" : "blocked"}
              entries={rules}
              inferred={view === "allowed" ? inboxSenders : []}
              selected={ruleSel}
              selectedInferred={senderSel?.sender_email ?? null}
              onSelect={(e) => {
                setRuleSel(e);
                setSenderSel(null);
              }}
              onSelectInferred={(s) => {
                setSenderSel(s);
                setRuleSel(null);
              }}
            />
          ) : (
            <Tabs
              value={unreadOnly ? "unread" : "all"}
              onValueChange={(v) => setUnreadOnly(v === "unread")}
              className="flex h-full flex-col gap-0"
            >
              <PaneHeader
                title={TITLES[view]}
                subtitle={
                  <>
                    <span className="tnum">
                      {messages.length.toLocaleString()}
                    </span>{" "}
                    {messages.length === 1 ? "message" : "messages"}
                    {search && " matching"}
                  </>
                }
                actions={
                  <TabsList>
                    <TabsTrigger value="all">All mail</TabsTrigger>
                    <TabsTrigger value="unread">Unread</TabsTrigger>
                  </TabsList>
                }
              />

              <div className="bg-background/95 supports-[backdrop-filter]:bg-background/60 shrink-0 p-4 backdrop-blur">
                <div className="relative">
                  <Search className="text-muted-foreground absolute top-2.5 left-2 size-4" />
                  <Input
                    id="mail-search"
                    placeholder="Search"
                    className="pl-8"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                <MailList
                  messages={messages}
                  selected={selected?.gmail_message_id ?? null}
                  onSelect={open}
                />
              </div>
            </Tabs>
          )}
        </ResizablePanel>

        <ResizableHandle withHandle />

        <ResizablePanel id="detail" defaultSize="48" minSize="30">
          {isRules ? (
            ruleSel ? (
              view === "allowed" ? (
                <AllowedDetail entry={ruleSel} onChanged={refresh} />
              ) : (
                <BlockedDetail entry={ruleSel} onChanged={refresh} />
              )
            ) : senderSel ? (
              // A sender with no rule of their own: the same Allow/Block
              // choices the queue offers.
              <GatekeeperDetail sender={senderSel} onDecided={refresh} />
            ) : (
              <Placeholder text="Pick a sender to see the mail they've sent." />
            )
          ) : view === "gatekeeper" ? (
            senderSel ? (
              <GatekeeperDetail sender={senderSel} onDecided={refresh} />
            ) : (
              <Placeholder text="Pick a sender to see what they've been sending." />
            )
          ) : (
            <MailDisplay
              message={selected}
              body={body}
              onChanged={refresh}
              onClose={() => setSelected(null)}
            />
          )}
        </ResizablePanel>
      </ResizablePanelGroup>
      <Toaster position="bottom-center" />
      <ConfirmDialog />
    </>
  );
}

function Placeholder({ text }: { text: string }) {
  return (
    <div className="flex h-full flex-col">
      <div data-tauri-drag-region className="h-[52px] shrink-0" />
      <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-center text-sm">
        {text}
      </div>
    </div>
  );
}

/**
 * How far along the sync is, or null when the stage can't say.
 *
 * Listing and filing report a running count with no total to divide by, so
 * there is no honest fraction to draw and the bar sweeps instead.
 */
function fractionDone(p: SyncProgress): number | null {
  switch (p.stage) {
    case "fetching":
    case "classifying":
      return p.total > 0 ? Math.min(1, p.done / p.total) : null;
    default:
      return null;
  }
}

/** The counter beside the title — `n/n` where a total is known, else a tally. */
function countLabel(p: SyncProgress): string | null {
  switch (p.stage) {
    case "listing":
      return p.found.toLocaleString();
    case "fetching":
    case "classifying":
      return `${p.done.toLocaleString()}/${p.total.toLocaleString()}`;
    case "applying":
      return p.count.toLocaleString();
    case "done":
      return null;
  }
}

/** Replaces the Sync button while a sync runs. */
function SyncBar({
  progress,
  collapsed,
}: {
  progress: SyncProgress | null;
  collapsed: boolean;
}) {
  // A sync is under way before its first progress event lands, so an absent
  // `progress` still means syncing — just nothing to count yet.
  const done = progress && fractionDone(progress);
  const count = progress && countLabel(progress);

  return (
    <div className="flex h-8 flex-col justify-center gap-1.5 px-1">
      {!collapsed && (
        <p className="text-muted-foreground truncate text-[11px] leading-none">
          Syncing
          {count && <span className="tnum"> · {count}</span>}
        </p>
      )}
      <div className="bg-secondary h-1 w-full overflow-hidden rounded-full">
        {done == null ? (
          <div className="bg-primary animate-sync-sweep h-full w-1/3 rounded-full" />
        ) : (
          <div
            className="bg-primary h-full rounded-full transition-[width] duration-300 ease-out"
            style={{ width: `${Math.round(done * 100)}%` }}
          />
        )}
      </div>
    </div>
  );
}
