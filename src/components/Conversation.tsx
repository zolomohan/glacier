import { useEffect, useRef } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from './Icon';
import { Button } from './ui';
import { Answer, PendingCard } from './ChatParts';
import { SelectionChips } from './Composer';
import { EmailLinks } from './ChatMarkdown';
import { decide, decideAll, turns, useChat, type Selection } from '../lib/chat';
import { ease } from '../lib/motion';
import type { EmailRow } from '../lib/api';

/** Whether the chat has nothing in it yet, so its place can greet you. */
export const isFresh = (chat: ReturnType<typeof useChat>) => chat.messages.length === 0 && !chat.asking && !chat.error;

/**
 * The exchange itself: each question, Claude's lookups and answer, and any
 * changes waiting for a yes. Follows the answer down as it comes in, unless
 * you've scrolled up.
 */
export function Conversation({
  onOpenEmail,
  onOpenEmailId,
}: {
  onOpenEmail: (email: EmailRow) => void;
  /** Opens an email linked from an answer, by id. */
  onOpenEmailId: (id: string) => void;
}) {
  const chat = useChat();
  const busy = chat.run !== null;
  const waiting = chat.pending.length > 0;
  const bottom = useRef<HTMLDivElement>(null);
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

  // A question just asked is always brought into view.
  useEffect(() => {
    if (chat.asking) following.current = true;
  }, [chat.asking]);

  useEffect(() => {
    const pane = scrollParent(bottom.current);
    if (following.current && pane) pane.scrollTop = pane.scrollHeight;
  }, [chat.live, chat.messages, chat.pending, chat.asking]);

  return (
    <EmailLinks.Provider value={onOpenEmailId}>
      <div className="ask-log">
        {turns(chat.messages).map((turn, i) => (
          <div key={i} className="ask-turn">
            <Question text={turn.question} selected={turn.selected} />
            <Answer parts={turn.answer} onOpenEmail={onOpenEmail} />
          </div>
        ))}

        {chat.asking && <Question text={chat.asking} selected={chat.askingSelection} />}
        {chat.live && <Answer parts={chat.live} live onOpenEmail={onOpenEmail} />}

        <AnimatePresence>
          {waiting && !busy && (
            <motion.div
              className="ask-pending"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={ease}
            >
              <div className="ask-pending-head">
                <span>
                  {chat.pending.length === 1 ? 'Claude wants to do this' : `Claude wants to do ${chat.pending.length} things`}
                  <small>Nothing changes in your mail until you apply it.</small>
                </span>
                {chat.pending.length > 1 && (
                  <span className="ask-pending-all">
                    <Button tone="ghost" size="sm" onClick={() => decideAll(false)}>
                      Decline all
                    </Button>
                    <Button tone="primary" size="sm" onClick={() => decideAll(true)}>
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
            <Icon name="alert-circle" size={14} />
            <span>{chat.error}</span>
          </div>
        )}
        <div ref={bottom} />
      </div>
    </EmailLinks.Provider>
  );
}

function Question({ text, selected }: { text: string; selected: Selection | null }) {
  return (
    <div className="ask-q">
      {selected && selected.emails.length + selected.folders.length > 0 && (
        <div className="ask-q-files">
          <SelectionChips selection={selected} />
        </div>
      )}
      {text && <div className="ask-q-bubble">{text}</div>}
    </div>
  );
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
