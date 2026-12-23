import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../components/Icon';
import { Button } from '../components/ui';
import { FolderPath, RuleButton } from '../components/FolderPath';
import { Avatar } from '../components/ChatParts';
import { MenuList, Popover, type MenuEntry } from '../components/Popover';
import { PanelHeader } from '../components/Shell';
import { folderRoute, type Route } from '../components/Sidebar';
import { Reader, type ReaderEmail } from '../components/Reader';
import { PRIORITY_ICON, priorityEntries } from '../lib/priority';
import { api, CATEGORY_LABEL, errorText, SORTS, when, type BulkChange, type Category, type Counts, type Folder, type MessageSummary, type Priority, type SmartRule, type Sort, type View } from '../lib/api';
import { dragToAgent } from '../lib/dragEmail';
import { toast, toastError } from '../lib/toasts';

export type MailView = 'important' | 'mail' | 'archive' | 'sent';

const TITLES: Record<MailView, string> = {
  important: 'Important',
  mail: 'Inbox',
  archive: 'Archive',
  sent: 'Sent',
};
const VIEWS = Object.keys(TITLES) as MailView[];

export const toReader = (m: MessageSummary): ReaderEmail => ({
  id: m.gmail_message_id,
  account: m.account ?? undefined,
  fromName: m.sender_name,
  from: m.sender_email,
  subject: m.subject,
  receivedAt: m.received_at,
  unread: m.is_unread,
  starred: m.is_starred,
  category: m.ai_category,
  reason: m.ai_reason,
  priority: m.priority,
});

/** Each list keeps its own order, between runs too. */
const sortKey = (key: string) => `pgeon.sort.${key}`;
const savedSort = (key: string): Sort => {
  try {
    const s = localStorage.getItem(sortKey(key));
    if (s && SORTS.some((x) => x.id === s)) return s as Sort;
  } catch {
    // No storage: newest first.
  }
  return 'newest';
};


/**
 * A mail screen: the list Claude sorted on the left, the open email on the
 * right. Searching is the same screen with the field in place of the title
 * and the tabs saying where to look. A folder Claude keeps filled has a button by its name that
 * says what goes in it, and offers to stop.
 */
export function Mailbox({
  view: given,
  all,
  searching = false,
  counts,
  onNavigate,
  folder,
  folders,
  rules,
  refreshKey,
  onAsk,
  onDiscard,
  onPrioritize,
  onAskAttachment,
  onCountsChanged,
  peek,
}: {
  view: View;
  /** Every account together, and not only the one on screen. */
  all: boolean;
  searching?: boolean;
  counts: Counts | null;
  onNavigate: (route: Route) => void;
  folder?: Folder;
  /** Every folder, to open the ones above this one from its title. */
  folders: Folder[];
  /** What Claude files into it: one for each account that has a rule. */
  rules: SmartRule[];
  /** Bumped when mail changed elsewhere (a sync, the chat). */
  refreshKey: number;
  onAsk: (emails: ReaderEmail[]) => void;
  onDiscard: (emails: ReaderEmail[]) => void;
  /** Sets these emails, and ones like them from now on, to a priority. */
  onPrioritize: (emails: ReaderEmail[], level: Priority) => void;
  onAskAttachment: (email: ReaderEmail, filename: string) => void;
  onCountsChanged: () => void;
  /** An email opened from the chat; it takes the reader's place here. */
  peek: ReaderEmail | null;
}) {
  const [where, setWhere] = useState<MailView>('mail');
  const [finding, setFinding] = useState(false);
  const view: View = searching ? where : given;
  const [messages, setMessages] = useState<MessageSummary[] | null>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<ReaderEmail | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Rows picked with ⌘, ⇧ or their picture, by id. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(NONE);
  /** Where a ⇧ click measures from. */
  const from = useRef<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; on: MessageSummary[]; levels?: boolean } | null>(null);
  /** An email opened to be answered. */
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const key = typeof view === 'string' ? view : `folder:${view.folder}`;
  const [sort, setSortNow] = useState<Sort>(() => savedSort(key));
  const [sorting, setSorting] = useState(false);
  const sortButton = useRef<HTMLButtonElement>(null);
  useEffect(() => setSortNow(savedSort(key)), [key]);
  const setSort = (s: Sort) => {
    setSortNow(s);
    try {
      localStorage.setItem(sortKey(key), s);
    } catch {
      // Kept for this run only.
    }
  };

  /** What's on screen, for a change that finishes after moving on. */
  const shownKey = useRef('');
  shownKey.current = `${key} ${query}`;

  const load = useCallback(async () => {
    try {
      const now = await api.listMessages(view, { query: query.trim() || undefined, sort, all });
      setMessages(now);
      setError(null);
      return now;
    } catch (e) {
      setError(errorText(e));
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, query, sort, all]);

  useEffect(() => {
    setMessages(null);
    setOpen(null);
    if (!searching) setQuery('');
    setFinding(false);
  }, [key, searching]);

  useEffect(() => {
    setPicked(NONE);
    setMenu(null);
    from.current = null;
  }, [key, query]);

  useEffect(() => {
    if (peek) setOpen(peek);
  }, [peek]);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), query ? 180 : 0);
    return () => window.clearTimeout(t);
  }, [load, refreshKey, query]);

  const title = folder ? folder.name.slice(folder.name.lastIndexOf('/') + 1) : TITLES[key as MailView] ?? key;
  const tabs = searching ? VIEWS : null;
  const tabCount: Partial<Record<MailView, number>> = searching
    ? {}
    : { important: counts?.important_unread };
  const unread = messages?.filter((m) => m.is_unread).length ?? 0;

  const stopFiling = async () => {
    if (!folder) return;
    try {
      for (const r of rules) await api.deleteSmartRule(r.folderId);
      toast(`Claude won't file new mail into ${title} any more`);
    } catch (e) {
      toastError(errorText(e));
    }
    onCountsChanged();
  };

  const gone = () => {
    if (!open) return;
    const at = messages?.findIndex((m) => m.gmail_message_id === open.id) ?? -1;
    const rest = messages?.filter((m) => m.gmail_message_id !== open.id) ?? [];
    setMessages(rest);
    const next = rest[Math.min(at, rest.length - 1)];
    setOpen(next ? toReader(next) : null);
    onCountsChanged();
  };

  const patch = (p: Partial<ReaderEmail>) => {
    if (!open) return;
    setOpen({ ...open, ...p });
    setMessages(
      (ms) =>
        ms?.map((m) =>
          m.gmail_message_id === open.id
            ? {
                ...m,
                is_unread: p.unread ?? m.is_unread,
                is_starred: p.starred ?? m.is_starred,
                priority: p.priority !== undefined ? p.priority ?? null : m.priority,
              }
            : m,
        ) ?? null,
    );
    if (p.unread !== undefined || p.priority !== undefined) onCountsChanged();
  };

  // Only what's still on screen: a row that left the list left the selection.
  const chosen = messages?.filter((m) => picked.has(m.gmail_message_id)) ?? [];
  const listed = (id?: string | null) => !!id && !!messages?.some((m) => m.gmail_message_id === id);

  const toggle = (id: string) => {
    // The open email is where a selection starts, the way it looks.
    const next = new Set(chosen.length > 0 ? chosen.map((m) => m.gmail_message_id) : open && listed(open.id) ? [open.id] : []);
    if (chosen.length === 0 && open?.id === id) next.add(id);
    else if (!next.delete(id)) next.add(id);
    from.current = id;
    setPicked(next);
  };

  const pickTo = (id: string) => {
    const at = (x?: string | null) => messages?.findIndex((m) => m.gmail_message_id === x) ?? -1;
    const start = [at(from.current), at(open?.id)].find((i) => i !== -1) ?? at(id);
    const [a, b] = [start, at(id)].sort((x, y) => x - y);
    from.current = messages?.[start]?.gmail_message_id ?? id;
    setPicked(new Set(messages?.slice(a, b + 1).map((m) => m.gmail_message_id)));
  };

  const pickAll = () => setPicked(new Set(messages?.map((m) => m.gmail_message_id)));

  const press = (e: MouseEvent, m: MessageSummary) => {
    const id = m.gmail_message_id;
    if (e.shiftKey) return pickTo(id);
    if (e.metaKey || e.ctrlKey) return toggle(id);
    from.current = id;
    setPicked(NONE);
    setOpen(toReader(m));
  };

  const openMenu = (e: MouseEvent<HTMLElement>, m: MessageSummary) => {
    e.preventDefault();
    const inside = picked.has(m.gmail_message_id);
    if (!inside) setPicked(NONE);
    // From the keyboard there's no pointer to open at.
    const row = e.currentTarget.getBoundingClientRect();
    const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: row.left + 48, y: row.bottom };
    setMenu({ ...at, on: inside ? chosen : [m] });
  };

  // ⌘A picks the whole list and Escape lets go of it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target;
      if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') pickAll();
      else if (e.key === 'Escape' && picked.size > 0) setPicked(NONE);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  /** Runs a change on some rows, then shows the list as it really is. */
  const run = async (on: MessageSummary[], what: (ids: string[]) => Promise<unknown>, done: string) => {
    const ids = on.map((m) => m.gmail_message_id);
    const was = messages ?? [];
    const asked = shownKey.current;
    try {
      await what(ids);
      toast(on.length > 1 ? `${done}: ${on.length} emails` : done);
    } catch (e) {
      toastError(errorText(e));
    }
    onCountsChanged();
    if (asked !== shownKey.current) return;
    const now = await load();
    if (!now || asked !== shownKey.current) return;
    setOpen((o) => {
      if (!o || !ids.includes(o.id)) return o;
      const still = now.find((m) => m.gmail_message_id === o.id);
      if (still) return toReader(still);
      // Left the list: the next one along takes its place, or after a
      // whole selection, nothing does.
      if (ids.length > 1) return null;
      const next = now[Math.min(was.findIndex((m) => m.gmail_message_id === o.id), now.length - 1)];
      return next ? toReader(next) : null;
    });
  };

  const change = (on: MessageSummary[], to: BulkChange) =>
    run(on, (ids) => api.changeMessages(ids, to), CHANGED[to]);

  const move = (on: MessageSummary[], to: Category) =>
    run(
      on,
      async (ids) => {
        // One at a time: each is a correction Claude learns from.
        let failed: unknown;
        let missed = 0;
        for (const id of ids) {
          try {
            await api.setCategory(id, to);
          } catch (e) {
            failed = e;
            missed += 1;
          }
        }
        if (missed === ids.length) throw failed;
        if (missed > 0) throw new Error(`${missed} of ${ids.length} emails couldn't be moved: ${errorText(failed)}`);
      },
      `Moved to ${CATEGORY_LABEL[to]}`,
    );

  const menuFor = (on: MessageSummary[]): MenuEntry[] => {
    const one = on.length === 1 ? on[0] : null;
    const unreadToo = on.some((m) => m.is_unread);
    const starred = on.every((m) => m.is_starred);
    const inJunk = (m: MessageSummary) => m.ai_category === 'promotion';
    const entries: (MenuEntry | false)[] = [
      !!one && { id: 'open', label: 'Open', icon: 'mail-open', run: () => setOpen(toReader(one)) },
      !!one && {
        id: 'reply',
        label: 'Reply',
        icon: 'corner-up-left',
        run: () => {
          setOpen(toReader(one));
          setReplyTo(one.gmail_message_id);
        },
      },
      { id: 'ask', label: one ? 'Ask Claude' : `Ask Claude about ${on.length} emails`, icon: 'sparkles', run: () => onAsk(on.map(toReader)) },
      view !== 'archive' && view !== 'sent' && {
        id: 'archive', label: 'Archive', icon: 'archive', separated: true, run: () => void change(on, 'archive'),
      },
      {
        id: 'read',
        label: unreadToo ? 'Mark as read' : 'Mark as unread',
        icon: unreadToo ? 'mail-open' : 'mail',
        separated: view === 'archive' || view === 'sent',
        run: () => void change(on, unreadToo ? 'read' : 'unread'),
      },
      { id: 'star', label: starred ? 'Unstar' : 'Star', icon: 'star', run: () => void change(on, starred ? 'unstar' : 'star') },
      view !== 'sent' && on.some(inJunk) && {
        id: 'important', label: `Move to ${CATEGORY_LABEL.important}`, icon: 'inbox',
        run: () => void move(on.filter(inJunk), 'important'),
      },
      view !== 'sent' && !on.every(inJunk) && {
        id: 'junk', label: `Move to ${CATEGORY_LABEL.promotion}`, icon: 'ban',
        run: () => void move(on.filter((m) => !inJunk(m)), 'promotion'),
      },
      view !== 'sent' && {
        id: 'priority', label: one ? 'Set priority for emails like this…' : 'Set priority for emails like these…', icon: 'flag',
        separated: true, run: () => setMenu((m) => m && { ...m, levels: true }),
      },
      view !== 'sent' && {
        id: 'discard', label: one ? 'Discard emails like this' : 'Discard emails like these', icon: 'wand-2', run: () => onDiscard(on.map(toReader)),
      },
      { id: 'trash', label: 'Move to Trash', icon: 'trash-2', danger: true, separated: view === 'sent', run: () => void change(on, 'trash') },
      { id: 'all', label: 'Select all', icon: 'check-check', keys: ['⌘', 'A'], separated: true, run: pickAll },
    ];
    return entries.filter((e) => e !== false);
  };

  /** The second step of "Set priority…": which level. */
  const levelsFor = (on: MessageSummary[]): MenuEntry[] => {
    const shared = on.every((m) => m.priority === on[0].priority) ? on[0].priority : undefined;
    return priorityEntries(shared, (level) => {
      // Shown at once; Claude then finds the ones like them.
      const now = (m: MessageSummary) => (on.includes(m) ? { ...m, priority: level === 'normal' ? null : level } : m);
      setMessages((ms) => ms && ms.map(now));
      setOpen((o) => o && on.some((m) => m.gmail_message_id === o.id) ? { ...o, priority: level === 'normal' ? null : level } : o);
      void Promise.all(on.map((m) => api.setPriority(m.gmail_message_id, level)))
        .then(() => onCountsChanged())
        .catch((e) => toastError(errorText(e)));
      onPrioritize(on.map(toReader), level);
    });
  };

  return (
    <div className={`mailbox ${open ? 'is-reading' : ''}`}>
      <section className="mail-list-pane">
        <PanelHeader
          plain={!!tabs}
          actions={
            !searching && (
              <>
                <button
                  className={`round is-md ${finding ? 'is-open' : ''}`}
                  aria-label={`Search ${title}`}
                  data-tip={`Search ${title}`}
                  onClick={() => {
                    setFinding(!finding);
                    setQuery('');
                  }}
                >
                  <Icon name={finding ? 'x' : 'search'} size={14} strokeWidth={2.2} />
                </button>
                <button
                  ref={sortButton}
                  className={`round is-md ${sorting ? 'is-open' : ''}`}
                  aria-label="Sort"
                  data-tip={`Sort: ${SORTS.find((s) => s.id === sort)?.label}`}
                  onClick={() => setSorting(!sorting)}
                >
                  <Icon name="arrow-up-down" size={14} strokeWidth={2.2} />
                </button>
                <Popover open={sorting} onClose={() => setSorting(false)} anchor={sortButton} side="bottom-end" width={200} label="Sort">
                  <MenuList
                    entries={SORTS.map((s) => ({ id: s.id, label: s.label, checked: s.id === sort, run: () => setSort(s.id) }))}
                    onDone={() => setSorting(false)}
                  />
                </Popover>
                <button className="round is-md" aria-label="Refresh" data-tip="Refresh" onClick={() => void load()}>
                  <Icon name="refresh-cw" size={14} strokeWidth={2.2} />
                </button>
              </>
            )
          }
        >
          {searching || finding ? (
            <label className="head-search">
              <Icon name="search" size={14} strokeWidth={2.2} />
              <input
                autoFocus
                value={query}
                placeholder={searching ? 'Search your mail…' : `Search ${title}…`}
                aria-label="Search"
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return;
                  setQuery('');
                  setFinding(false);
                }}
              />
            </label>
          ) : (
            <>
              {folder ? (
                <FolderPath name={folder.name} folders={folders} onOpen={(f) => onNavigate(folderRoute(f.id))} heading />
              ) : (
                <h2>{title}</h2>
              )}
              {rules.length > 0 && <RuleButton key={rules[0].id} rules={rules} onStop={() => void stopFiling()} />}
            </>
          )}
        </PanelHeader>
        {tabs && (
          <div className="tabs" role="tablist">
            {tabs.map((t) => (
              <button
                key={t}
                role="tab"
                aria-selected={key === t}
                className={`tab ${key === t ? 'is-active' : ''}`}
                onClick={() => (searching ? setWhere(t) : onNavigate(t))}
              >
                {TITLES[t]}
                {!!tabCount[t] && <span>{tabCount[t]}</span>}
              </button>
            ))}
          </div>
        )}
        <div className="mail-rows">
          {error && <p className="mail-error">{error}</p>}
          {messages === null && !error && <ListSkeleton />}
          {messages?.length === 0 && (
            <p className="mail-none">{query ? 'Nothing matches' : key === 'important' ? 'Set an email to Important and it shows up here' : key === 'mail' ? 'Nothing needs you' : 'Nothing here'}</p>
          )}
          {messages?.map((m) => (
            <MailRow
              key={m.gmail_message_id}
              m={m}
              active={open?.id === m.gmail_message_id && chosen.length === 0}
              picked={picked.has(m.gmail_message_id)}
              pointedAt={!!menu?.on.includes(m)}
              onPress={(e) => press(e, m)}
              onToggle={() => toggle(m.gmail_message_id)}
              onMenu={(e) => openMenu(e, m)}
              onGrab={(e) =>
                dragToAgent(e, {
                  emails: (picked.has(m.gmail_message_id) ? chosen : [m]).map((x) => ({
                    id: x.gmail_message_id, from: x.sender_name || x.sender_email, subject: x.subject ?? '',
                  })),
                })
              }
            />
          ))}
        </div>
      </section>
      <section className="mail-reader-pane">
        {open ? (
          <Reader
            email={open}
            onClose={() => setOpen(null)}
            onGone={gone} onChanged={patch} onAsk={(e) => onAsk([e])} onDiscard={(e) => onDiscard([e])} onPrioritize={(e, level) => onPrioritize([e], level)} onAskAttachment={onAskAttachment}
            replyNow={replyTo === open.id} onReplying={() => setReplyTo(null)} />
        ) : (
          <div className="reader-empty">
            <Icon name={searching ? 'search' : 'inbox'} size={84} strokeWidth={0.6} />
            <p>{searching ? 'Search by sender or words' : unread > 0 ? `${unread} unread ${unread === 1 ? 'email' : 'emails'}` : 'No email open'}</p>
          </div>
        )}
        {chosen.length > 1 && (
          // Over the open email and not in place of it: a half-written reply survives.
          <div className="mail-picked">
            <Icon name="mail" size={84} strokeWidth={0.6} />
            <p>{chosen.length} emails selected</p>
            <div className="mail-picked-actions">
              <Button size="sm" tone="primary" icon="sparkles" onClick={() => onAsk(chosen.map(toReader))}>Ask Claude</Button>
              {view !== 'archive' && view !== 'sent' && (
                <Button size="sm" icon="archive" onClick={() => void change(chosen, 'archive')}>Archive</Button>
              )}
              <Button size="sm" icon="trash-2" onClick={() => void change(chosen, 'trash')}>Trash</Button>
              <Button size="sm" tone="ghost" onClick={() => setPicked(NONE)}>Clear</Button>
            </div>
          </div>
        )}
      </section>
      {menu && (
        <MenuAt
          key={`${menu.x},${menu.y},${!!menu.levels}`}
          x={menu.x}
          y={menu.y}
          entries={menu.levels ? levelsFor(menu.on) : menuFor(menu.on)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

const NONE: ReadonlySet<string> = new Set();

/** Said once a change went through; a selection's count follows it. */
const CHANGED: Record<BulkChange, string> = {
  archive: 'Archived',
  trash: 'Moved to Trash',
  read: 'Marked read',
  unread: 'Marked unread',
  star: 'Starred',
  unstar: 'Unstarred',
};

/** A menu opened by a right click, where the pointer was. */
function MenuAt({ x, y, entries, onClose }: { x: number; y: number; entries: MenuEntry[]; onClose: () => void }) {
  const point = useRef<HTMLSpanElement>(null);
  return (
    <>
      {createPortal(<span ref={point} style={{ position: 'fixed', left: x, top: y }} />, document.body)}
      <Popover open onClose={onClose} anchor={point} width={236} label="Email actions">
        <MenuList entries={entries} onDone={onClose} />
      </Popover>
    </>
  );
}

function MailRow({
  m,
  active,
  picked,
  pointedAt,
  onPress,
  onToggle,
  onMenu,
  onGrab,
}: {
  m: MessageSummary;
  active: boolean;
  picked: boolean;
  /** Its menu is open. */
  pointedAt: boolean;
  onPress: (e: MouseEvent) => void;
  onToggle: () => void;
  onMenu: (e: MouseEvent<HTMLElement>) => void;
  onGrab: (e: PointerEvent<HTMLElement>) => void;
}) {
  const name = m.sender_name || m.sender_email;
  return (
    <button
      className={`mail-row ${active ? 'is-active' : ''} ${m.is_unread ? 'is-unread' : ''} ${picked ? 'is-picked' : ''} ${pointedAt ? 'is-pointed-at' : ''}`}
      aria-pressed={picked}
      onClick={onPress}
      onContextMenu={onMenu}
      onPointerDown={onGrab}
    >
      {m.is_unread && <i className="unread-dot" aria-label="Unread" />}
      <span
        className="mail-row-pick"
        onClick={(e) => {
          if (e.shiftKey) return;
          e.stopPropagation();
          onToggle();
        }}
      >
        <Avatar name={name} email={m.sender_email} size={32} />
        <Icon name="check" size={16} strokeWidth={2.6} />
      </span>
      <span className="mail-row-text">
        <span className="mail-row-top">
          <strong>{name}</strong>
          {m.priority && m.priority !== 'normal' && (
            <Icon name={PRIORITY_ICON[m.priority]} size={13} strokeWidth={2.4} className={`mail-row-priority is-${m.priority}`} />
          )}
          {m.is_starred && <Icon name="star" size={14} className="mail-row-star" />}
          <time>{when(m.received_at)}</time>
        </span>
        <span className="mail-row-subject">{m.ai_subject || m.subject || '(no subject)'}</span>
      </span>
    </button>
  );
}

function ListSkeleton() {
  return (
    <div className="mail-row-skeletons">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="mail-row-skeleton" style={{ animationDelay: `${i * 60}ms` }} />
      ))}
    </div>
  );
}
