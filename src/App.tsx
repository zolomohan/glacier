import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { AnimatePresence, motion } from 'motion/react';
import { Sidebar, folderOf, type Route } from './components/Sidebar';
import { Toasts } from './components/Toasts';
import { Icon } from './components/Icon';
import { Button } from './components/ui';
import { Mark } from './components/Mark';
import { AgentDock } from './components/AgentDock';
import { Footer, SidebarControl } from './components/Shell';
import { Tooltips } from './components/Tooltips';
import { Reader, type ReaderEmail } from './components/Reader';
import { Chat } from './screens/Chat';
import { Mailbox, type MailView } from './screens/Mailbox';
import { Settings, type Section } from './screens/Settings';
import { api, errorText, isDesktop, type AccountInfo, type AiInfo, type Counts, type EmailRow, type Folder, type SmartRule, type SyncProgress } from './lib/api';
import { ask, bringEmails, newChat, pickEmails, prefill, restoreLastChat } from './lib/chat';
import { useMediaQuery } from './lib/media';
import { ease } from './lib/motion';
import { toast, toastError } from './lib/toasts';

/** How often new mail is fetched and sorted while the app is open. */
const BACKGROUND_SYNC_MS = 3 * 60 * 1000;

/** Too narrow for the sidebar to stand beside the panel: it slides over it. */
const DRAWER = '(max-width: 880px)';
const SIDEBAR_KEY = 'glacier.sidebar';

const THEME_KEY = 'glacier.appearance';
type Theme = 'light' | 'dark';
const initialTheme = (): Theme => {
  try {
    const t = localStorage.getItem(THEME_KEY);
    if (t === 'light' || t === 'dark') return t;
  } catch {
    /* fall through */
  }
  return 'dark';
};

const typing = (e: KeyboardEvent) =>
  e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));

/** What "Discard emails like this" asks Claude to do. */
const DISCARD =
  'Discard emails like this. Find the similar ones in my mail, put them all in a Junk section that fits, and keep any new ones out of my inbox from now on.';

const fromRow = (e: EmailRow): ReaderEmail => ({
  id: e.id,
  fromName: e.from_name,
  from: e.from,
  subject: e.subject,
  receivedAt: e.received_at,
  unread: e.unread,
  starred: e.starred,
  category: e.category,
  reason: e.reason,
});

export default function App() {
  const [booted, setBooted] = useState(false);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [ai, setAi] = useState<AiInfo | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [rules, setRules] = useState<SmartRule[]>([]);
  const [route, setRoute] = useState<Route>('chat');
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [syncing, setSyncing] = useState(false);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [connecting, setConnecting] = useState(false);
  /** An email opened from the chat, read beside it. */
  const [peek, setPeek] = useState<ReaderEmail | null>(null);
  const [settings, setSettings] = useState<Section | null>(null);
  const [dock, setDock] = useState(false);
  const drawer = useMediaQuery(DRAWER);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_KEY) === 'hidden';
    } catch {
      return false;
    }
  });
  const sidebarHidden = drawer ? !drawerOpen : collapsed;
  const toggleSidebar = useCallback(() => {
    if (drawer) return setDrawerOpen((o) => !o);
    setCollapsed((c) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, c ? 'shown' : 'hidden');
      } catch {
        /* this visit only */
      }
      return !c;
    });
  }, [drawer]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* this visit only */
    }
  }, [theme]);

  const loadAi = useCallback(async () => {
    try {
      setAi(await api.aiStatus());
    } catch (e) {
      toastError(errorText(e));
    }
  }, []);

  /** Everything the sidebar counts. */
  const loadSide = useCallback(async () => {
    try {
      const [c, f, r] = await Promise.all([api.counts(), api.listFolders(), api.listSmartRules()]);
      setCounts(c);
      setFolders(f);
      setRules(r);
    } catch {
      /* the sidebar keeps what it had */
    }
  }, []);

  const mailChanged = useCallback(() => {
    setRefreshKey((k) => k + 1);
    void loadSide();
  }, [loadSide]);

  // Launch: one call opens the account, and only then do the screens ask
  // for anything, so the Keychain is read once.
  useEffect(() => {
    if (!isDesktop) return setBooted(true);
    api
      .currentAccount()
      .then((a) => setAccount(a))
      .catch(() => {})
      .finally(() => setBooted(true));
    void loadAi();
  }, [loadAi]);

  useEffect(() => {
    if (!account) return;
    void loadSide();
    void restoreLastChat();
    if (!account.initial_sync_done) void sync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.email]);

  // The chat changed something in Gmail.
  useEffect(() => {
    if (!isDesktop) return;
    const un = listen('mail-changed', mailChanged);
    return () => void un.then((f) => f());
  }, [mailChanged]);

  useEffect(() => {
    if (!isDesktop) return;
    const un = listen<SyncProgress>('sync-progress', (e) => setProgress(e.payload));
    return () => void un.then((f) => f());
  }, []);

  const syncingRef = useRef(false);
  const sync = async (quiet = false) => {
    if (!account || syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const report = await api.syncNow();
      mailChanged();
      if (report.triage_error && !quiet) toastError(`Claude couldn't sort new mail: ${report.triage_error}`);
      else if (report.promotions > 0 || report.filed > 0) {
        const bits = [
          report.promotions > 0 && `moved ${report.promotions.toLocaleString()} email${report.promotions === 1 ? '' : 's'} to Junk`,
          report.filed > 0 && `filed ${report.filed.toLocaleString()} into your folders`,
        ].filter(Boolean);
        toast(`Claude ${bits.join(' and ')}`);
      }
      if (!account.initial_sync_done) setAccount(await api.currentAccount());
    } catch (e) {
      if (!quiet) toastError(errorText(e));
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      setProgress(null);
    }
  };
  const syncFn = useRef(sync);
  syncFn.current = sync;
  useEffect(() => {
    if (!account?.initial_sync_done) return;
    const t = window.setInterval(() => void syncFn.current(true), BACKGROUND_SYNC_MS);
    return () => window.clearInterval(t);
  }, [account?.email, account?.initial_sync_done]);

  const go = (to: Route) => {
    setPeek(null);
    setDrawerOpen(false);
    if (to === 'chat') setDock(false);
    setRoute(to);
  };

  const startChat = () => {
    newChat();
    go('chat');
  };

  const makeFolder = () => {
    go('chat');
    prefill('Make a folder for ');
  };

  // ⌘K opens a fresh chat from anywhere, ⌘, the settings, / the search,
  // and [ puts the sidebar away or brings it back.
  useEffect(() => {
    if (!account) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const act =
        mod && e.key.toLowerCase() === 'k' ? startChat
        : mod && e.key === ',' ? () => setSettings('claude')
        : mod || e.altKey || typing(e) || settings ? null
        : e.key === '/' ? () => go('search')
        : e.key === '[' ? toggleSidebar
        : e.key === 'Escape' && drawerOpen ? () => setDrawerOpen(false)
        : null;
      if (!act) return;
      e.preventDefault();
      act();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [account, settings, drawerOpen, toggleSidebar]);

  /** From a mail screen this docks a new chat about the email beside it;
   *  from the chat it asks in the conversation that's open. */
  const askAbout = (email: ReaderEmail) => {
    const picked = [{ id: email.id, from: email.fromName || email.from, subject: email.subject ?? '' }];
    if (route === 'chat') return pickEmails(picked);
    bringEmails(picked);
    setDock(true);
  };

  const askAttachment = (email: ReaderEmail, filename: string) => {
    askAbout(email);
    prefill(`What's in ${filename}?`);
  };

  const peekId = async (id: string) => {
    try {
      const row = await api.chatEmail(id);
      if (row) setPeek(fromRow(row));
      else toastError("That email isn't in Glacier's copy of your mail any more.");
    } catch (e) {
      toastError(errorText(e));
    }
  };

  const discard = (email: ReaderEmail) => {
    bringEmails([{ id: email.id, from: email.fromName ? `${email.fromName} <${email.from}>` : email.from, subject: email.subject ?? '' }]);
    go('chat');
    void ask(DISCARD);
  };

  const connect = async () => {
    setConnecting(true);
    try {
      setAccount(await api.connectAccount());
    } catch (e) {
      toastError(errorText(e));
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    if (!account) return;
    try {
      await api.disconnectAccount(account.email);
      setAccount(await api.currentAccount());
      newChat();
      setSettings(null);
      go('chat');
    } catch (e) {
      toastError(errorText(e));
    }
  };

  if (!booted) return <div className="boot" />;
  if (!account) return <Welcome onConnect={connect} connecting={connecting} />;

  const folderId = folderOf(route);
  const folder = folderId !== null ? folders.find((f) => f.id === folderId) : undefined;

  const openPeek = (email: ReaderEmail) => {
    if (route !== 'chat') go('chat');
    setPeek(email);
  };

  const sidebar = (
    <Sidebar
      route={route}
      onNavigate={go}
      onNewChat={startChat}
      account={account}
      counts={counts}
      folders={folders}
      rules={rules}
      syncing={syncing}
      onSync={() => void sync()}
      theme={theme}
      onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
      onOpenSettings={() => setSettings('claude')}
      onMakeFolder={makeFolder}
    />
  );

  return (
    <SidebarControl.Provider value={{ hidden: drawer || collapsed, show: toggleSidebar }}>
      <div className={`app ${drawer ? 'is-drawer' : ''} ${sidebarHidden ? 'is-bare' : ''}`}>
        {!drawer && !collapsed && sidebar}
        <main className="main">
          <div className="panel">
            {route === 'chat' ? (
              <div className={`chat-layout ${peek ? 'has-peek' : ''}`}>
                <Chat
                  ai={ai}
                  onAiChanged={loadAi}
                  onOpenSettings={setSettings}
                  onOpenEmail={(e) => setPeek(fromRow(e))}
                  onOpenEmailId={(id) => void peekId(id)}
                />
                <AnimatePresence>
                  {peek && (
                    <motion.aside
                      className="chat-peek"
                      initial={{ opacity: 0, x: 24 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: 24 }}
                      transition={ease}
                    >
                      <Reader
                        email={peek}
                        onGone={() => {
                          setPeek(null);
                          mailChanged();
                        }}
                        onChanged={(p) => {
                          setPeek((e) => (e ? { ...e, ...p } : e));
                          void loadSide();
                        }}
                        onAsk={askAbout}
                        onDiscard={discard}
                        onAskAttachment={askAttachment}
                        onClose={() => setPeek(null)}
                      />
                    </motion.aside>
                  )}
                </AnimatePresence>
              </div>
            ) : (
              <Mailbox
                key={route === 'search' ? 'search' : 'mail'}
                view={folderId !== null ? { folder: folderId } : route === 'search' ? 'important' : (route as MailView)}
                searching={route === 'search'}
                counts={counts}
                onNavigate={go}
                folder={folder}
                rule={folderId !== null ? rules.find((r) => r.folderId === folderId) : undefined}
                refreshKey={refreshKey}
                onAsk={askAbout}
                onDiscard={discard}
                onAskAttachment={askAttachment}
                onCountsChanged={loadSide}
              />
            )}
          </div>
          <Footer
            status={progress && progress.stage !== 'done' && <SyncStatus progress={progress} />}
            agentOpen={dock}
            onAgent={() => {
              if (route === 'chat') document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus();
              else setDock((o) => !o);
            }}
            onChatOpened={() => route !== 'chat' && setDock(true)}
          />
        </main>
        <AnimatePresence>
          {dock && route !== 'chat' && (
            <AgentDock
              ai={ai}
              onAiChanged={loadAi}
              onMinimize={() => setDock(false)}
              onClose={() => setDock(false)}
              onExpand={() => go('chat')}
              onOpenEmail={(e) => openPeek(fromRow(e))}
              onOpenEmailId={(id) => {
                go('chat');
                void peekId(id);
              }}
            />
          )}
          {drawer && drawerOpen && (
            <motion.div
              key="drawer"
              className="drawer-scrim"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              onMouseDown={(e) => e.target === e.currentTarget && setDrawerOpen(false)}
            >
              <motion.div className="drawer" initial={{ x: '-100%' }} animate={{ x: 0 }} exit={{ x: '-100%' }} transition={ease}>
                {sidebar}
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
        <Settings
          section={settings}
          onSection={setSettings}
          ai={ai}
          onAiChanged={loadAi}
          account={account}
          onDisconnect={disconnect}
          theme={theme}
          onTheme={setTheme}
          onRulesChanged={loadSide}
        />
        <Toasts />
        <Tooltips />
      </div>
    </SidebarControl.Provider>
  );
}

function SyncStatus({ progress }: { progress: SyncProgress }) {
  const text =
    progress.stage === 'listing'
      ? `Looking for new mail… ${progress.found.toLocaleString()} found`
      : progress.stage === 'fetching'
        ? `Fetching ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}`
        : progress.stage === 'classifying'
          ? `Sorting ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}`
          : progress.stage === 'applying'
            ? `Filing ${progress.count.toLocaleString()} emails`
            : '';
  return (
    <>
      <Icon name="refresh-cw" size={12} className="spin" />
      {text}
    </>
  );
}

function Welcome({ onConnect, connecting }: { onConnect: () => void; connecting: boolean }) {
  return (
    <div className="welcome-screen">
      <div className="titlebar-drag" data-tauri-drag-region />
      <motion.div className="welcome-card" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={ease}>
        <Mark size={48} />
        <h1>Glacier</h1>
        <p>
          Email with Claude at the centre. It reads every new message, shows you only what matters, keeps ads out of sight, and
          does the tidying when you ask.
        </p>
        <Button tone="primary" size="lg" icon="mail" onClick={onConnect} disabled={connecting}>
          {connecting ? 'Waiting for Google…' : 'Connect Gmail'}
        </Button>
        <small>Your mail stays in Gmail. Glacier keeps a local index on this Mac.</small>
      </motion.div>
      <Toasts />
    </div>
  );
}
