import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from '../components/Icon';
import { Button, Confirm } from '../components/ui';
import { Answer, PendingCard } from '../components/ChatParts';
import { EmailLinks } from '../components/ChatMarkdown';
import {
  ask, decide, decideAll, deleteChat, dropSelection, isAutoKey, newChat, openChat, refreshChats, renameChat, stop,
  takeReturned, toggleAutoMode, turns, useAutoMode, useChat, type Selection,
} from '../lib/chat';
import { spring } from '../lib/motion';
import type { AiInfo, EmailRow } from '../lib/api';

/** What the empty chat offers to start with. */
const STARTERS: { icon: string; text: string }[] = [
  { icon: 'inbox', text: 'What needs my attention today?' },
  { icon: 'clock-3', text: 'Catch me up on everything since yesterday' },
  { icon: 'plane', text: 'Make a folder for all my flights' },
  { icon: 'ticket', text: 'Make a folder for my movie tickets' },
  { icon: 'newspaper', text: 'Find newsletters I never open and send them to Junk' },
  { icon: 'send', text: 'Draft replies to anything waiting on me' },
];

/**
 * The chat with Claude: the main way into the mail. Claude looks things up
 * as it needs to (each search shows as a line that opens onto the emails it
 * found) and when asked to change something it lays the change out on a
 * card and waits: nothing happens in Gmail until it is applied here.
 */
export function Chat({
  ai,
  onOpenSettings,
  onOpenEmail,
  onOpenEmailId,
}: {
  ai: AiInfo | null;
  onOpenSettings: () => void;
  onOpenEmail: (email: EmailRow) => void;
  /** Opens an email linked from an answer, by id. */
  onOpenEmailId: (id: string) => void;
}) {
  const chat = useChat();
  const auto = useAutoMode();
  const [draft, setDraft] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const listRoot = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void refreshChats();
  }, []);

  useEffect(() => {
    if (!listOpen) return;
    void refreshChats();
    const onDown = (e: MouseEvent) => {
      if (!listRoot.current?.contains(e.target as Node)) setListOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setListOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [listOpen]);

  // ⇧Tab turns auto mode on and off.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (isAutoKey(e)) {
        e.preventDefault();
        toggleAutoMode();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // A question that didn't get an answer comes back to be asked again, and
  // words put in from elsewhere ("Discard emails like this") land here.
  useEffect(() => {
    if (chat.returned === null) return;
    const q = takeReturned();
    if (q) {
      setDraft(q);
      input.current?.focus({ preventScroll: true });
    }
  }, [chat.returned]);

  useEffect(() => {
    if (chat.selection) input.current?.focus({ preventScroll: true });
  }, [chat.selection]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draft]);

  const history = turns(chat.messages);
  const busy = chat.run !== null;
  const waiting = chat.pending.length > 0;
  const connected = ai?.source != null;
  const fresh = history.length === 0 && !chat.asking;

  // Follows the answer down as it comes in, unless you've scrolled up.
  const following = useRef(true);
  useEffect(() => {
    const pane = scrollParent(bottom.current);
    if (!pane) return;
    const onScroll = () => {
      following.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 120;
    };
    pane.addEventListener('scroll', onScroll, { passive: true });
    return () => pane.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => {
    const pane = scrollParent(bottom.current);
    if (following.current && pane) pane.scrollTop = pane.scrollHeight;
  }, [chat.live, chat.messages, chat.pending, chat.asking]);

  const submit = (text = draft) => {
    if ((!text.trim() && !chat.selection) || busy || waiting || !connected) return;
    following.current = true;
    setDraft('');
    void ask(text);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const saveRename = async () => {
    const r = renaming;
    setRenaming(null);
    if (!r || !r.title.trim()) return;
    try {
      await renameChat(r.id, r.title);
    } catch {
      void refreshChats();
    }
  };

  return (
    <div className="screen ask-screen chat-screen">
      <Confirm
        open={deleting !== null}
        title="Delete this chat?"
        onCancel={() => setDeleting(null)}
        onConfirm={async () => {
          const id = deleting;
          setDeleting(null);
          if (id) await deleteChat(id);
        }}
      >
        The conversation goes for good. Anything it changed in your mail stays as it is.
      </Confirm>

      <header className="screen-head ask-head">
        <div className="ask-title" ref={listRoot}>
          <div className="head-title">
            <button className="ask-title-button" onClick={() => setListOpen((o) => !o)} aria-expanded={listOpen} title="Your chats">
              <h1>{chat.chatId ? chat.title || 'Untitled chat' : 'Chat'}</h1>
              <Icon name="chevron-down" size={18} />
            </button>
          </div>
          <AnimatePresence>
            {listOpen && (
              <motion.div
                className="ask-chats"
                initial={{ opacity: 0, y: -6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -4, scale: 0.98 }}
                transition={{ duration: 0.14 }}
              >
                <div className="ask-chats-label">Your chats</div>
                <div className="ask-chats-list">
                  {chat.chats.length === 0 && <p className="ask-chats-none">Every chat is kept here.</p>}
                  {chat.chats.map((c) => (
                    <div key={c.id} className={`ask-chat-item ${c.id === chat.chatId ? 'is-active' : ''}`}>
                      {renaming?.id === c.id ? (
                        <input
                          className="ask-chat-rename"
                          value={renaming.title}
                          maxLength={120}
                          autoFocus
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => setRenaming({ id: c.id, title: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void saveRename();
                            else if (e.key === 'Escape') {
                              e.stopPropagation();
                              setRenaming(null);
                            }
                          }}
                          onBlur={() => void saveRename()}
                          aria-label="Chat name"
                        />
                      ) : (
                        <button
                          className="ask-chat-open"
                          onClick={() => {
                            setListOpen(false);
                            void openChat(c.id);
                          }}
                          disabled={busy}
                          title={c.title}
                        >
                          <span className="ask-chat-title">{c.title}</span>
                          <span className="ask-chat-when">{whenChat(c.updatedAt)}</span>
                        </button>
                      )}
                      <button
                        className="ask-chat-delete is-rename"
                        onClick={() => setRenaming({ id: c.id, title: c.title })}
                        aria-label="Rename chat"
                        title="Rename chat"
                      >
                        <Icon name="pencil" size={14} />
                      </button>
                      <button
                        className="ask-chat-delete"
                        onClick={() => setDeleting(c.id)}
                        disabled={busy && c.id === chat.chatId}
                        aria-label="Delete chat"
                        title="Delete chat"
                      >
                        <Icon name="trash-2" size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        <div className="head-actions">
          {chat.chatId && (
            <Button
              icon="plus"
              onClick={() => {
                setListOpen(false);
                newChat();
              }}
            >
              New chat
            </Button>
          )}
        </div>
      </header>

      {ai && !connected && (
        <div className="ask-notice">
          <Icon name="alert-circle" size={16} />
          <span>Claude isn't connected yet. Sign in with the ant CLI or add an API key to start.</span>
          <Button tone="ghost" onClick={onOpenSettings}>
            Open Settings
          </Button>
        </div>
      )}

      <EmailLinks.Provider value={onOpenEmailId}>
      <div className="ask-log">
        {fresh && (
          <motion.div className="chat-hello" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
            <span className="chat-hello-mark">
              <Icon name="sparkles" size={22} />
            </span>
            <h2>What can I do with your mail?</h2>
            <p>
              Ask about anything in your inbox, have me reply or tidy up, or tell me what to keep out of sight. I sort every new
              email into Important, Other and Promotions as it arrives.
            </p>
            <div className="chat-starters">
              {STARTERS.map((s) => (
                <button key={s.text} className="chat-starter" onClick={() => submit(s.text)} disabled={!connected || busy}>
                  <Icon name={s.icon} size={15} />
                  <span>{s.text}</span>
                </button>
              ))}
            </div>
          </motion.div>
        )}

        {history.map((turn, i) => (
          <div key={i} className="ask-turn">
            <Question text={turn.question} selected={turn.selected} />
            <Answer parts={turn.answer} onOpenEmail={onOpenEmail} />
          </div>
        ))}

        {chat.asking && <Question text={chat.asking} selected={chat.askingSelection?.emails ?? []} />}
        {chat.live && <Answer parts={chat.live} live onOpenEmail={onOpenEmail} />}

        <AnimatePresence>
          {waiting && !busy && (
            <motion.div
              className="ask-pending"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={spring}
            >
              <div className="ask-pending-head">
                <span>
                  {chat.pending.length === 1 ? 'Claude wants to do this' : `Claude wants to do ${chat.pending.length} things`}
                  <small>Nothing changes in Gmail until you apply it. ⇧Tab turns on auto mode, which applies changes as they come.</small>
                </span>
                {chat.pending.length > 1 && (
                  <span className="ask-pending-all">
                    <Button tone="ghost" onClick={() => decideAll(false)}>
                      Decline all
                    </Button>
                    <Button tone="primary" onClick={() => decideAll(true)}>
                      Apply all
                    </Button>
                  </span>
                )}
              </div>
              {chat.pending.map((p, i) => (
                <PendingCard
                  key={p.id}
                  change={p}
                  decision={chat.decisions[p.id]}
                  index={i}
                  count={chat.pending.length}
                  onDecide={decide}
                  onOpenEmail={onOpenEmail}
                />
              ))}
            </motion.div>
          )}
        </AnimatePresence>

        {chat.error && (
          <div className="ask-error">
            <Icon name="alert-circle" size={16} />
            <span>{chat.error}</span>
          </div>
        )}
        <div ref={bottom} />
      </div>
      </EmailLinks.Provider>

      <div className="ask-composer">
        {chat.selection && (
          <div className="ask-attached">
            <SelectionChip selection={chat.selection} onRemove={dropSelection} />
          </div>
        )}
        <div className="ask-compose-row">
          <button
            className={`ask-auto ${auto ? 'is-on' : ''}`}
            onClick={toggleAutoMode}
            aria-pressed={auto}
            title={auto ? 'Auto mode is on: changes apply without asking  ⇧Tab' : 'Auto mode: apply changes without asking  ⇧Tab'}
          >
            <Icon name="zap" size={14} strokeWidth={2.4} />
            {auto && <span>Auto</span>}
          </button>
          <textarea
            ref={input}
            rows={1}
            value={draft}
            placeholder={waiting ? 'Apply or decline the change first' : connected ? 'Ask about your mail, or tell Claude what to do' : 'Connect Claude in Settings to start'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            disabled={(waiting && !busy) || !connected}
            autoFocus
          />
          {busy ? (
            <button className="ask-send is-stop" onClick={stop} aria-label="Stop" title="Stop">
              <Icon name="square" size={13} strokeWidth={3} />
            </button>
          ) : (
            <button
              className="ask-send"
              onClick={() => submit()}
              disabled={(!draft.trim() && !chat.selection) || waiting || !connected}
              aria-label="Send"
              title="Send  ↵"
            >
              <Icon name="arrow-up" size={17} strokeWidth={2.4} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function SelectionChip({ selection, onRemove }: { selection: Selection; onRemove?: () => void }) {
  const first = selection.emails[0];
  const label =
    selection.emails.length === 1
      ? `${first.from}: ${first.subject || '(no subject)'}`
      : `${selection.emails.length} emails`;
  return (
    <span className="ask-file is-selection" title={label}>
      <Icon name="mail" size={13} />
      <span className="ask-file-name">{label}</span>
      {onRemove && (
        <button onClick={onRemove} aria-label="Remove">
          <Icon name="x" size={12} strokeWidth={2.4} />
        </button>
      )}
    </span>
  );
}

function Question({ text, selected }: { text: string; selected: Selection['emails'] }) {
  return (
    <div className="ask-q">
      {selected.length > 0 && (
        <div className="ask-q-files">
          <SelectionChip selection={{ emails: selected }} />
        </div>
      )}
      {text && <div className="ask-q-bubble">{text}</div>}
    </div>
  );
}

function whenChat(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if ((now.getTime() - ms) / 86_400_000 < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}
