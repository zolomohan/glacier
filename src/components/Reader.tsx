import { useEffect, useState } from 'react';
import { Icon } from './Icon';
import { Button, IconButton, TextArea } from './ui';
import { EmailBody } from './EmailBody';
import { Avatar } from './ChatParts';
import { api, CATEGORY_LABEL, errorText, type Category, type MessageBody } from '../lib/api';
import { toast, toastError } from '../lib/toasts';

/** What the reader needs to know about an email before its body arrives. */
export interface ReaderEmail {
  id: string;
  fromName: string | null;
  from: string;
  subject: string | null;
  receivedAt: number;
  unread: boolean;
  starred: boolean;
  category: Category | null;
  reason: string | null;
}

const MOVES: { to: Category; icon: string }[] = [
  { to: 'important', icon: 'inbox' },
  { to: 'everyday', icon: 'mail' },
  { to: 'promotion', icon: 'megaphone' },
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
  onClose,
}: {
  email: ReaderEmail;
  /** It has left the screen it was on (archived, trashed, moved). */
  onGone: () => void;
  /** Read, starred: the list should redraw it. */
  onChanged: (patch: Partial<ReaderEmail>) => void;
  onAsk: (email: ReaderEmail) => void;
  onDiscard: (email: ReaderEmail) => void;
  onClose?: () => void;
}) {
  const [body, setBody] = useState<MessageBody | null>(null);
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);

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
                {MOVES.filter((m) => m.to !== email.category).map((m) => (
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
          <Button size="sm" tone="secondary" icon="ban" onClick={() => onDiscard(email)}>
            Discard emails like this
          </Button>
        </div>
      </header>

      <div className="reader-meta">
        <h2 className="reader-subject">{email.subject || '(no subject)'}</h2>
        <div className="reader-from">
          <Avatar name={name} size={36} />
          <div>
            <strong>{name}</strong>
            <span>{email.fromName ? email.from : ''}</span>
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
              title="Have Claude draft it in the chat"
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
