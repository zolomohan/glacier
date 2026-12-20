import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Archive,
  ArchiveX,
  FileEdit,
  Folder as FolderIcon,
  FolderPlus,
  Inbox,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Send,
  Settings as SettingsIcon,
  ShieldBan,
  ShieldCheck,
  ShieldQuestion,
  Sparkles,
  Tag,
  Trash2,
} from "lucide-react";
import {
  api,
  AccountInfo,
  AiInfo,
  Folder,
  RuleEntry,
  Counts,
  GatekeeperMode,
  SenderSummary,
  MessageBody,
  MessageSummary,
  SyncProgress,
  View,
  folderView,
  isTauri,
} from "@/lib/api";
import { Nav, NavLink } from "@/components/Nav";
import { Backdrop } from "@/components/Backdrop";
import { Glass } from "glaceui";
import { buildFolderTree, visibleFolderRows } from "@/lib/folders";
import { SidebarFolderSkeleton } from "@/components/ListSkeleton";
import { MailList } from "@/components/MailList";
import { MailDisplay } from "@/components/MailDisplay";
import { GatekeeperQueue } from "@/components/GatekeeperQueue";
import { GatekeeperDetail } from "@/components/GatekeeperDetail";
import { AllowedDetail, BlockedDetail, RuleList } from "@/components/RulesView";
import { FolderDetail, FolderSenderList } from "@/components/FolderView";
import { AccountSwitcher } from "@/components/AccountSwitcher";
import { SettingsView } from "@/components/SettingsView";
import {
  HEADER_ROW,
  HEADER_TOP,
  PaneHeader,
  PaneHeaderShell,
} from "@/components/PaneHeader";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Toaster } from "@/components/ui/toaster";
import { ConfirmDialog, confirm } from "@/components/ConfirmDialog";
import { FolderPickerDialog } from "@/components/FolderPicker";
import { PromptDialog, promptText } from "@/components/PromptDialog";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  useDefaultLayout,
} from "@/components/ui/resizable";
import { toast } from "glaceui";
import { cn } from "@/lib/utils";

const LAYOUT_KEY = "who-dis.layout";
const COLLAPSED_KEY = "who-dis.sidebar-collapsed";
const FOLDED_KEY = "who-dis.folders-folded";
const SIDEBAR_DEFAULT = 232;
const SIDEBAR_MIN = 56;
const SIDEBAR_MAX = 340;
/** Narrower than this and the sidebar shows icons only. */
const COLLAPSE_AT = 110;

/** How often mail is fetched and triaged while the app is open. */
const BACKGROUND_SYNC_MS = 3 * 60 * 1000;

/** How many messages a mail screen fetches at a time. The list pages in as you
    scroll rather than loading a whole mailbox up front — a real inbox runs to
    tens of thousands of messages, and the first screenful is what you need
    fast. */
const PAGE_SIZE = 200;

/** Whether the sidebar was left collapsed, read at module load so the first
    paint is already the remembered shape rather than snapping after mount.
    The widths themselves are restored by `useDefaultLayout`. */
function rememberedCollapsed(): boolean {
  return localStorage.getItem(COLLAPSED_KEY) === "true";
}

/** Which nested folders were left folded. Folders default to open, so a tree
    the user has never touched shows everything it has. */
function rememberedFolded(): Set<string> {
  try {
    const raw = localStorage.getItem(FOLDED_KEY);
    return new Set<string>(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();
  }
}

/**
 * Blocked is a screen of this app, not a Gmail folder.
 *
 * A user folder is keyed as `folder:<id>` rather than carried as the `{folder}`
 * object the backend takes, so the sidebar can still compare the current screen
 * with `===`. `viewOf` converts back at the API boundary.
 */
type Screen =
  | Exclude<View, { folder: number }>
  | "blocked"
  | "allowed"
  | "settings"
  | `folder:${number}`;

function folderScreen(id: number): Screen {
  return `folder:${id}`;
}

function folderIdOf(screen: Screen): number | null {
  return typeof screen === "string" && screen.startsWith("folder:")
    ? Number(screen.slice("folder:".length))
    : null;
}

function viewOf(screen: Screen): View {
  const id = folderIdOf(screen);
  return id === null ? (screen as View) : folderView(id);
}

/** The two rule screens, which share a list component and differ only in the
    actions their detail pane offers. */
const RULE_SCREENS = ["allowed", "blocked"] as const;

const PRIMARY: { view: Screen; title: string; icon: typeof Inbox }[] = [
  { view: "important", title: "Important", icon: Inbox },
  { view: "other", title: "Other", icon: Layers },
  { view: "promotions", title: "Promotions", icon: Tag },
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
  { view: "settings", title: "Settings", icon: SettingsIcon },
];

/** The screens Claude's triage fills. */
const TRIAGE_SCREENS: readonly string[] = ["important", "other", "promotions"];

const TITLES: Record<string, string> = {
  inbox: "Inbox",
  important: "Important",
  other: "Other",
  promotions: "Promotions",
  settings: "Settings",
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
  const [view, setView] = useState<Screen>("important");
  // Null until the current screen's first fetch lands. The distinction is the
  // whole point: [] is an answer ("nobody is knocking"), null is not one yet,
  // and the screens used to show the empty state for both.
  const [messages, setMessages] = useState<MessageSummary[] | null>(null);
  // How many messages the current screen holds in total, which its paged-in
  // list can't say — counted by the database under the same view, search and
  // filter. Null until that count lands.
  const [total, setTotal] = useState<number | null>(null);
  // Whether the last page came back full, i.e. there is more to fetch. Only
  // ever a guess about the next page, which is all an infinite list needs.
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [senders, setSenders] = useState<SenderSummary[] | null>(null);
  const [rules, setRules] = useState<RuleEntry[] | null>(null);
  const [ruleSel, setRuleSel] = useState<RuleEntry | null>(null);
  const [senderSel, setSenderSel] = useState<SenderSummary | null>(null);
  const [inboxSenders, setInboxSenders] = useState<SenderSummary[]>([]);
  const [folders, setFolders] = useState<Folder[] | null>(null);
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
  const [folded, setFolded] = useState(rememberedFolded);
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
  // Null until the first check lands. Claude's connection is per Mac, not per
  // mailbox, so it doesn't follow an account switch.
  const [ai, setAi] = useState<AiInfo | null>(null);
  const claudeConnected = !!ai?.source;
  const [search, setSearch] = useState("");

  // Read inside async callbacks that may outlive the account they started under.
  const accountRef = useRef(account?.email);
  accountRef.current = account?.email;

  // How much of the current screen has been paged in, read by `refresh` so a
  // reload after a decision refetches everything you had scrolled to rather
  // than yanking the list back to the first page. A ref, not state: `refresh`
  // would otherwise be rebuilt on every append and re-fire the effect that
  // calls it.
  const loadedRef = useRef(0);
  loadedRef.current = messages?.length ?? 0;
  const fetchingRef = useRef(false);

  const syncing = !!account && syncingAccounts.includes(account.email);
  // Which mailboxes have a sync in flight, readable without waiting a render.
  const syncingRef = useRef(new Set<string>());

  // New mail is fetched and triaged in the background, so it's sorted by the
  // time you look rather than when you press Sync. The latest `sync` is read
  // through a ref so the timer isn't reset on every render.
  const syncFn = useRef<(quiet?: boolean) => Promise<void>>(async () => {});
  useEffect(() => {
    if (!account?.initial_sync_done) return;
    const t = setInterval(() => void syncFn.current(true), BACKGROUND_SYNC_MS);
    return () => clearInterval(t);
  }, [account?.email, account?.initial_sync_done]);

  const isRules = (RULE_SCREENS as readonly string[]).includes(view);
  const openFolderId = folderIdOf(view);
  // A folder is grouped by sender like the queue, not listed message by
  // message, so it isn't one of the flat mail screens.
  const isMail =
    view !== "gatekeeper" && view !== "settings" && !isRules && openFolderId === null;

  // Only on a change of screen. A refresh after a decision, or a keystroke in
  // the search box, keeps what is on screen: replacing a list you are reading
  // with a skeleton every time you type is worse than a stale row for 200ms.
  useEffect(() => {
    setMessages(null);
    setTotal(null);
    setHasMore(false);
    setSenders(null);
    setRules(null);
    setInboxSenders([]);
  }, [view]);

  const refresh = useCallback(async () => {
    try {
      setCounts(await api.counts());
      // Folders come back on every refresh: a decision anywhere can create one
      // or change what's in it, and a count that lags is worse than no count.
      setFolders(await api.listFolders());
      if (openFolderId !== null) {
        const rows = await api.listFolderSenders(openFolderId);
        setSenders(rows);
        // Drop the open sender once their mail has left the folder.
        setSenderSel((cur) =>
          cur
            ? (rows.find((r) => r.sender_email === cur.sender_email) ?? null)
            : null,
        );
      } else if (view === "gatekeeper") {
        const rows = await api.listGatekeeperSenders();
        setSenders(rows);
        // Drop the open sender once it has been ruled on and left the queue.
        setSenderSel((cur) =>
          cur
            ? (rows.find((r) => r.sender_email === cur.sender_email) ?? null)
            : null,
        );
      } else if (view === "settings") {
        // Nothing to list: the settings pane loads its own status.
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
        // Round up to a whole page so the refetch lines up with the pages
        // already on screen, and so the "is there more" test below stays a
        // question about a full page rather than a partly-consumed one.
        const pages = Math.max(1, Math.ceil(loadedRef.current / PAGE_SIZE));
        const limit = pages * PAGE_SIZE;
        // Together, so the header's number and the rows under it describe the
        // same mailbox rather than two moments a round trip apart.
        const [rows, n] = await Promise.all([
          api.listMessages(viewOf(view), { query: search, unreadOnly, limit }),
          api.countMessages(viewOf(view), { query: search, unreadOnly }),
        ]);
        setMessages(rows);
        setTotal(n);
        setHasMore(rows.length === limit);
      }
    } catch (e) {
      toast.error(String(e));
    }
  }, [view, search, unreadOnly, isRules, openFolderId]);

  /** Appends the next page when the list is scrolled near its end. */
  const loadMore = useCallback(async () => {
    // A ref, not the `loadingMore` flag: scroll events arrive faster than React
    // re-renders, so two in the same frame would both see the stale `false` and
    // fetch the same page twice.
    if (fetchingRef.current || !hasMore) return;
    fetchingRef.current = true;
    setLoadingMore(true);
    const offset = loadedRef.current;
    try {
      const rows = await api.listMessages(viewOf(view), {
        query: search,
        unreadOnly,
        limit: PAGE_SIZE,
        offset,
      });
      setMessages((cur) => {
        // The list moved under this page while it was in flight — a refresh
        // landed, or the screen changed. Its rows belong to a list that is no
        // longer there, so drop them; `hasMore` below still holds for whatever
        // replaced it.
        if (!cur || cur.length !== offset) return cur;
        const seen = new Set(cur.map((m) => m.gmail_message_id));
        return [...cur, ...rows.filter((m) => !seen.has(m.gmail_message_id))];
      });
      setHasMore(rows.length === PAGE_SIZE);
    } catch (e) {
      toast.error(String(e));
    } finally {
      fetchingRef.current = false;
      setLoadingMore(false);
    }
  }, [view, search, unreadOnly, hasMore]);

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
    void loadAi();
  }, []);

  async function loadAi() {
    try {
      setAi(await api.aiStatus());
    } catch (e) {
      toast.error(String(e));
    }
  }

  /** Swaps the live mailbox. Everything on screen belongs to the old one, so
      it is all cleared before the new account's data arrives. */
  async function switchTo(email: string) {
    setSwitching(true);
    try {
      const next = await api.switchAccount(email);
      setSelected(null);
      setSenderSel(null);
      setRuleSel(null);
      setMessages(null);
      setTotal(null);
      setHasMore(false);
      setSenders(null);
      setRules(null);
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
      if (e.key === "i") return setView("important");
      if (e.key === "Escape") return setSelected(null);
      if (!isMail || !messages?.length) return;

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
          (ms ?? []).map((x) =>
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

  syncFn.current = sync;

  /** `quiet` is the background timer: it only speaks up about what Claude
      did, never about a failure the user didn't ask to see. */
  async function sync(quiet = false) {
    const target = account?.email;
    if (!target || syncingRef.current.has(target)) return;
    syncingRef.current.add(target);
    setSyncingAccounts((a) => [...a, target]);
    try {
      const report = await api.syncNow();
      // Only touch the screen if this sync's mailbox is still the one on it.
      if (accountRef.current === target) {
        await refresh();
        if (report.triage_error && !quiet) {
          toast.error(`Claude couldn't sort new mail: ${report.triage_error}`);
        } else if (report.promotions > 0) {
          toast(
            `Archived ${report.promotions.toLocaleString()} promotion${report.promotions === 1 ? "" : "s"}`,
            { description: "They're under Promotions if you need them." },
          );
        }
      }
    } catch (e) {
      if (accountRef.current === target && !quiet) toast.error(String(e));
    } finally {
      syncingRef.current.delete(target);
      setSyncingAccounts((a) => a.filter((e) => e !== target));
      if (accountRef.current === target) setProgress(null);
    }
  }

  function badge(v: Screen): string | undefined {
    if (!counts) return undefined;
    const n =
      v === "important"
        ? counts.important_unread
        : v === "other"
          ? counts.other_unread
          : v === "promotions"
            ? counts.promotions_unread
            : v === "inbox"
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

  // With Claude sorting strangers, the Gatekeeper queue only matters while it
  // still holds mail from before. Without Claude it is how strangers are held.
  const showGatekeeper = !claudeConnected || (counts?.gatekeeper ?? 0) > 0;
  const primary = PRIMARY.filter((i) => i.view !== "gatekeeper" || showGatekeeper);

  const toLinks = (items: typeof PRIMARY): NavLink[] =>
    items.map((i) => ({
      title: i.title,
      icon: i.icon,
      view: i.view,
      label: badge(i.view),
      variant: view === i.view ? "default" : "ghost",
    }));

  // Gmail nests labels by name — "Work/Receipts" is Receipts inside Work — so
  // the sidebar reads that back out as a tree rather than listing every path in
  // full at one level.
  const folderRows = visibleFolderRows(buildFolderTree(folders ?? []), folded);
  const folderLinks: NavLink[] = folderRows.map((row) => ({
    title: row.label,
    icon: FolderIcon,
    view: row.folder ? folderScreen(row.folder.id) : `folder-path:${row.path}`,
    path: row.path,
    depth: row.depth,
    expandable: row.hasChildren,
    expanded: row.expanded,
    selectable: row.folder !== null,
    // Unread, not total: a folder exists to be ignored until something in it is
    // new, and a permanent count of 4,000 receipts is just noise.
    label: row.unread ? row.unread.toLocaleString() : undefined,
    variant:
      row.folder && view === folderScreen(row.folder.id) ? "default" : "ghost",
  }));

  function toggleFolder(path: string) {
    setFolded((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      localStorage.setItem(FOLDED_KEY, JSON.stringify([...next]));
      return next;
    });
  }

  /** The folder currently open, once its row has loaded. */
  const openFolder = folders?.find((f) => f.id === openFolderId) ?? null;

  /** The title of whichever screen is open, including user folders. */
  const screenTitle = openFolder?.name ?? TITLES[view] ?? "";

  /** Everything selected belongs to the screen being left, so clear it on the
      way out. Without this a sender picked in the queue would still be open
      when a folder loads, and its detail pane would render the wrong person. */
  function leaveScreen() {
    setSelected(null);
    setSenderSel(null);
    setRuleSel(null);
  }

  async function newFolder() {
    const name = await promptText({
      title: "New folder",
      description:
        "Created as a label in Gmail, so mail filed here is out of the way on every device.",
      placeholder: "Receipts",
      confirmLabel: "Create folder",
    });
    if (!name) return;
    try {
      const folder = await api.createFolder(name);
      toast(`Created ${folder.name}`, {
        description: "Allow a sender into it from the Gatekeeper queue.",
      });
      await refresh();
    } catch (e) {
      toast.error(String(e));
    }
  }

  async function removeFolder(folder: Folder) {
    const ok = await confirm({
      title: `Remove the ${folder.name} folder?`,
      description:
        `${folder.sender_count.toLocaleString()} sender rule${
          folder.sender_count === 1 ? "" : "s"
        } file mail here; they go back to your inbox.\n\n` +
        "The label and its mail stay in Gmail — nothing is deleted. This only " +
        "takes it off the sidebar, and making a folder with the same name " +
        "brings it back.",
      confirmLabel: "Remove folder",
      cancelLabel: "Keep it",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.deleteFolder(folder.id);
      if (view === folderScreen(folder.id)) setView("inbox");
      await refresh();
    } catch (e) {
      toast.error(String(e));
    }
  }

  if (!isTauri()) {
    return (
      <>
        <Backdrop />
        <div className="relative z-10 flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
          <h1 className="text-[19px] font-semibold">Open the app window</h1>
          <p className="text-muted-foreground max-w-[46ch] text-[13px] leading-relaxed">
            This page is being served to a browser, where who-dis can't reach
            Gmail or the local database. Run <code className="font-mono text-[12px]">yarn tauri dev</code> and use
            the native window.
          </p>
        </div>
      </>
    );
  }

  if (!account) {
    return (
      <>
        <Backdrop />
        <div
          data-tauri-drag-region
          className="relative z-10 flex h-full flex-col items-center justify-center gap-6 px-8 text-center"
        >
          <div className="glass text-primary grid size-14 place-items-center rounded-2xl">
            <ShieldQuestion className="text-primary size-6" strokeWidth={2} />
          </div>
          <div className="space-y-2">
            <h1 className="text-[30px] leading-none font-semibold">who-dis</h1>
            <p className="text-muted-foreground max-w-[30ch] text-[13.5px] leading-relaxed">
              People you know get through.
              <br />
              Everyone else has to knock.
            </p>
          </div>
          <button
            onClick={connect}
            disabled={connecting}
            className="bg-primary/80 text-primary-foreground border-primary/40 shadow-soft inline-flex h-9 items-center gap-2 rounded-lg border px-5 text-[13.5px] font-semibold backdrop-blur transition-all hover:bg-primary/90 active:scale-[0.97] disabled:opacity-60"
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
      <Backdrop />
      <ResizablePanelGroup
        orientation="horizontal"
        className="relative z-10 h-full items-stretch"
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
          {/* Clears the overlaid traffic lights, since the OS title bar is
              hidden. Shares its height with every other pane's header so the
              divider below runs unbroken across all three columns. */}
          <div data-tauri-drag-region className={cn(HEADER_TOP, "shrink-0")} />

          <div
            className={cn(
              HEADER_ROW,
              "flex shrink-0 items-center",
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
            links={toLinks(primary)}
            isCollapsed={collapsed}
            onSelect={(v) => {
              setView(v as Screen);
              leaveScreen();
            }}
          />
          <Separator />
          <Nav
            links={toLinks(SECONDARY)}
            isCollapsed={collapsed}
            onSelect={(v) => {
              setView(v as Screen);
              leaveScreen();
            }}
          />

          {/* The user's own folders. Kept below the rule screens because they
              are a consequence of a rule, not a place mail arrives on its own —
              and scrollable, since there is no limit on how many there are. */}
          <Separator />
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {!collapsed && (
              <div className="flex items-center justify-between px-4 pt-3 pb-1">
                <span className="caption">Folders</span>
                <button
                  onClick={() => void newFolder()}
                  title="New folder"
                  className="text-muted-foreground hover:text-foreground hover:bg-secondary -mr-1 grid size-6 place-items-center rounded transition-colors"
                >
                  <FolderPlus className="size-3.5" />
                </button>
              </div>
            )}
            {folders === null ? (
              !collapsed && <SidebarFolderSkeleton />
            ) : folders.length > 0 ? (
              <Nav
                links={folderLinks}
                isCollapsed={collapsed}
                onSelect={(v) => {
                  setView(v as Screen);
                  leaveScreen();
                }}
                onRemove={(v) => {
                  const folder = folders?.find((f) => folderScreen(f.id) === v);
                  if (folder) void removeFolder(folder);
                }}
                onToggle={toggleFolder}
              />
            ) : (
              !collapsed && (
                <p className="text-subtle px-4 pt-1 pb-2 text-[11px] leading-snug">
                  Allow a sender to a folder and it appears here.
                </p>
              )
            )}
            {collapsed && (
              <div className="flex justify-center py-2">
                <button
                  onClick={() => void newFolder()}
                  title="New folder"
                  className="text-muted-foreground hover:text-foreground hover:bg-secondary grid size-9 place-items-center rounded-md transition-colors"
                >
                  <FolderPlus className="size-4" />
                </button>
              </div>
            )}
          </div>

          {/* Pinned to the bottom: sync is a background chore, not a
              destination, so it shouldn't sit among the places you navigate to.
              The bar takes the button's place while a sync runs, and both are
              the same height so nothing below shifts. */}
          <div className="mt-auto shrink-0 p-2">
            {syncing ? (
              <SyncBar progress={progress} collapsed={collapsed} />
            ) : (
              <button
                onClick={() => void sync()}
                className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 w-full items-center justify-center gap-2 rounded-md text-xs font-medium transition-colors"
              >
                <RefreshCw className="size-3.5" />
                {!collapsed && "Sync"}
              </button>
            )}
          </div>
        </ResizablePanel>

        <ResizableHandle withHandle />

        <ResizablePanel id="list" className="h-full" defaultSize="32" minSize="24">
          {/* refract={false} on purpose: the displacement map is generated at
              the element's real size, and at a full column's height that is a
              large filter redrawn on every resize for an effect no one can see
              at this scale. The hook still returns a genuine backdrop blur on
              that path, so the pane is real glass — just not a lens.
              saturation={100} because Glacé defaults to 180, which would
              re-amplify whatever colour sits behind the window. */}
          <Glass
            as="div"
            tone="dark"
            refract={false}
            saturation={100}
            fallbackBlur={15}
            radius={0}
            className="h-full border-0 [--g-bg:var(--glass-bg-quiet)] [box-shadow:none]"
          >
          {view === "settings" ? (
            <SettingsView info={ai} onChanged={() => void loadAi().then(refresh)} />
          ) : view === "gatekeeper" ? (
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
          ) : openFolderId !== null ? (
            openFolder && (
              <FolderSenderList
                folder={openFolder}
                senders={senders}
                selected={senderSel?.sender_email ?? null}
                onSelect={setSenderSel}
              />
            )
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
                title={screenTitle}
                subtitle={
                  messages && (
                    <>
                      {/* The whole screen's count, not the page of it that has
                          been scrolled in. Falls back to what is loaded for the
                          instant before the count lands. */}
                      <span className="tnum">
                        {(total ?? messages.length).toLocaleString()}
                      </span>{" "}
                      {(total ?? messages.length) === 1 ? "message" : "messages"}
                      {search && " matching"}
                    </>
                  )
                }
                actions={
                  <TabsList>
                    <TabsTrigger value="all">All mail</TabsTrigger>
                    <TabsTrigger value="unread">Unread</TabsTrigger>
                  </TabsList>
                }
              />

              {ai && !claudeConnected && TRIAGE_SCREENS.includes(view) && (
                <button
                  onClick={() => {
                    setView("settings");
                    leaveScreen();
                  }}
                  className="bg-primary/10 hover:bg-primary/15 mx-4 mt-4 flex items-center gap-2 rounded-xl px-3 py-2 text-left text-[12.5px] transition-colors"
                >
                  <Sparkles className="text-primary size-4 shrink-0" />
                  <span>
                    Connect Claude to keep only important mail here and archive the ads.
                  </span>
                </button>
              )}

              <div className="shrink-0 p-4">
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

              <div
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
                onScroll={(e) => {
                  const el = e.currentTarget;
                  // A screenful of slack, so the next page is usually already
                  // in place by the time you reach the end of this one.
                  if (el.scrollHeight - el.scrollTop - el.clientHeight < 600)
                    void loadMore();
                }}
              >
                <MailList
                  messages={messages}
                  selected={selected?.gmail_message_id ?? null}
                  onSelect={open}
                  loadingMore={loadingMore}
                />
              </div>
            </Tabs>
          )}
          </Glass>
        </ResizablePanel>

        <ResizableHandle withHandle />

        <ResizablePanel id="detail" className="h-full" defaultSize="48" minSize="30">
          <Glass
            as="div"
            tone="dark"
            refract={false}
            saturation={100}
            fallbackBlur={20}
            radius={0}
            className="h-full border-0 [--g-bg:var(--glass-bg)] [box-shadow:none]"
          >
          {/* Keyed on whatever is actually being shown, so the pane replays its
              entrance when you move to a different message, sender or rule —
              but sits still while you scroll or act on the one you're reading.
              The children all root at `h-full`, so this wrapper has to as
              well or the column collapses to its content. */}
          <div
            key={`${view}:${selected?.gmail_message_id ?? senderSel?.sender_email ?? ruleSel?.target ?? "none"}`}
            className="animate-pane-in h-full"
          >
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
          ) : view === "settings" ? (
            <Placeholder text="Claude reads each new email's sender, subject and preview, and decides whether it's important, everyday, or a promotion to archive." />
          ) : view === "gatekeeper" ? (
            senderSel ? (
              <GatekeeperDetail sender={senderSel} onDecided={refresh} />
            ) : (
              <Placeholder text="Pick a sender to see what they've been sending." />
            )
          ) : openFolderId !== null ? (
            openFolder && senderSel ? (
              <FolderDetail
                folder={openFolder}
                sender={senderSel}
                onChanged={refresh}
              />
            ) : (
              <Placeholder
                text={`Pick a sender to read what's collected in ${openFolder?.name ?? "this folder"}.`}
              />
            )
          ) : (
            <MailDisplay
              message={selected}
              body={body}
              onChanged={refresh}
              onClose={() => setSelected(null)}
            />
          )}
          </div>
          </Glass>
        </ResizablePanel>
      </ResizablePanelGroup>
      <Toaster position="bottom-center" />
      <ConfirmDialog />
      <PromptDialog />
      <FolderPickerDialog onFoldersChanged={refresh} />
    </>
  );
}

function Placeholder({ text }: { text: string }) {
  return (
    <div className="flex h-full flex-col">
      {/* Empty, but it still carries the header shell: the divider is what ties
          the three columns together, and it shouldn't stop at the last pane
          just because there's nothing selected yet. */}
      <PaneHeaderShell />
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
