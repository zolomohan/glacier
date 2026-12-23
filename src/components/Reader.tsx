import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';
import { Button, IconButton, TextArea } from './ui';
import { EmailBody } from './EmailBody';
import { Avatar } from './ChatParts';
import { api, CATEGORY_LABEL, errorText, PRIORITY_LABEL, type Category, type MessageBody, type Priority } from '../lib/api';
import { MenuList, Popover } from './Popover';
import { priorityEntries } from '../lib/priority';
import { toast, toastError } from '../lib/toasts';

/** What the reader needs to know about an email before its body arrives. */
export interface ReaderEmail {
  id: string;
  /** The account it's in, when it was opened from the chat and there are several. */
  account?: string;
  fromName: string | null;
  from: string;
  subject: string | null;
  receivedAt: number;
  unread: boolean;
  starred: boolean;
  category: Category | null;
  reason: string | null;
  /** Null or left out is normal. */
  priority?: Priority | null;
}

const MOVES: { to: Category; icon: string }[] = [
  { to: 'important', icon: 'inbox' },
  { to: 'promotion', icon: 'ban' },
];

/**
 * One email, open. Claude's line on why it's where it is sits above the
 * body; the two ways to bring Claude in (ask about it, or keep mail like it
 * out of the inbox for good) sit beside the usual buttons.
 */
export function Reader({
  email,
  onGone,
  onChanged,
  onAsk,
  onDiscard,
  onPrioritize,
  onAskAttachment,
  onClose,
  replyNow = false,
  onReplying,
}: {
  email: ReaderEmail;
  /** It has left the screen it was on (archived, trashed, moved). */
  onGone: () => void;
  /** Read, starred: the list should redraw it. */
  onChanged: (patch: Partial<ReaderEmail>) => void;
  onAsk: (email: ReaderEmail) => void;
  onDiscard: (email: ReaderEmail) => void;
  /** Hands the email to the chat to give ones like it this priority too. */
  onPrioritize?: (email: ReaderEmail, level: Priority) => void;
  /** Hands the email to the chat with a question about one attachment. */
  onAskAttachment?: (email: ReaderEmail, filename: string) => void;
  onClose?: () => void;
  /** Opened to be answered: the reply is up as soon as it is. */
  replyNow?: boolean;
  onReplying?: () => void;
}) {
  const [opening, setOpening] = useState<string | null>(null);
  const [body, setBody] = useState<MessageBody | null>(null);
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [ranking, setRanking] = useState(false);
  const rankButton = useRef<HTMLSpanElement>(null);

  const prioritize = (level: Priority) => {
    api
      .setPriority(email.id, level)
      .then(() => onChanged({ priority: level === 'normal' ? null : level }))
      .catch((e) => toastError(errorText(e)));
    onPrioritize?.(email, level);
  };

  useEffect(() => {
    let live = true;
    setBody(null);
    setReplying(false);
    setReply('');
    setMoveOpen(false);
    api
      .getMessageBody(email.id)
      .then((b) => live && setBody(b))
      .catch((e) => live && setBody({ html: null, text: errorText(e) }));
    if (email.unread) {
      api.setRead(email.id, true).then(() => onChanged({ unread: false })).catch(() => {});
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [email.id]);

  // After the effect above, which puts away the last email's reply.
  useEffect(() => {
    if (!replyNow) return;
    setReplying(true);
    onReplying?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replyNow, email.id]);

  const act = async (what: () => Promise<unknown>, done: string, gone = true) => {
    try {
      await what();
      toast(done);
      if (gone) onGone();
    } catch (e) {
      toastError(errorText(e));
    }
  };

  const send = async () => {
    if (!reply.trim()) return;
    setSending(true);
    try {
      await api.reply(email.id, reply);
      toast('Reply sent');
      setReplying(false);
      setReply('');
    } catch (e) {
      toastError(errorText(e));
    } finally {
      setSending(false);
    }
  };

  const name = email.fromName || email.from;
  return (
    <article className="reader">
      <header className="reader-head">
        <div className="reader-tools">
          {onClose && <IconButton icon="x" label="Close" onClick={onClose} />}
          <IconButton icon="corner-up-left" label="Reply" onClick={() => setReplying(true)} />
          <IconButton icon="archive" label="Archive" onClick={() => act(() => api.archiveMessage(email.id), 'Archived')} />
          <IconButton
            icon="star"
            label={email.starred ? 'Unstar' : 'Star'}
            className={email.starred ? 'is-starred' : ''}
            onClick={() =>
              act(() => api.setStarred(email.id, !email.starred), email.starred ? 'Unstarred' : 'Starred', false).then(() =>
                onChanged({ starred: !email.starred }),
              )
            }
          />
          <IconButton
            icon="mail"
            label="Mark unread"
            onClick={() => act(() => api.setRead(email.id, false), 'Marked unread', false).then(() => onChanged({ unread: true }))}
          />
          <div className="reader-move">
            <IconButton icon="inbox" label="Move to…" onClick={() => setMoveOpen((o) => !o)} />
            {moveOpen && (
              <div className="reader-move-menu">
                {MOVES.filter((m) => m.to !== (email.category === 'promotion' ? 'promotion' : 'important')).map((m) => (
                  <button
                    key={m.to}
                    onClick={() =>
                      act(async () => {
                        const c = await api.setCategory(email.id, m.to);
                        if (c.times >= 2) toast(`Claude will remember that for ${c.sender}`);
                      }, `Moved to ${CATEGORY_LABEL[m.to]}`)
                    }
                  >
                    <Icon name={m.icon} size={15} />
                    {CATEGORY_LABEL[m.to]}
                  </button>
                ))}
              </div>
            )}
          </div>
          <IconButton icon="trash-2" label="Move to Trash" onClick={() => act(() => api.trashMessage(email.id), 'Moved to Trash')} />
        </div>
        <div className="reader-claude">
          <Button size="sm" tone="ghost" icon="sparkles" onClick={() => onAsk(email)}>
            Ask Claude
          </Button>
          {onPrioritize && (
            <span ref={rankButton}>
              <Button size="sm" tone="secondary" icon="flag" onClick={() => setRanking((r) => !r)}>
                {email.priority ? `${PRIORITY_LABEL[email.priority]} priority` : 'Set priority'}
              </Button>
            </span>
          )}
          <Popover open={ranking} onClose={() => setRanking(false)} anchor={rankButton} width={220} label="Priority for emails like this">
            <MenuList entries={priorityEntries(email.priority, prioritize)} onDone={() => setRanking(false)} />
          </Popover>
          <Button size="sm" tone="secondary" icon="ban" onClick={() => onDiscard(email)}>
            Discard emails like this
          </Button>
        </div>
      </header>

      <div className="reader-meta">
        <h2 className="reader-subject">{email.subject || '(no subject)'}</h2>
        <div className="reader-from">
          <Avatar name={name} email={email.from} size={36} />
          <div>
            <strong>{name}</strong>
            <span>{email.fromName ? email.from : ''}</span>
            {email.account && <span>In {email.account}</span>}
          </div>
          <time>{new Date(email.receivedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
        </div>
        {email.reason && (
          <p className="reader-why">
            <Icon name="sparkles" size={13} />
            <span>
              {email.category && <strong>{CATEGORY_LABEL[email.category]}. </strong>}
              {email.reason}
            </span>
          </p>
        )}
      </div>

      {body?.attachments && body.attachments.length > 0 && (
        <div className="reader-files">
          {body.attachments.map((a) => (
            <span key={a.part} className="reader-file">
              <button
                className="reader-file-open"
                disabled={opening === a.part}
                title="Save to Downloads and open"
                onClick={async () => {
                  setOpening(a.part);
                  try {
                    await api.openAttachment(email.id, a.part);
                  } catch (e) {
                    toastError(errorText(e));
                  } finally {
                    setOpening(null);
                  }
                }}
              >
                <Icon name="paperclip" size={13} />
                <span className="reader-file-name">{a.filename}</span>
                <small>{fileSize(a.size)}</small>
              </button>
              {onAskAttachment && (
                <button
                  className="reader-file-ask"
                  title="Ask Claude about this file"
                  aria-label={`Ask Claude about ${a.filename}`}
                  onClick={() => onAskAttachment(email, a.filename)}
                >
                  <Icon name="sparkles" size={13} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      <EmailBody body={body} />

      {replying && (
        <div className="reader-reply">
          <TextArea
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            placeholder={`Reply to ${name}…`}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
            }}
          />
          <div className="reader-reply-actions">
            <Button
              tone="ghost"
              icon="sparkles"
              onClick={() => onAsk(email)}
            >
              Draft with Claude
            </Button>
            <span className="spacer" />
            <Button tone="ghost" onClick={() => setReplying(false)}>
              Cancel
            </Button>
            <Button tone="primary" icon="send" onClick={send} disabled={!reply.trim() || sending}>
              {sending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </div>
      )}
    </article>
  );
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
