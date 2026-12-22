import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../components/Icon';
import { Button } from '../components/ui';
import { Avatar } from '../components/ChatParts';
import { PanelHeader } from '../components/Shell';
import type { Route } from '../components/Sidebar';
import { Reader, type ReaderEmail } from '../components/Reader';
import { api, CODES_FOLDER, errorText, JUNK_PREFIX, when, type Counts, type Folder, type MessageSummary, type SmartRule, type View } from '../lib/api';
import { dragEmail } from '../lib/dragEmail';
import { toast, toastError } from '../lib/toasts';

export type MailView = 'important' | 'archive' | 'sent';

const TITLES: Record<MailView, string> = {
  important: 'Important',
  archive: 'Archive',
  sent: 'Sent',
};
const VIEWS = Object.keys(TITLES) as MailView[];

export const toReader = (m: MessageSummary): ReaderEmail => ({
  id: m.gmail_message_id,
  fromName: m.sender_name,
  from: m.sender_email,
  subject: m.subject,
  receivedAt: m.received_at,
  unread: m.is_unread,
  starred: m.is_starred,
  category: m.ai_category,
  reason: m.ai_reason,
});

/**
 * A mail screen: the list Claude sorted on the left, the open email on the
 * right. Searching is the same screen with the field in place of the title
 * and the tabs saying where to look. A folder Claude keeps filled says what it's filling it with, and
 * offers to stop.
 */
export function Mailbox({
  view: given,
  searching = false,
  counts,
  onNavigate,
  folder,
  rule,
  refreshKey,
  onAsk,
  onDiscard,
  onAskAttachment,
  onCountsChanged,
  peek,
}: {
  view: View;
  searching?: boolean;
  counts: Counts | null;
  onNavigate: (route: Route) => void;
  folder?: Folder;
  rule?: SmartRule;
  /** Bumped when mail changed elsewhere (a sync, the chat). */
  refreshKey: number;
  onAsk: (email: ReaderEmail) => void;
  onDiscard: (email: ReaderEmail) => void;
  onAskAttachment: (email: ReaderEmail, filename: string) => void;
  onCountsChanged: () => void;
  /** An email opened from the chat; it takes the reader's place here. */
  peek: ReaderEmail | null;
}) {
  const [where, setWhere] = useState<MailView>('important');
  const [finding, setFinding] = useState(false);
  const view: View = searching ? where : given;
  const [messages, setMessages] = useState<MessageSummary[] | null>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<ReaderEmail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = typeof view === 'string' ? view : `folder:${view.folder}`;

  const load = useCallback(async () => {
    try {
      setMessages(await api.listMessages(view, { query: query.trim() || undefined }));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, query]);

  useEffect(() => {
    setMessages(null);
    setOpen(null);
    if (!searching) setQuery('');
    setFinding(false);
  }, [key, searching]);

  useEffect(() => {
    if (peek) setOpen(peek);
  }, [peek]);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), query ? 180 : 0);
    return () => window.clearTimeout(t);
  }, [load, refreshKey, query]);

  const junk = folder?.name.startsWith(JUNK_PREFIX) ?? false;
  const title = folder ? (junk ? folder.name.slice(JUNK_PREFIX.length) : folder.name) : TITLES[key as MailView] ?? key;
  const tabs = searching ? VIEWS : null;
  const tabCount: Partial<Record<MailView, number>> = searching
    ? {}
    : { important: counts?.important_unread };
  const unread = messages?.filter((m) => m.is_unread).length ?? 0;

  const stopFiling = async () => {
    if (!folder) return;
    try {
      await api.deleteSmartRule(folder.id);
      toast(`Claude won't file new mail into ${title} any more`);
      onCountsChanged();
    } catch (e) {
      toastError(errorText(e));
    }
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
            ? { ...m, is_unread: p.unread ?? m.is_unread, is_starred: p.starred ?? m.is_starred }
            : m,
        ) ?? null,
    );
    if (p.unread !== undefined) onCountsChanged();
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
            <h2>{title}</h2>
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
          {rule && (
            <div className="mail-rule">
              <p>
                Claude files new mail here when it's <em>{lowerFirst(rule.description)}</em>
              </p>
              <Button size="sm" onClick={stopFiling}>
                Stop filing
              </Button>
            </div>
          )}
          {folder?.name === CODES_FOLDER && !searching && (
            <div className="mail-rule">
              <p>One-time codes and verification emails. Each one moves to Junk → Codes 3 days after it arrives.</p>
            </div>
          )}
          {error && <p className="mail-error">{error}</p>}
          {messages === null && !error && <ListSkeleton />}
          {messages?.length === 0 && (
            <p className="mail-none">{query ? 'Nothing matches' : key === 'important' ? 'Nothing needs you' : 'Nothing here'}</p>
          )}
          {messages?.map((m) => (
            <MailRow key={m.gmail_message_id} m={m} active={open?.id === m.gmail_message_id} onOpen={() => setOpen(toReader(m))} />
          ))}
        </div>
      </section>
      <section className="mail-reader-pane">
        {open ? (
          <Reader
            email={open}
            onClose={() => setOpen(null)}
            onGone={gone} onChanged={patch} onAsk={onAsk} onDiscard={onDiscard} onAskAttachment={onAskAttachment} />
        ) : (
          <div className="reader-empty">
            <Icon name={searching ? 'search' : 'inbox'} size={84} strokeWidth={0.6} />
            <p>{searching ? 'Find any email by who sent it or what it says' : unread > 0 ? `${unread} unread ${unread === 1 ? 'email' : 'emails'}` : 'No email open'}</p>
          </div>
        )}
      </section>
    </div>
  );
}

function MailRow({ m, active, onOpen }: { m: MessageSummary; active: boolean; onOpen: () => void }) {
  const name = m.sender_name || m.sender_email;
  return (
    <button
      className={`mail-row ${active ? 'is-active' : ''} ${m.is_unread ? 'is-unread' : ''}`}
      onClick={onOpen}
      onPointerDown={(e) => dragEmail(e, { id: m.gmail_message_id, from: name, subject: m.subject ?? '' })}
    >
      <Avatar name={name} size={32} />
      <span className="mail-row-text">
        <span className="mail-row-top">
          {m.is_unread && <i className="unread-dot" aria-label="Unread" />}
          <strong>{name}</strong>
          <span className="mail-row-subject">{m.subject || '(no subject)'}</span>
          {m.is_starred && <Icon name="star" size={14} className="mail-row-star" />}
        </span>
        <span className="mail-row-foot">
          <span className="mail-row-snippet">{m.ai_reason || m.snippet}</span>
          <time>{when(m.received_at)}</time>
        </span>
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

const lowerFirst = (s: string) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);
