import { Fragment, useState } from 'react';
import { Icon } from './Icon';
import { Button } from './ui';
import { ChatMarkdown } from './ChatMarkdown';
import type { Part } from '../lib/chat';
import { isDarkLogo, logoFor, logoSettled, useDark, useLogoKey } from '../lib/logos';
import { CATEGORY_LABEL, when, type EmailRow, type PendingChange } from '../lib/api';

/* The pieces of the chat: an answer as it streams, the lookups behind it
   (a search shows the emails it found), and a change's card. */

export function Answer({
  parts,
  live = false,
  onOpenEmail,
}: {
  parts: Part[];
  live?: boolean;
  onOpenEmail?: (email: EmailRow) => void;
}) {
  const lastText = parts.length > 0 && parts[parts.length - 1].kind === 'text';
  return (
    <div className="ask-a">
      {parts.map((p, i) =>
        p.kind === 'text' ? (
          <ChatMarkdown key={i} text={p.text} />
        ) : p.kind === 'lookup' ? (
          <LookupLine key={i} part={p} onOpenEmail={onOpenEmail} />
        ) : (
          <ChangeRow key={i} part={p} onOpenEmail={onOpenEmail} />
        ),
      )}
      {live && !lastText && (
        <div className="ask-thinking">
          <span />
          <span />
          <span />
        </div>
      )}
    </div>
  );
}

function lookupLabel(part: Part & { kind: 'lookup' }): string {
  const input = (part.input ?? {}) as { about?: string; folder?: string };
  const about = input.about?.trim().replace(/\.$/, '');
  switch (part.tool) {
    case 'find_emails':
      // Claude sometimes says what it's after as a question: "What's in Receipts".
      if (about && /^what/i.test(about)) return `${part.done ? 'Checked' : 'Checking'} ${about.charAt(0).toLowerCase()}${about.slice(1)}`;
      if (about) return `${part.done ? 'Searched for' : 'Searching for'} ${about}`;
      return part.done ? 'Searched your mail' : 'Searching your mail';
    case 'read_email':
      return part.done ? 'Read an email' : 'Reading an email';
    case 'mailbox_overview':
      return part.done ? 'Looked over your mail' : 'Looking over your mail';
    case 'open_attachment':
      return part.file ? `${part.done ? 'Opened' : 'Opening'} ${part.file}` : part.done ? 'Opened an attachment' : 'Opening an attachment';
    case 'list_folders':
      return part.done ? 'Looked at your folders' : 'Looking at your folders';
    default:
      return part.tool;
  }
}

/** How many emails a search shows before it offers the rest. */
const FIRST = 3;

function LookupLine({ part, onOpenEmail }: { part: Part & { kind: 'lookup' }; onOpenEmail?: (email: EmailRow) => void }) {
  const [open, setOpen] = useState(false);
  const emails = part.emails ?? [];
  const detail = !part.done
    ? 'looking…'
    : part.error
      ? 'failed'
      : part.total !== undefined
        ? `${part.total.toLocaleString()} ${part.total === 1 ? 'email' : 'emails'}`
        : null;
  return (
    <div className={`ask-lookup ${part.error ? 'is-error' : ''}`}>
      <button
        className="ask-lookup-line"
        onClick={() => setOpen((o) => !o)}
        disabled={emails.length === 0 && !part.error}
      >
        <Icon name={part.done ? (part.tool === 'read_email' ? 'mail-open' : part.tool === 'open_attachment' ? 'paperclip' : 'search') : 'refresh-cw'} size={13} className={part.done ? '' : 'spin'} />
        <span className="ask-lookup-label" title={lookupLabel(part)}>{lookupLabel(part)}</span>
        {detail && <span className="ask-lookup-detail">{detail}</span>}
        {(emails.length > 0 || part.error) && <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />}
      </button>
      {open && part.error && (
        <div className="ask-lookup-body">
          <p>{part.error}</p>
        </div>
      )}
      {open && emails.length > 0 && <EmailStack emails={emails} onOpen={onOpenEmail} />}
    </div>
  );
}

const STATUS_ICON = { applied: 'check', declined: 'x', failed: 'alert-circle' };

/** A change once it's been answered: one line, like a lookup, that opens on
 *  the emails it touched and the words it was given. */
function ChangeRow({ part, onOpenEmail }: { part: Part & { kind: 'change' }; onOpenEmail?: (email: EmailRow) => void }) {
  const [open, setOpen] = useState(false);
  const { said, body, emails, more, status, error } = part;
  const words = said.map((s) => (typeof s === 'string' ? s : s.name)).join(' ');
  const opens = !!body || emails.length > 0;
  return (
    <div className={`ask-lookup ask-change is-${status}`}>
      <button className="ask-lookup-line" onClick={() => setOpen((o) => !o)} disabled={!opens} aria-expanded={opens ? open : undefined}>
        <Icon name={STATUS_ICON[status]} size={13} strokeWidth={2.4} className="ask-change-mark" />
        <span className="ask-lookup-label" title={words}>
          {said.map((s, i) => (
            <Fragment key={i}>
              {i > 0 && ' '}
              {typeof s === 'string' ? s : <strong>{s.name}</strong>}
            </Fragment>
          ))}
        </span>
        {opens && <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />}
      </button>
      {error && <p className="ask-change-error">{error}</p>}
      {open && body && <p className="ask-change-body">{body}</p>}
      {open && emails.length > 0 && <EmailStack emails={emails} more={more} onOpen={onOpenEmail} />}
    </div>
  );
}

/** Emails as the chat shows them: the sender, the subject, Claude's line. */
export function EmailStack({
  emails,
  onOpen,
  first = FIRST,
  more = 0,
}: {
  emails: EmailRow[];
  onOpen?: (email: EmailRow) => void;
  first?: number;
  /** How many beyond `emails` aren't listed at all. */
  more?: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? emails : emails.slice(0, first);
  const hidden = emails.length - shown.length;
  return (
    <div className="email-stack">
      {shown.map((e) => (
        <EmailMini key={e.id} email={e} onOpen={onOpen} />
      ))}
      {hidden > 0 && (
        <button className="email-stack-more" onClick={() => setAll(true)}>
          Show {hidden} more
        </button>
      )}
      {hidden === 0 && more > 0 && <p className="email-stack-more is-static">and {more.toLocaleString()} more</p>}
    </div>
  );
}

function EmailMini({ email, onOpen }: { email: EmailRow; onOpen?: (email: EmailRow) => void }) {
  const name = email.from_name || email.from;
  return (
    <button className={`email-mini ${email.unread ? 'is-unread' : ''}`} onClick={() => onOpen?.(email)} disabled={!onOpen}>
      <Avatar name={name} email={email.from} size={28} />
      <span className="email-mini-text">
        <span className="email-mini-top">
          <strong>{name}</strong>
          <span className="email-mini-when">{when(email.received_at)}</span>
        </span>
        <span className="email-mini-subject">{email.subject || '(no subject)'}</span>
        {email.reason && (
          <span className="email-mini-reason">
            <Icon name="sparkles" size={11} />
            {email.category ? `${CATEGORY_LABEL[email.category]} · ` : ''}
            {email.reason}
          </span>
        )}
        {email.account && <span className="email-mini-account">In {email.account}</span>}
      </span>
    </button>
  );
}

/** A sender's logo, or their initial on a colour picked from their name, the same each time. */
export function Avatar({ name, email, size = 32 }: { name: string; email?: string; size?: number }) {
  const [settled, setSettled] = useState<{ url: string; loaded: boolean } | null>(null);
  const url = logoFor(email, useLogoKey(), useDark());
  const now = settled?.url === url ? settled : null;
  const letter = name.replace(/[^\p{L}\p{N}]/gu, '').charAt(0).toUpperCase() || '?';
  let hash = 0;
  for (const ch of name.toLowerCase()) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  const hue = Math.abs(hash) % 360;
  return (
    <span
      className={`avatar ${now?.loaded ? 'is-logo' : ''} ${url && isDarkLogo(url) ? 'is-dark' : ''}`}
      style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${hue} 42% 88%)`, color: `hsl(${hue} 45% 28%)` }}
      aria-hidden
    >
      {letter}
      {url && (now?.loaded ?? true) && (
        <img
          key={url}
          src={url}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          onLoad={() => {
            logoSettled(url, true);
            setSettled({ url, loaded: true });
          }}
          onError={() => {
            logoSettled(url, false);
            setSettled({ url, loaded: false });
          }}
        />
      )}
    </span>
  );
}

const KINDS: Record<string, { label: string; icon: string; danger?: boolean }> = {
  archive_emails: { label: 'Archive', icon: 'archive' },
  trash_emails: { label: 'Trash', icon: 'trash-2', danger: true },
  mark_read: { label: 'Read state', icon: 'mail-open' },
  star_emails: { label: 'Star', icon: 'star' },
  move_emails: { label: 'Move', icon: 'inbox' },
  always_treat_sender: { label: 'Sender rule', icon: 'user-round' },
  block_sender: { label: 'Block', icon: 'ban', danger: true },
  send_reply: { label: 'Reply', icon: 'send' },
  create_smart_folder: { label: 'Smart folder', icon: 'folder-plus' },
  file_emails: { label: 'File', icon: 'folder' },
  remove_from_folder: { label: 'Unfile', icon: 'folder' },
  rename_folder: { label: 'Rename folder', icon: 'pencil' },
  merge_folders: { label: 'Merge folders', icon: 'folder' },
  set_important_rule: { label: 'Important rule', icon: 'inbox' },
  remove_important_rule: { label: 'Important rule', icon: 'inbox' },
  set_priority: { label: 'Priority', icon: 'flag' },
  set_priority_rule: { label: 'Priority rule', icon: 'flag' },
  remove_priority_rule: { label: 'Priority rule', icon: 'flag' },
};

/**
 * One change Claude wants to make, on a card of its own: what it is, the
 * reply's text or the folder's rule, and the emails it touches. Its own
 * Apply and Decline sit at the bottom.
 */
export function PendingCard({
  change,
  decision,
  index,
  count,
  onDecide,
  onOpenEmail,
}: {
  change: PendingChange;
  decision?: boolean;
  index: number;
  count: number;
  onDecide: (id: string, applied: boolean) => void;
  onOpenEmail?: (email: EmailRow) => void;
}) {
  const kind = KINDS[change.tool] ?? { label: 'Change', icon: 'pencil' };
  const junk = change.tool === 'create_smart_folder' && change.title.includes('Junk/');
  const decided = decision !== undefined;
  return (
    <div className={`ask-pending-card ${decided ? 'is-decided' : ''} ${junk ? 'is-junk' : ''}`}>
      <div className="apc-head">
        <span className="apc-badge">
          <Icon name={junk ? 'ban' : kind.icon} size={15} />
        </span>
        <div className="apc-heading">
          <span className="apc-kind">
            {junk ? 'Junk rule' : kind.label}
            {count > 1 && (
              <span className="apc-step">
                {' '}
                · {index + 1} of {count}
              </span>
            )}
          </span>
          <strong>{change.title}</strong>
        </div>
        {decided && (
          <span className={`apc-said ${decision ? 'is-yes' : 'is-no'}`}>
            <Icon name={decision ? 'check' : 'x'} size={13} strokeWidth={2.6} />
            {decision ? 'Will apply' : 'Will decline'}
          </span>
        )}
      </div>

      {change.body && (
        <div className={change.tool === 'send_reply' ? 'apc-letter' : 'apc-rule'}>
          {change.tool === 'create_smart_folder' && (
            <span className="apc-rule-label">
              <Icon name="sparkles" size={12} /> What goes in it
            </span>
          )}
          <p>{change.body}</p>
        </div>
      )}

      {change.emails.length > 0 && (
        <div className="apc-rows">
          {change.emails.length > 1 && (
            <div className="apc-rows-head">
              {change.tool === 'send_reply' ? 'In reply to' : `Touches ${change.emails.length.toLocaleString()} emails`}
            </div>
          )}
          <EmailStack emails={change.emails} onOpen={onOpenEmail} first={4} />
        </div>
      )}

      {!decided && (
        <div className="apc-actions">
          <Button tone="ghost" onClick={() => onDecide(change.id, false)}>
            Decline
          </Button>
          <Button
            tone={kind.danger ? 'danger' : 'primary'}
            icon={change.tool === 'send_reply' ? 'send' : 'check'}
            onClick={() => onDecide(change.id, true)}
          >
            {change.tool === 'send_reply' ? 'Send' : 'Apply'}
          </Button>
        </div>
      )}
    </div>
  );
}
