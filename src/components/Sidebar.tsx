import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Avatar } from './Avatar';
import { FolderMenu, type FolderPress } from './FolderMenu';
import { Icon } from './Icon';
import { CardArt } from './Mark';
import { MenuList, pointOf, Popover, type MenuEntry } from './Popover';
import { CODES_FOLDER, JUNK_PREFIX, TRANSACTIONS, type AccountInfo, type Counts, type Folder, type SmartRule } from '../lib/api';
import { dragToAgent } from '../lib/dragEmail';

/** Where the app is: a mail screen, search, or a folder by id. */
export type Route = 'search' | 'important' | 'mail' | 'archive' | 'sent' | `folder:${number}`;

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
  all,
  accounts,
  onSwitch,
  onAll,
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
  onAskFolder,
  onFoldersChanged,
}: {
  route: Route;
  onNavigate: (route: Route) => void;
  onNewChat: () => void;
  account: AccountInfo;
  /** Every account is on screen together, and not only that one. */
  all: boolean;
  /** Every connected account, the one on screen included. */
  accounts: AccountInfo[];
  onSwitch: (account: AccountInfo) => void;
  onAll: () => void;
  onAdd: () => void;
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
  onAskFolder: (folder: Folder) => void;
  /** A folder's menu changed it, or the mail in it. */
  onFoldersChanged: () => void;
}) {
  const [menu, setMenu] = useState<FolderPress | null>(null);
  const openMenu = (e: MouseEvent<HTMLElement>, folder: Folder) => setMenu({ ...pointOf(e), folder });
  const pointedAt = menu?.folder.id;
  const smart = new Set(rules.map((r) => r.folderId));
  const codes = folders.find((f) => f.name === CODES_FOLDER);
  // Transactions has a section of its own, apart from smart folders and
  // the rest, with its kinds in a fixed order.
  const txRoot = folders.find((f) => f.name === TRANSACTIONS);
  // Root first, then its kinds in their fixed order, then anything deeper.
  const txFolders = folders
    .filter((f) => f.name === TRANSACTIONS || f.name.startsWith(`${TRANSACTIONS}/`))
    .sort((a, b) => depthOf(a.name) - depthOf(b.name) || txRank(a.name) - txRank(b.name) || a.name.localeCompare(b.name));
  const isTx = (f: Folder) => f.name === TRANSACTIONS || f.name.startsWith(`${TRANSACTIONS}/`);
  const own = folders.filter((f) => !f.name.startsWith(JUNK_PREFIX) && f.name !== 'Junk' && f !== codes && !isTx(f));
  const junk = folders.filter((f) => f.name.startsWith(JUNK_PREFIX));
  // Folders Claude keeps filled by a rule of the user's, apart from the
  // folders and subfolders it files mail into as it goes.
  // A smart folder takes its subfolders with it into its section.
  const smartNames = own.filter((f) => f.ids.some((id) => smart.has(id))).map((f) => f.name);
  const underSmart = (f: Folder) => smartNames.some((n) => f.name === n || f.name.startsWith(`${n}/`));
  const smartOwn = own.filter(underSmart);
  const plain = own.filter((f) => !underSmart(f));
  const item = (id: Route, label: string, icon: string, count?: number, tip?: string, folder?: Folder) => (
    <NavItem key={id} label={label} icon={icon} count={count} tip={tip} drag={folder && [folder.name]} active={route === id} onClick={() => onNavigate(id)} onMenu={folder && ((e) => openMenu(e, folder))} pointedAt={!!folder && folder.id === pointedAt} />
  );

  return (
    <aside className="sidebar" aria-label="Sidebar">
      <header className="side-head" data-tauri-drag-region>
        <AccountMenu
          account={account}
          all={all}
          accounts={accounts}
          onSwitch={onSwitch}
          onAll={onAll}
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
          {item('important', 'Important', 'flag', counts?.important_unread, 'Only mail you set to Important')}
          {item('mail', 'Inbox', 'inbox', counts?.mail_unread)}
          {codes && item(folderRoute(codes.id), 'Codes', 'key-round', codes.unread_count, 'Moves to Junk after 3 days', codes)}
          {txRoot && (
            <FolderTree folders={txFolders} route={route} onNavigate={onNavigate} storageKey="closedTransactions" all={folders} onMenu={openMenu} pointedAt={pointedAt} />
          )}
          {item('archive', 'Archive', 'archive')}
          {item('sent', 'Sent', 'send')}
        </nav>

        <NavGroup label="Smart folders" storageKey="smart">
          <FolderTree
            folders={smartOwn}
            route={route}
            onNavigate={onNavigate}
            storageKey="closedSmartFolders"
            groupOrphans
            all={folders}
            onMenu={openMenu}
            pointedAt={pointedAt}
          />
          <NavItem label="New smart folder" icon="plus" onClick={onMakeFolder} inTree />
        </NavGroup>

        {plain.length > 0 && (
          <NavGroup label="Folders" storageKey="folders">
            <FolderTree folders={plain} route={route} onNavigate={onNavigate} storageKey="closedFolders" all={folders} onMenu={openMenu} pointedAt={pointedAt} />
          </NavGroup>
        )}

        {junk.length > 0 && (
          <NavGroup label="Junk" storageKey="junk">
            {junk.map((f) => item(folderRoute(f.id), f.name.slice(JUNK_PREFIX.length), 'ban', undefined, undefined, f))}
          </NavGroup>
        )}
      </div>

      {status && <div className="side-status">{status}</div>}
      <SideCard onOpen={onMakeFolder} />
      {menu && (
        <FolderMenu
          key={`${menu.folder.id} ${menu.x},${menu.y}`}
          press={menu}
          folders={folders}
          rules={rules}
          onClose={() => setMenu(null)}
          onOpen={() => onNavigate(folderRoute(menu.folder.id))}
          onAsk={() => onAskFolder(menu.folder)}
          onChanged={onFoldersChanged}
          onRemoved={(gone) => gone.some((f) => folderRoute(f.id) === route) && onNavigate('mail')}
        />
      )}
    </aside>
  );
}

const TX_ORDER = ['UPI', 'Debit Cards', 'Credit Cards', 'Bank Transfers', 'Others'];
const depthOf = (name: string) => name.split('/').length;
const txRank = (name: string) => {
  const i = TX_ORDER.indexOf(name.slice(TRANSACTIONS.length + 1));
  return i < 0 ? TX_ORDER.length : i;
};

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
  storageKey,
  groupOrphans = false,
  all,
  onMenu,
  pointedAt,
}: {
  folders: Folder[];
  route: Route;
  onNavigate: (route: Route) => void;
  storageKey: string;
  groupOrphans?: boolean;
  /** Every folder, so a row that only folds still has its folder's menu. */
  all: Folder[];
  onMenu: (e: MouseEvent<HTMLElement>, folder: Folder) => void;
  /** The folder whose menu is open. */
  pointedAt?: number;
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
      const real = f ?? all.find((x) => x.name === name);
      return (
        <div key={name} role="group">
          <NavItem
            label={parent ? name.slice(parent.length + 1) : name}
            icon={kids && open ? 'folder-open' : 'folder'}
            count={f?.unread_count}
            depth={depth}
            drag={f ? [f.name] : within(name)}
            active={route === id}
            onClick={() => (id ? onNavigate(id) : toggle(name))}
            onToggle={kids ? () => toggle(name) : undefined}
            onMenu={real && ((e) => onMenu(e, real))}
            pointedAt={!!real && real.id === pointedAt}
            inTree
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
  inTree = false,
  onClick,
  onMenu,
  pointedAt = false,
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
  /** Keeps the chevron's place on the left, so icons line up without one. */
  inTree?: boolean;
  onClick: () => void;
  onMenu?: (e: MouseEvent<HTMLElement>) => void;
  /** Its menu is open. */
  pointedAt?: boolean;
}) {
  return (
    <button
      className={`nav-item ${active ? 'is-active' : ''} ${inTree ? 'in-tree' : ''} ${pointedAt ? 'is-pointed-at' : ''}`}
      style={depth ? { paddingLeft: 4 + depth * 16 } : undefined}
      aria-current={active ? 'page' : undefined}
      aria-expanded={onToggle ? open : undefined}
      data-tip={tip}
      onClick={onClick}
      onContextMenu={
        onMenu &&
        ((e) => {
          e.preventDefault();
          onMenu(e);
        })
      }
      onPointerDown={drag && ((e) => dragToAgent(e, { folders: drag }))}
    >
      {onToggle ? (
        <span
          className={`nav-chevron ${open ? 'is-open' : ''}`}
          role="button"
          aria-label={open ? 'Fold away' : 'Show subfolders'}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          <Icon name="chevron-right" size={12} strokeWidth={2.4} />
        </span>
      ) : (
        inTree && <span className="nav-chevron" aria-hidden />
      )}
      <Icon name={icon} size={14} strokeWidth={2.2} />
      <span className="nav-label">{label}</span>
      {!!count && <span className="nav-count">{count > 999 ? '999+' : count}</span>}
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
        <Icon name="chevron-right" size={12} strokeWidth={2.4} />
        {label}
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
  all,
  accounts,
  onSwitch,
  onAll,
  onAdd,
  syncing,
  onSync,
  theme,
  onToggleTheme,
  onOpenSettings,
}: {
  account: AccountInfo;
  all: boolean;
  accounts: AccountInfo[];
  onSwitch: (account: AccountInfo) => void;
  onAll: () => void;
  onAdd: () => void;
  syncing: boolean;
  onSync: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenSettings: () => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const name = all ? 'All accounts' : account.display_name || account.email;
  const others = accounts.some((a) => (all || a.email !== account.email) && (a.needs_sign_in || (!all && a.unread > 0)));
  const tally = (n: number) => (n > 999 ? '999+' : n > 0 ? String(n) : undefined);
  const switcher: MenuEntry[] = accounts.map((a) => ({
    id: a.email,
    label: a.email,
    art: <Avatar account={a} size={20} />,
    detail: a.needs_sign_in ? 'Sign in' : tally(a.unread),
    checked: !all && a.email === account.email,
    run: () => onSwitch(a),
  }));
  if (accounts.length > 1) {
    switcher.unshift({
      id: 'all',
      label: 'All accounts',
      art: <span className="menu-art"><Icon name="inbox" size={16} /></span>,
      detail: tally(accounts.reduce((n, a) => n + a.unread, 0)),
      checked: all,
      run: onAll,
    });
  }
  return (
    <>
      <button
        ref={button}
        className={`account ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={all ? accounts.map((a) => a.email).join('\n') : account.email}
        aria-label={`${name}, account menu${others ? (all ? ', an account needs signing in to' : ', unread mail in another account') : ''}`}
      >
        <span className="account-mark" aria-hidden>
          {all ? (
            <span className="account-stack">
              {accounts.slice(0, 3).map((a) => (
                <Avatar key={a.email} account={a} size={20} />
              ))}
            </span>
          ) : (
            <Avatar account={account} size={20} />
          )}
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
            { id: 'add', label: 'Add account…', art: <span className="menu-art"><Icon name="plus" size={16} /></span>, run: onAdd },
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
        <strong>Try smart folders</strong>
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
