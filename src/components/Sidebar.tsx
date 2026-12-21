import { useEffect, useRef } from 'react';
import { motion } from 'motion/react';
import { Icon } from './Icon';
import { press, spring } from '../lib/motion';
import { JUNK_PREFIX, type AccountInfo, type Counts, type Folder, type SmartRule } from '../lib/api';

/** Where the app is: the chat, a mail screen, a folder by id, or Settings. */
export type Route = 'chat' | 'important' | 'other' | 'promotions' | 'archive' | 'sent' | 'settings' | `folder:${number}`;

export const folderRoute = (id: number): Route => `folder:${id}`;
export const folderOf = (route: Route): number | null =>
  route.startsWith('folder:') ? Number(route.slice(7)) : null;

interface Item {
  id: Route;
  label: string;
  icon: string;
  count?: number;
  /** Claude keeps this one filled. */
  smart?: boolean;
}

function NavItem({ item, active, onNavigate }: { item: Item; active: boolean; onNavigate: (r: Route) => void }) {
  return (
    <button className={`nav-item ${active ? 'is-active' : ''}`} onClick={() => onNavigate(item.id)} title={item.label}>
      {active && <motion.span layoutId="nav-pill" className="nav-pill" transition={spring} />}
      <span className="nav-content">
        <Icon name={item.icon} size={17} />
        <span className="side-label">{item.label}</span>
        {item.smart && <Icon name="sparkles" size={12} className="nav-smart" />}
        {!!item.count && <span className="nav-count">{item.count > 999 ? '999+' : item.count}</span>}
      </span>
    </button>
  );
}

/**
 * The column down the left, cut the way Flow's is: the chat at the top as
 * the way in, then the mail Claude has sorted, the folders it keeps, and
 * Junk by section.
 */
export function Sidebar({
  route,
  onNavigate,
  onNewChat,
  account,
  counts,
  folders,
  rules,
  syncing,
  onSync,
  theme,
  onToggleTheme,
}: {
  route: Route;
  onNavigate: (route: Route) => void;
  onNewChat: () => void;
  account: AccountInfo | null;
  counts: Counts | null;
  folders: Folder[];
  rules: SmartRule[];
  syncing: boolean;
  onSync: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}) {
  const smart = new Set(rules.map((r) => r.folderId));
  const own = folders.filter((f) => !f.name.startsWith(JUNK_PREFIX) && f.name !== 'Junk');
  const junk = folders.filter((f) => f.name.startsWith(JUNK_PREFIX));
  const name = account?.display_name || account?.email || 'Glacier';
  const initial = name.trim().charAt(0).toUpperCase() || 'G';

  const mail: Item[] = [
    { id: 'important', label: 'Important', icon: 'inbox', count: counts?.important_unread },
    { id: 'other', label: 'Other', icon: 'mail', count: counts?.other_unread },
    { id: 'promotions', label: 'Promotions', icon: 'megaphone' },
    { id: 'archive', label: 'Archive', icon: 'archive' },
    { id: 'sent', label: 'Sent', icon: 'send' },
  ];

  // The list fades at whichever edge it runs past, as Flow's does.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => {
      el.style.setProperty('--fade-top', el.scrollTop > 2 ? '1' : '0');
      el.style.setProperty('--fade-bottom', el.scrollHeight - el.clientHeight - el.scrollTop > 2 ? '1' : '0');
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => {
      el.removeEventListener('scroll', measure);
      watch.disconnect();
    };
  }, []);

  return (
    <aside className="sidebar">
      <div className="titlebar-drag" data-tauri-drag-region />

      <div className="brand">
        <span className="brand-mark" aria-hidden>
          {initial}
        </span>
        <div className="brand-text">
          <strong title={account?.email}>{name}</strong>
          <button className="brand-sync" onClick={onSync} disabled={syncing} title="Check for new mail">
            <Icon name="refresh-cw" size={11} className={syncing ? 'spin' : ''} />
            {syncing ? 'Checking mail…' : account?.display_name ? account.email : 'Up to date'}
          </button>
        </div>
      </div>

      <motion.button whileTap={press} transition={spring} className="side-add" onClick={onNewChat}>
        <Icon name="sparkles" size={17} strokeWidth={2.2} />
        <span className="side-label">Ask Claude</span>
        <span className="side-kbd side-kbd-dark">
          <kbd>⌘</kbd>
          <kbd>K</kbd>
        </span>
      </motion.button>

      <div className="side-scroll" ref={scroller}>
        <nav className="nav">
          <NavItem item={{ id: 'chat', label: 'Chat', icon: 'messages-square' }} active={route === 'chat'} onNavigate={onNavigate} />
        </nav>

        <p className="nav-group-label">Mail</p>
        <nav className="nav" aria-label="Mail">
          {mail.map((item) => (
            <NavItem key={item.id} item={item} active={route === item.id} onNavigate={onNavigate} />
          ))}
        </nav>

        <p className="nav-group-label">Folders</p>
        <nav className="nav" aria-label="Folders">
          {own.map((f) => (
            <NavItem
              key={f.id}
              item={{ id: folderRoute(f.id), label: f.name, icon: 'folder', count: f.unread_count, smart: smart.has(f.id) }}
              active={route === folderRoute(f.id)}
              onNavigate={onNavigate}
            />
          ))}
          {own.length === 0 && <p className="nav-hint">Ask Claude to make one: “a folder for my flights”.</p>}
        </nav>

        <p className="nav-group-label">Junk</p>
        <nav className="nav" aria-label="Junk">
          {junk.map((f) => (
            <NavItem
              key={f.id}
              item={{ id: folderRoute(f.id), label: f.name.slice(JUNK_PREFIX.length), icon: 'ban', count: undefined, smart: smart.has(f.id) }}
              active={route === folderRoute(f.id)}
              onNavigate={onNavigate}
            />
          ))}
          {junk.length === 0 && <p className="nav-hint">Open an email and pick “Discard emails like this”.</p>}
        </nav>
      </div>

      <div className="side-foot">
        <button className={`nav-item ${route === 'settings' ? 'is-active' : ''}`} onClick={() => onNavigate('settings')}>
          {route === 'settings' && <motion.span layoutId="nav-pill" className="nav-pill" transition={spring} />}
          <span className="nav-content">
            <Icon name="settings" size={17} />
            <span className="side-label">Settings</span>
          </span>
        </button>
        <button
          className="theme-toggle"
          onClick={onToggleTheme}
          aria-label="Toggle theme"
          title={theme === 'light' ? 'Switch to dark' : 'Switch to light'}
        >
          <motion.span
            key={theme}
            initial={{ rotate: -70, opacity: 0, scale: 0.7 }}
            animate={{ rotate: 0, opacity: 1, scale: 1 }}
            transition={spring}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
          </motion.span>
        </button>
      </div>
    </aside>
  );
}
