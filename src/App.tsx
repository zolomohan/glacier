import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { listen } from '@tauri-apps/api/event';
import { AnimatePresence, motion } from 'motion/react';
import { Sidebar, folderOf, type Route } from './components/Sidebar';
import { Toasts } from './components/Toasts';
import { Icon } from './components/Icon';
import { Button } from './components/ui';
import { Splash } from './components/Splash';
import { AddAccount, type Adding } from './components/AddAccount';
import { AgentGrip, useAgentWidth } from './components/AgentGrip';
import { AgentPopup, useAgentFloating } from './components/AgentPopup';
import { SidebarControl } from './components/Shell';
import { EmailDrag } from './components/EmailDrag';
import { Tooltips } from './components/Tooltips';
import type { ReaderEmail } from './components/Reader';
import { Chat } from './screens/Chat';
import { Mailbox, type MailView } from './screens/Mailbox';
import { Settings, type Section } from './screens/Settings';
import { api, errorText, isDesktop, PRIORITY_LABEL, PROVIDER_NAME, type Priority, type AccountInfo, type AiInfo, type Counts, type EmailRow, type Folder, type SmartRule, type SyncProgress } from './lib/api';
import { addToSelection, ALL, ask, bringEmails, forgetAccountChats, fullId, newChat, openChats, pickEmails, prefill, setAccountIds } from './lib/chat';
import { setEmailDrop } from './lib/dragEmail';
import { useMediaQuery } from './lib/media';
import { ease } from './lib/motion';
import { toast, toastError } from './lib/toasts';

/** How often new mail is fetched and sorted while the app is open. */
const BACKGROUND_SYNC_MS = 3 * 60 * 1000;

/** Too narrow for the sidebar to stand beside the panel: it slides over it. */
const DRAWER = '(max-width: 880px)';
const SIDEBAR_KEY = 'glacier.sidebar';
/** Too narrow for mail and the agent side by side: the agent slides over. */
const AGENT_OVER = '(max-width: 1000px)';
const AGENT_KEY = 'glacier.agent';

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
  id: fullId(e.id),
  account: e.account,
  fromName: e.from_name,
  from: e.from,
  subject: e.subject,
  receivedAt: e.received_at,
  unread: e.unread,
  starred: e.starred,
  category: e.category,
  reason: e.reason,
  priority: e.priority ?? null,
});

export default function App() {
  const [booted, setBooted] = useState(false);
  const [adding, setAdding] = useState<Adding | null>(null);
  const [anyone, setAnyone] = useState(false);
  const connected = useRef<(a: AccountInfo) => void>(() => {});
  return (
    <>
      <Main
        booted={booted}
        onBooted={() => setBooted(true)}
        adding={adding !== null}
        onAdd={setAdding}
        onAnyone={setAnyone}
        connected={connected}
      />
      <AddAccount adding={adding} first={!anyone} onClose={() => setAdding(null)} onConnected={(a) => connected.current(a)} />
      <Splash ready={booted} />
    </>
  );
}

function Main({
  booted,
  onBooted,
  adding,
  onAdd,
  onAnyone,
  connected,
}: {
  booted: boolean;
  onBooted: () => void;
  /** The screens that add an account are over this one. */
  adding: boolean;
  onAdd: (adding: Adding) => void;
  /** Whether there's an account at all. */
  onAnyone: (anyone: boolean) => void;
  /** Set here to what takes in an account that has just signed in. */
  connected: MutableRefObject<(account: AccountInfo) => void>;
}) {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [accounts, setAccounts] = useState<AccountInfo[]>([]);
  /** Every account together, which is how the app opens, or only `account`. */
  const [together, setTogether] = useState(true);
  const all = together && accounts.length > 1;
  const [ai, setAi] = useState<AiInfo | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [rules, setRules] = useState<SmartRule[]>([]);
  const [route, setRoute] = useState<Route>('mail');
  const [theme, setTheme] = useState<Theme>(initialTheme);
  /** The accounts being checked for mail, and how far along each is. */
  const [syncingAll, setSyncingAll] = useState<string[]>([]);
  const [progressAll, setProgressAll] = useState<Record<string, SyncProgress>>({});
  const [refreshKey, setRefreshKey] = useState(0);
  /** An email opened from the chat, to read where mail is read. */
  const [peek, setPeek] = useState<ReaderEmail | null>(null);
  const [settings, setSettings] = useState<Section | null>(null);
  const over = useMediaQuery(AGENT_OVER);
  const [agentOver, setAgentOver] = useState(false);
  const [agentOpen, setAgentOpen] = useState(() => {
    try {
      return localStorage.getItem(AGENT_KEY) !== 'hidden';
    } catch {
      return true;
    }
  });
  const [agentWidth, setAgentWidth] = useAgentWidth();
  const [floating, setFloating] = useAgentFloating();
  /** The sidebar has no room to stand, so it slides over the mail. */
  const sliding = over && !floating;
  const agentShown = sliding ? agentOver : agentOpen;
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

  const keepAgent = (open: boolean) => {
    if (sliding) return setAgentOver(open);
    setAgentOpen(open);
    try {
      localStorage.setItem(AGENT_KEY, open ? 'shown' : 'hidden');
    } catch {
      /* this visit only */
    }
  };
  const hideAgent = () => keepAgent(false);
  /** Moves the agent between the side and the corner, open where it lands. */
  const floatAgent = (on: boolean) => {
    setFloating(on);
    setAgentOver(!on && over);
    setAgentOpen(true);
    try {
      localStorage.setItem(AGENT_KEY, 'shown');
    } catch {
      /* this visit only */
    }
  };
  /** Brings the agent up, ready to be written to. */
  const showAgent = () => {
    setDrawerOpen(false);
    keepAgent(true);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus({ preventScroll: true }));
  };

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

  /** What's on screen, all accounts or one, for answers that arrive after a switch. */
  const scope = all ? ALL : (account?.email ?? null);
  const onScreen = useRef<string | null>(null);
  onScreen.current = scope;
  setAccountIds(Object.fromEntries(accounts.map((a) => [a.email, a.id])));

  const loadAccounts = useCallback(async () => {
    try {
      const now = await api.listAccounts();
      setAccounts(now);
      setAccount((was) => now.find((a) => a.email === was?.email) ?? was);
    } catch {
      /* the switcher keeps what it had */
    }
  }, []);

  /** Everything the sidebar counts. */
  const loadSide = useCallback(async () => {
    void loadAccounts();
    const of = onScreen.current;
    try {
      const every = of === ALL;
      const [c, f, r] = await Promise.all([api.counts(every), api.listFolders(every), api.listSmartRules(every)]);
      if (of !== onScreen.current) return;
      setCounts(c);
      setFolders(f);
      setRules(r);
    } catch {
      /* the sidebar keeps what it had */
    }
  }, [loadAccounts]);

  const mailChanged = useCallback(() => {
    setRefreshKey((k) => k + 1);
    void loadSide();
  }, [loadSide]);

  // Launch: one call opens the account, and only then do the screens ask
  // for anything, so the Keychain is read once.
  useEffect(() => {
    if (!isDesktop) return onBooted();
    api
      .currentAccount()
      .then(async (a) => {
        // Both before the first screen, so it doesn't open on one account
        // and then turn into all of them.
        if (a) setAccounts(await api.listAccounts().catch(() => [a]));
        setAccount(a);
      })
      .catch(() => {})
      .finally(onBooted);
    void loadAi();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAi]);

  useEffect(() => {
    if (!account) return;
    void loadSide();
    void openChats(scope ?? account.email, account.email);
    if (!account.initial_sync_done) void sync(account);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, account?.email]);

  // The chat changed something in the mailbox.
  useEffect(() => {
    if (!isDesktop) return;
    const un = listen('mail-changed', mailChanged);
    return () => void un.then((f) => f());
  }, [mailChanged]);

  useEffect(() => {
    if (!isDesktop) return;
    const un = listen<SyncProgress>('sync-progress', (e) => setProgressAll((all) => ({ ...all, [e.payload.account]: e.payload })));
    return () => void un.then((f) => f());
  }, []);

  const running = useRef(new Set<string>());
  const sync = async (of: AccountInfo, quiet = false) => {
    const { email } = of;
    if (running.current.has(email)) return;
    running.current.add(email);
    setSyncingAll([...running.current]);
    try {
      const report = await api.syncNow(email);
      if (onScreen.current === ALL || email === onScreen.current) mailChanged();
      else void loadAccounts();
      const where = accounts.length > 1 ? ` in ${email}` : '';
      if (report.triage_error && !quiet) toastError(`Claude couldn't sort new mail${where}: ${report.triage_error}`);
      else if (report.promotions > 0 || report.filed > 0) {
        const bits = [
          report.promotions > 0 && `moved ${report.promotions.toLocaleString()} email${report.promotions === 1 ? '' : 's'} to Junk`,
          report.filed > 0 && `filed ${report.filed.toLocaleString()} into your folders`,
        ].filter(Boolean);
        toast(`Claude ${bits.join(' and ')}${where}`);
      }
    } catch (e) {
      if (!quiet) toastError(errorText(e));
      // It may be that the account needs signing in to again.
      void loadAccounts();
    } finally {
      running.current.delete(email);
      setSyncingAll([...running.current]);
      setProgressAll(({ [email]: _, ...rest }) => rest);
    }
  };

  /** Checks every account, the one on screen first and one after another. */
  const syncAll = async (quiet = false) => {
    if (!account) return;
    await sync(account, quiet);
    const every = await api.listAccounts().catch(() => accounts);
    for (const a of every) if (a.email !== account.email) await sync(a, quiet || !all);
  };
  const syncFn = useRef(syncAll);
  syncFn.current = syncAll;
  const anyAccount = account !== null;
  useEffect(() => {
    if (!anyAccount) return;
    void syncFn.current(true);
    const t = window.setInterval(() => void syncFn.current(true), BACKGROUND_SYNC_MS);
    return () => window.clearInterval(t);
  }, [anyAccount]);

  const go = (to: Route) => {
    setPeek(null);
    setDrawerOpen(false);
    setRoute(to);
  };

  const startChat = () => {
    newChat();
    showAgent();
  };

  const makeFolder = () => {
    showAgent();
    prefill('Make a folder for ');
  };

  // ⌘K opens a fresh chat from anywhere, ⌘, the settings, / the search,
  // and [ and ] put the left and right sidebars away or bring them back.
  useEffect(() => {
    if (!account || adding) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const act =
        mod && e.key.toLowerCase() === 'k' ? startChat
        : mod && e.key === ',' ? () => setSettings('claude')
        : mod || e.altKey || typing(e) || settings ? null
        : e.key === '/' ? () => go('search')
        : e.key === '[' ? toggleSidebar
        : e.key === ']' ? () => (agentShown ? hideAgent() : showAgent())
        : e.key === 'Escape' && sliding && agentOver ? hideAgent
        : e.key === 'Escape' && drawerOpen ? () => setDrawerOpen(false)
        : null;
      if (!act) return;
      e.preventDefault();
      act();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [account, adding, settings, drawerOpen, toggleSidebar, sliding, agentShown]);

  /** Hands emails to the chat that's open beside it, or to a new one
   *  when the agent was put away. */
  const askAbout = (emails: ReaderEmail[]) => {
    const picked = emails.map((e) => ({ id: e.id, from: e.fromName || e.from, subject: e.subject ?? '' }));
    if (agentShown) pickEmails(picked);
    else bringEmails(picked);
    showAgent();
  };

  // Emails and folders dragged onto the agent join the chat that's open.
  useEffect(() =>
    setEmailDrop((carried) => {
      addToSelection(carried);
      showAgent();
    }),
  );

  const askAttachment = (email: ReaderEmail, filename: string) => {
    askAbout([email]);
    prefill(`What's in ${filename}?`);
  };

  const openPeek = (email: ReaderEmail) => {
    setAgentOver(false);
    setPeek(email);
  };

  const peekId = async (id: string) => {
    try {
      const row = await api.chatEmail(fullId(id));
      if (row) openPeek(fromRow(row));
      else toastError("That email isn't in pgeon's copy of your mail any more.");
    } catch (e) {
      toastError(errorText(e));
    }
  };

  /** Mail like these gets this priority, now and from now on. The emails
   *  themselves are set already; Claude finds the rest and keeps a rule. */
  const prioritize = (emails: ReaderEmail[], level: Priority) => {
    bringEmails(
      emails.map((e) => ({ id: e.id, from: e.fromName ? `${e.fromName} <${e.from}>` : e.from, subject: e.subject ?? '' })),
    );
    showAgent();
    const these = emails.length > 1 ? 'these' : 'this';
    void ask(
      level === 'normal'
        ? `Give emails like ${these} normal priority. Remove any priority rule that covers them, and set the similar ones in my mail back to normal.`
        : `Give emails like ${these} ${PRIORITY_LABEL[level]} priority. Find the similar ones in my mail, set them to ${PRIORITY_LABEL[level]}, and keep a priority rule so new ones get it too.`,
    );
  };

  const discard = (emails: ReaderEmail[]) => {
    bringEmails(
      emails.map((e) => ({ id: e.id, from: e.fromName ? `${e.fromName} <${e.from}>` : e.from, subject: e.subject ?? '' })),
    );
    showAgent();
    void ask(emails.length > 1 ? DISCARD.replace('like this', 'like these') : DISCARD);
  };

  /** Puts an account on screen, or all of them: the mail, folders and chats. */
  const show = (to: AccountInfo, every: boolean) => {
    if (every !== all || (!every && to.email !== account?.email)) {
      setCounts(null);
      setFolders([]);
      setRules([]);
      go('mail');
    }
    setTogether(every);
    setAccount(to);
  };

  const switchTo = async (to: AccountInfo) => {
    if (!all && to.email === account?.email) return;
    try {
      show(await api.switchAccount(to.email), false);
    } catch (e) {
      toastError(errorText(e));
    }
  };

  /** A new account, or one just signed in to again. A new one joins the rest,
   *  so its mail shows among theirs. */
  connected.current = (a: AccountInfo) => {
    setSettings(null);
    const isNew = !accounts.some((x) => x.email === a.email);
    if (isNew) setAccounts([...accounts, a]);
    show(a, isNew ? accounts.length > 0 : all);
    void loadAccounts();
    void sync(a);
  };

  const disconnect = async (gone: AccountInfo) => {
    try {
      await api.disconnectAccount(gone.email);
      forgetAccountChats(gone.email);
      const left = await api.currentAccount();
      const rest = await api.listAccounts();
      setAccounts(rest);
      if (left) show(left, together && rest.length > 1);
      else setAccount(null);
      if (!left) setSettings(null);
      // The folder that was open may have been only that account's.
      if (all && left) {
        go('mail');
        mailChanged();
      }
    } catch (e) {
      toastError(errorText(e));
    }
  };

  // A picture may have been chosen there.
  useEffect(() => {
    if (!adding && onScreen.current) void loadAccounts();
  }, [adding, loadAccounts]);

  // With no account there is nothing to show but how to add one.
  const anyone = account !== null;
  useEffect(() => {
    onAnyone(anyone);
    if (booted && !anyone) onAdd({});
  }, [booted, anyone, onAdd, onAnyone]);

  if (!booted || !account) return <div className="boot" />;

  const syncing = all ? syncingAll.length > 0 : syncingAll.includes(account.email);
  const progress = all
    ? Object.values(progressAll).find((p) => p.stage !== 'done')
    : progressAll[account.email];
  const signedOut = all ? accounts.filter((a) => a.needs_sign_in) : account.needs_sign_in ? [account] : [];

  const folderId = folderOf(route);
  const folder = folderId !== null ? folders.find((f) => f.id === folderId) : undefined;

  const sidebar = (
    <Sidebar
      route={route}
      onNavigate={go}
      onNewChat={startChat}
      account={account}
      accounts={accounts}
      onSwitch={(a) => void switchTo(a)}
      all={all}
      onAll={() => !all && show(account, true)}
      onAdd={() => onAdd({})}
      counts={counts}
      folders={folders}
      rules={rules}
      syncing={syncing}
      status={progress && progress.stage !== 'done' && <SyncStatus progress={progress} />}
      onSync={() => void syncAll()}
      theme={theme}
      onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
      onOpenSettings={() => setSettings('claude')}
      onMakeFolder={makeFolder}
      onAskFolder={(f) => {
        addToSelection({ folders: [f.name] });
        showAgent();
      }}
      onFoldersChanged={mailChanged}
    />
  );

  const agent = (
    // The left sidebar's button belongs to the mail panel alone.
    <SidebarControl.Provider value={{ hidden: false, show: toggleSidebar }}>
      <Chat
        ai={ai}
        onAiChanged={loadAi}
        onOpenSettings={setSettings}
        onOpenEmail={(e) => openPeek(fromRow(e))}
        onOpenEmailId={(id) => void peekId(id)}
        onClose={hideAgent}
        floating={floating}
        onFloat={floatAgent}
      />
    </SidebarControl.Provider>
  );

  return (
    <SidebarControl.Provider value={{ hidden: drawer || collapsed, show: toggleSidebar }}>
      <div className={`app ${drawer ? 'is-drawer' : ''} ${sidebarHidden ? 'is-bare' : ''} ${floating && !agentShown ? 'has-agent-bubble' : ''}`}>
        {!drawer && !collapsed && sidebar}
        <main className="main">
          <div className="stage">
            <div className={`panel mail-panel ${agentShown || floating ? '' : 'has-agent-button'}`}>
              {signedOut.map((a) => (
                <div className="sign-in-bar" role="status" key={a.email}>
                  <Icon name="alert-circle" size={14} strokeWidth={2.2} />
                  <p>Sign in to {all ? a.email : PROVIDER_NAME[a.provider]} again to get new mail</p>
                  <Button tone="primary" size="sm" onClick={() => onAdd({ again: a })}>
                    Sign in
                  </Button>
                </div>
              ))}
              {!agentShown && !floating && (
                <button className="round is-md agent-button" onClick={showAgent} aria-label="Show agent" data-tip="Show agent" data-tip-key="]">
                  <Icon name="mouse-pointer-2" size={14} strokeWidth={2.2} />
                </button>
              )}
              <Mailbox
                key={`${scope} ${route === 'search' ? 'search' : 'mail'}`}
                view={folderId !== null ? { folder: folderId } : route === 'search' ? 'mail' : (route as MailView)}
                all={all}
                searching={route === 'search'}
                counts={counts}
                onNavigate={go}
                folder={folder}
                folders={folders}
                rules={rules.filter((r) => folder?.ids.includes(r.folderId))}
                refreshKey={refreshKey}
                onAsk={askAbout}
                onDiscard={discard}
                onPrioritize={prioritize}
                onAskAttachment={askAttachment}
                onCountsChanged={loadSide}
                peek={peek}
              />
            </div>
            {agentShown && !over && !floating && (
              <>
                <AgentGrip width={agentWidth} onWidth={setAgentWidth} />
                <aside className="panel agent-side" aria-label="Agent" style={{ width: agentWidth }}>
                  {agent}
                </aside>
              </>
            )}
          </div>
        </main>
        <AnimatePresence>
          {sliding && agentOver && (
            <motion.div
              key="agent"
              className="drawer-scrim"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              onMouseDown={(e) => e.target === e.currentTarget && hideAgent()}
            >
              <motion.aside
                className="drawer is-right"
                aria-label="Agent"
                initial={{ x: '100%' }}
                animate={{ x: 0 }}
                exit={{ x: '100%' }}
                transition={ease}
              >
                {agent}
              </motion.aside>
            </motion.div>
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
        {floating && (
          <AgentPopup open={agentShown} onOpen={showAgent}>
            {agent}
          </AgentPopup>
        )}
        <Settings
          section={settings}
          onSection={setSettings}
          ai={ai}
          onAiChanged={loadAi}
          accounts={accounts}
          onDisconnect={(a) => void disconnect(a)}
          onAdd={() => onAdd({})}
          onSignIn={(a) => onAdd({ again: a })}
          onPicture={() => void loadAccounts()}
          theme={theme}
          onTheme={setTheme}
          onRulesChanged={loadSide}
        />
        <EmailDrag agentShown={agentShown} floating={floating} />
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
