import { useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon';
import { CardArt } from './Mark';
import { MenuList, Popover, type MenuEntry } from './Popover';
import { CODES_FOLDER, JUNK_PREFIX, type AccountInfo, type Counts, type Folder, type Provider, type SmartRule } from '../lib/api';
import { dragToAgent } from '../lib/dragEmail';

/** Where the app is: a mail screen, search, or a folder by id. */
export type Route = 'search' | 'important' | 'archive' | 'sent' | `folder:${number}`;

export const folderRoute = (id: number): Route => `folder:${id}`;
export const folderOf = (route: Route): number | null => (route.startsWith('folder:') ? Number(route.slice(7)) : null);

const CARD_KEY = 'glacier.card.hidden';

/**
 * The column down the left: the account, then the mail Claude has sorted,
 * the folders it keeps, and Junk by section.
 */
export function Sidebar({
  route,
  onNavigate,
  onNewChat,
  account,
  accounts,
  onSwitch,
  onAdd,
  counts,
  folders,
  rules,
  syncing,
  status,
  onSync,
  theme,
  onToggleTheme,
  onOpenSettings,
  onMakeFolder,
}: {
  route: Route;
  onNavigate: (route: Route) => void;
  onNewChat: () => void;
  account: AccountInfo;
  /** Every connected account, the one on screen included. */
  accounts: AccountInfo[];
  onSwitch: (account: AccountInfo) => void;
  onAdd: (provider: Provider) => void;
  counts: Counts | null;
  folders: Folder[];
  rules: SmartRule[];
  syncing: boolean;
  /** How a check for new mail is going, while there is one. */
  status: ReactNode;
  onSync: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onMakeFolder: () => void;
}) {
  const smart = new Set(rules.map((r) => r.folderId));
  const codes = folders.find((f) => f.name === CODES_FOLDER);
  const own = folders.filter((f) => !f.name.startsWith(JUNK_PREFIX) && f.name !== 'Junk' && f !== codes);
  const junk = folders.filter((f) => f.name.startsWith(JUNK_PREFIX));
  // Folders Claude keeps filled by a rule of the user's, apart from the
  // folders and subfolders it files mail into as it goes.
  // A smart folder takes its subfolders with it into its section.
  const smartNames = own.filter((f) => smart.has(f.id)).map((f) => f.name);
  const underSmart = (f: Folder) => smartNames.some((n) => f.name === n || f.name.startsWith(`${n}/`));
  const smartOwn = own.filter(underSmart);
  const plain = own.filter((f) => !underSmart(f));
  const item = (id: Route, label: string, icon: string, count?: number, tip?: string, folder?: Folder) => (
    <NavItem key={id} label={label} icon={icon} count={count} tip={tip} drag={folder && [folder.name]} active={route === id} onClick={() => onNavigate(id)} />
  );
  const filled = (f: Folder) => (smart.has(f.id) ? 'Claude keeps this filled' : undefined);

  return (
    <aside className="sidebar" aria-label="Sidebar">
      <header className="side-head" data-tauri-drag-region>
        <AccountMenu
          account={account}
          accounts={accounts}
          onSwitch={onSwitch}
          onAdd={onAdd}
          syncing={syncing}
          onSync={onSync}
          theme={theme}
          onToggleTheme={onToggleTheme}
          onOpenSettings={onOpenSettings}
        />
        <button
          className={`round is-md ${route === 'search' ? 'is-open' : ''}`}
          onClick={() => onNavigate('search')}
          aria-label="Search"
          data-tip="Search your mail"
          data-tip-key="/"
        >
          <Icon name="search" size={14} strokeWidth={2.2} />
        </button>
        <button className="round is-md is-raised" onClick={onNewChat} aria-label="New chat" data-tip="New chat" data-tip-key="⌘K">
          <Icon name="square-pen" size={14} strokeWidth={2.2} />
        </button>
      </header>

      <div className="side-scroll">
        <nav className="nav" aria-label="Mail">
          {item('important', 'Important', 'inbox', counts?.important_unread)}
          {codes && item(folderRoute(codes.id), 'Codes', 'key-round', codes.unread_count, 'One-time codes and verification emails. Each moves to Junk after 3 days', codes)}
          {item('archive', 'Archive', 'archive')}
          {item('sent', 'Sent', 'send')}
        </nav>

        <NavGroup label="Smart folders" storageKey="smart">
          <FolderTree
            folders={smartOwn}
            route={route}
            onNavigate={onNavigate}
            tip={filled}
            storageKey="closedSmartFolders"
            groupOrphans
          />
          <NavItem label="New smart folder" icon="plus" onClick={onMakeFolder} tip="Ask Claude to make one" />
        </NavGroup>

        {plain.length > 0 && (
          <NavGroup label="Folders" storageKey="folders">
            <FolderTree folders={plain} route={route} onNavigate={onNavigate} tip={() => undefined} storageKey="closedFolders" />
          </NavGroup>
        )}

        {junk.length > 0 && (
          <NavGroup label="Junk" storageKey="junk">
            {junk.map((f) => item(folderRoute(f.id), f.name.slice(JUNK_PREFIX.length), 'ban', undefined, filled(f), f))}
          </NavGroup>
        )}
      </div>

      {status && <div className="side-status">{status}</div>}
      <SideCard onOpen={onMakeFolder} />
    </aside>
  );
}

/** Every path above a folder's, nearest first: "A/B/C" gives "A/B", "A". */
function ancestors(name: string): string[] {
  const parts = name.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, parts.length - 1 - i).join('/'));
}

/**
 * Folders with their subfolders tucked under them: "Receipts/Uber" sits
 * inside Receipts, named just "Uber". A folder with subfolders folds open
 * and shut, and remembers which.
 *
 * With `groupOrphans`, a folder whose parent isn't in this list still sits
 * under the parent's name, on a row that only folds.
 */
function FolderTree({
  folders,
  route,
  onNavigate,
  tip,
  storageKey,
  groupOrphans = false,
}: {
  folders: Folder[];
  route: Route;
  onNavigate: (route: Route) => void;
  tip: (f: Folder) => string | undefined;
  storageKey: string;
  groupOrphans?: boolean;
}) {
  const key = `glacier.nav.${storageKey}`;
  const byName = new Map<string, Folder | null>();
  for (const f of folders) {
    if (groupOrphans) for (const p of ancestors(f.name).reverse()) if (!byName.has(p)) byName.set(p, null);
    byName.set(f.name, f);
  }
  // A folder's parent is the nearest path above it that has a row.
  const children = new Map<string | null, string[]>();
  for (const name of byName.keys()) {
    const p = ancestors(name).find((a) => byName.has(a)) ?? null;
    children.set(p, [...(children.get(p) ?? []), name]);
  }
  const [closed, setClosed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) ?? '[]'));
    } catch {
      return new Set();
    }
  });
  const toggle = (name: string) => {
    const next = new Set(closed);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setClosed(next);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
    } catch {
      /* not kept */
    }
  };
  /** The folders under a name that's only a heading, for dragging them all. */
  const within = (name: string) => folders.map((f) => f.name).filter((n) => n.startsWith(`${name}/`));
  const render = (parent: string | null, depth: number): ReactNode =>
    (children.get(parent) ?? []).map((name) => {
      const f = byName.get(name);
      const kids = children.get(name)?.length ?? 0;
      const open = !closed.has(name);
      const id = f && folderRoute(f.id);
      return (
        <div key={name} role="group">
          <NavItem
            label={parent ? name.slice(parent.length + 1) : name}
            icon={kids && open ? 'folder-open' : 'folder'}
            count={f?.unread_count}
            tip={f ? tip(f) : undefined}
            depth={depth}
            drag={f ? [f.name] : within(name)}
            active={route === id}
            onClick={() => (id ? onNavigate(id) : toggle(name))}
            onToggle={kids ? () => toggle(name) : undefined}
            open={open}
          />
          {kids > 0 && open && render(name, depth + 1)}
        </div>
      );
    });
  return <>{render(null, 0)}</>;
}

function NavItem({
  label,
  icon,
  count,
  tip,
  active = false,
  depth = 0,
  drag,
  onToggle,
  open,
  onClick,
}: {
  label: string;
  icon: string;
  count?: number;
  tip?: string;
  active?: boolean;
  depth?: number;
  /** Full names of the folders it carries when dragged to the agent. */
  drag?: string[];
  onToggle?: () => void;
  open?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`nav-item ${active ? 'is-active' : ''}`}
      style={depth ? { paddingLeft: 8 + depth * 16 } : undefined}
      aria-current={active ? 'page' : undefined}
      aria-expanded={onToggle ? open : undefined}
      data-tip={tip}
      onClick={onClick}
      onPointerDown={drag && ((e) => dragToAgent(e, { folders: drag }))}
    >
      {onToggle ? (
        <span
          className="nav-twisty"
          role="button"
          aria-label={open ? 'Fold away' : 'Show subfolders'}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          <Icon name={icon} size={14} strokeWidth={2.2} />
        </span>
      ) : (
        <Icon name={icon} size={14} strokeWidth={2.2} />
      )}
      <span className="nav-label">{label}</span>
      {!!count && <span className="nav-count">{count > 999 ? '999+' : count}</span>}
      {onToggle && (
        <span
          className="nav-twisty nav-chevron"
          role="button"
          aria-label={open ? 'Fold away' : 'Show subfolders'}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} strokeWidth={2.2} />
        </span>
      )}
    </button>
  );
}

/** A run of the sidebar that folds away under its name, and stays folded. */
function NavGroup({ label, storageKey, children }: { label: string; storageKey: string; children: ReactNode }) {
  const key = `glacier.nav.${storageKey}`;
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(key) !== 'closed';
    } catch {
      return true;
    }
  });
  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem(key, open ? 'closed' : 'open');
    } catch {
      /* this visit only */
    }
  };
  return (
    <section className={`nav-group ${open ? '' : 'is-closed'}`}>
      <button className="nav-group-label" onClick={toggle} aria-expanded={open}>
        {label}
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
          <path d="M5.2 6.6c-.3-.4 0-.9.4-.9h4.8c.5 0 .7.5.4.9L8.4 9.9a.5.5 0 0 1-.8 0z" />
        </svg>
      </button>
      {/* 0fr to 1fr: the only height CSS can animate to without measuring. */}
      <div className="nav-fold">
        <nav className="nav" aria-label={label} inert={!open}>
          {children}
        </nav>
      </div>
    </section>
  );
}

function AccountMenu({
  account,
  accounts,
  onSwitch,
  onAdd,
  syncing,
  onSync,
  theme,
  onToggleTheme,
  onOpenSettings,
}: {
  account: AccountInfo;
  accounts: AccountInfo[];
  onSwitch: (account: AccountInfo) => void;
  onAdd: (provider: Provider) => void;
  syncing: boolean;
  onSync: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenSettings: () => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const name = account.display_name || account.email;
  const others = accounts.some((a) => a.email !== account.email && (a.unread > 0 || a.needs_sign_in));
  const switcher: MenuEntry[] = accounts.map((a) => ({
    id: a.email,
    label: a.email,
    icon: a.provider === 'icloud' ? 'cloud' : 'mail',
    detail: a.needs_sign_in ? 'Sign in' : a.unread > 0 ? (a.unread > 999 ? '999+' : String(a.unread)) : undefined,
    checked: a.email === account.email,
    run: () => onSwitch(a),
  }));
  return (
    <>
      <button
        ref={button}
        className={`account ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={account.email}
        aria-label={`${name}, account menu${others ? ', unread mail in another account' : ''}`}
      >
        <span className="account-mark" aria-hidden>
          {name.trim().slice(0, 2).toUpperCase()}
          {others && <i className="account-dot" />}
        </span>
        <span className="account-name">{name}</span>
        <Icon name={syncing ? 'refresh-cw' : 'chevron-down'} size={10} strokeWidth={3} className={syncing ? 'spin' : ''} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={button} width={270} label="Account menu">
        <MenuList
          onDone={() => setOpen(false)}
          entries={[
            ...switcher,
            { id: 'add-gmail', label: 'Add Gmail account…', icon: 'plus', separated: true, run: () => onAdd('gmail') },
            { id: 'add-icloud', label: 'Add iCloud account…', icon: 'plus', run: () => onAdd('icloud') },
            {
              id: 'settings',
              separated: true,
              label: 'Settings…',
              keys: ['⌘', ','],
              run: onOpenSettings,
            },
            {
              id: 'sync',
              label: syncing ? 'Checking mail…' : 'Check for new mail',
              separated: true,
              run: onSync,
            },
            {
              id: 'theme',
              label: theme === 'dark' ? 'Use light theme' : 'Use dark theme',
              run: onToggleTheme,
            },
          ]}
        />
      </Popover>
    </>
  );
}

/** One thing worth knowing about, until it's put away. */
function SideCard({ onOpen }: { onOpen: () => void }) {
  const [shown, setShown] = useState(() => {
    try {
      return localStorage.getItem(CARD_KEY) !== '1';
    } catch {
      return true;
    }
  });
  if (!shown) return null;
  return (
    <div className="side-card">
      <button className="side-card-open" onClick={onOpen}>
        <CardArt />
        <strong>What's new in pgeon</strong>
        <span>Folders that Claude keeps filled for you</span>
      </button>
      <button
        className="round side-card-close"
        aria-label="Dismiss"
        onClick={() => {
          setShown(false);
          try {
            localStorage.setItem(CARD_KEY, '1');
          } catch {
            /* this visit only */
          }
        }}
      >
        <Icon name="x" size={14} strokeWidth={2.2} />
      </button>
    </div>
  );
}
