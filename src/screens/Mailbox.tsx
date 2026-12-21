import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../components/Icon';
import { Button, Empty, IconButton } from '../components/ui';
import { Avatar } from '../components/ChatParts';
import { Reader, type ReaderEmail } from '../components/Reader';
import { api, errorText, JUNK_PREFIX, when, type Folder, type MessageSummary, type SmartRule, type View } from '../lib/api';
import { toast, toastError } from '../lib/toasts';

const HEADS: Record<string, { title: string; hint: string }> = {
  important: { title: 'Important', hint: 'What Claude thinks needs you.' },
  other: { title: 'Other', hint: 'Still in your inbox, just not worth interrupting you for.' },
  promotions: { title: 'Promotions', hint: 'Ads and offers Claude archived. They never reach your inbox.' },
  archive: { title: 'Archive', hint: 'Everything out of the inbox.' },
  sent: { title: 'Sent', hint: 'What you sent.' },
};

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
 * right. A folder Claude keeps filled says what it's filling it with, and
 * offers to stop.
 */
export function Mailbox({
  view,
  folder,
  rule,
  refreshKey,
  onAsk,
  onDiscard,
  onAskAttachment,
  onCountsChanged,
}: {
  view: View;
  folder?: Folder;
  rule?: SmartRule;
  /** Bumped when mail changed elsewhere (a sync, the chat). */
  refreshKey: number;
  onAsk: (email: ReaderEmail) => void;
  onDiscard: (email: ReaderEmail) => void;
  onAskAttachment: (email: ReaderEmail, filename: string) => void;
  onCountsChanged: () => void;
}) {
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
    setQuery('');
  }, [key]);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), query ? 180 : 0);
    return () => window.clearTimeout(t);
  }, [load, refreshKey, query]);

  const junk = folder?.name.startsWith(JUNK_PREFIX) ?? false;
  const head = folder
    ? {
        title: junk ? folder.name.slice(JUNK_PREFIX.length) : folder.name,
        hint: junk ? 'Junk. Mail here never reaches your inbox.' : `${folder.message_count.toLocaleString()} emails`,
      }
    : HEADS[key] ?? { title: key, hint: '' };

  const stopFiling = async () => {
    if (!folder) return;
    try {
      await api.deleteSmartRule(folder.id);
      toast(`Claude won't file new mail into ${head.title} any more`);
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
    <div className="mailbox">
      <section className="mail-list-pane">
        <header className="mail-head">
          <div>
            <h1>
              {junk && <Icon name="ban" size={20} />} {head.title}
            </h1>
            <p>{head.hint}</p>
          </div>
          <IconButton icon="refresh-cw" label="Refresh" onClick={() => void load()} />
        </header>
        {rule && (
          <div className={`mail-rule ${junk ? 'is-junk' : ''}`}>
            <Icon name="sparkles" size={14} />
            <span>
              Claude files new mail here when it's <em>{lowerFirst(rule.description)}</em>
            </span>
            <Button size="sm" tone="ghost" onClick={stopFiling}>
              Stop
            </Button>
          </div>
        )}
        <label className="mail-search">
          <Icon name="search" size={15} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search ${head.title}`} />
        </label>
        <div className="mail-rows">
          {error && <p className="mail-error">{error}</p>}
          {messages === null && !error && <ListSkeleton />}
          {messages?.length === 0 && (
            <Empty
              art="inbox"
              tone={key === 'important' ? 'green' : 'blue'}
              title={query ? 'Nothing matches' : key === 'important' ? 'Nothing needs you' : 'Nothing here'}
              body={query ? undefined : key === 'important' ? 'Claude will put anything important here as it arrives.' : undefined}
            />
          )}
          {messages?.map((m) => (
            <MailRow key={m.gmail_message_id} m={m} active={open?.id === m.gmail_message_id} onOpen={() => setOpen(toReader(m))} />
          ))}
        </div>
      </section>
      <section className="mail-reader-pane">
        {open ? (
          <Reader email={open} onGone={gone} onChanged={patch} onAsk={onAsk} onDiscard={onDiscard} onAskAttachment={onAskAttachment} />
        ) : (
          <div className="reader-empty">
            <Icon name="mail-open" size={28} />
            <p>Pick an email to read it.</p>
          </div>
        )}
      </section>
    </div>
  );
}

function MailRow({ m, active, onOpen }: { m: MessageSummary; active: boolean; onOpen: () => void }) {
  const name = m.sender_name || m.sender_email;
  return (
    <button className={`mail-row ${active ? 'is-active' : ''} ${m.is_unread ? 'is-unread' : ''}`} onClick={onOpen}>
      <Avatar name={name} size={34} />
      <span className="mail-row-text">
        <span className="mail-row-top">
          <strong>{name}</strong>
          {m.is_starred && <Icon name="star" size={12} className="mail-row-star" />}
          <time>{when(m.received_at)}</time>
        </span>
        <span className="mail-row-subject">{m.subject || '(no subject)'}</span>
        <span className="mail-row-snippet">{m.ai_reason ? <><Icon name="sparkles" size={11} /> {m.ai_reason}</> : m.snippet}</span>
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
