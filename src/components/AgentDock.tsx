import { useMemo } from 'react';
import { motion } from 'motion/react';
import { Icon } from './Icon';
import { Composer } from './Composer';
import { Conversation, isFresh } from './Conversation';
import { EXAMPLES } from '../screens/Chat';
import { ask, newChat, useChat } from '../lib/chat';
import type { AiInfo, EmailRow } from '../lib/api';

/**
 * The chat, docked over whatever screen is open. It is the same chat as the
 * agent's page: expanding it carries on there.
 */
export function AgentDock({
  ai,
  onAiChanged,
  onMinimize,
  onClose,
  onExpand,
  onOpenEmail,
  onOpenEmailId,
}: {
  ai: AiInfo | null;
  onAiChanged: () => Promise<void>;
  onMinimize: () => void;
  onClose: () => void;
  onExpand: () => void;
  onOpenEmail: (email: EmailRow) => void;
  onOpenEmailId: (id: string) => void;
}) {
  const chat = useChat();
  const connected = ai?.source != null;
  return (
    <motion.section
      className="dock"
      aria-label="Agent"
      initial={{ opacity: 0, y: 12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 12, scale: 0.98 }}
      transition={{ duration: 0.16, ease: [0.25, 0.46, 0.45, 0.94] }}
    >
      <header className="dock-head">
        <h2>{chat.chatId ? chat.title || 'Untitled chat' : 'New chat'}</h2>
        <button className="round is-md" onClick={onMinimize} aria-label="Minimize" data-tip="Minimize">
          <Icon name="minus" size={14} strokeWidth={2.2} />
        </button>
        <button className="round is-md" onClick={onExpand} aria-label="Expand" data-tip="Open full page">
          <Icon name="maximize-2" size={13} strokeWidth={2.2} />
        </button>
        <button
          className="round is-md"
          aria-label="Close"
          data-tip="Close"
          onClick={() => {
            // Closing puts this chat away; it stays in the history. One that
            // is still answering or waiting on a yes is only hidden.
            if (!chat.run && chat.pending.length === 0) newChat();
            onClose();
          }}
        >
          <Icon name="x" size={14} strokeWidth={2.2} />
        </button>
      </header>
      <div className="dock-body">
        {isFresh(chat) ? (
          <div className="dock-hello">
            <Ripple />
            <h3>Try Glacier Agent</h3>
            <p>Ask anything or tell Claude what you need</p>
            <div className="dock-chips">
              {EXAMPLES.map((e) => (
                <button key={e.title} className="pill" disabled={!connected} onClick={() => void ask(e.prompt)}>
                  <Icon name={e.icon} size={14} strokeWidth={2.2} className="is-lit" />
                  {e.title}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <Conversation onOpenEmail={onOpenEmail} onOpenEmailId={onOpenEmailId} />
        )}
      </div>
      <div className="dock-foot">
        <Composer ai={ai} onAiChanged={onAiChanged} compact placeholder="Ask about this mail, or anything else" />
      </div>
    </motion.section>
  );
}

const COLS = 23;
const ROWS = 11;
const CELL = 24;

/** The pointer, and a field of its echoes that lights outwards from it once
 *  as the panel opens, then fades. */
function Ripple() {
  const cells = useMemo(() => {
    const out: { key: string; left: number; top: number; delay: number }[] = [];
    const midCol = (COLS - 1) / 2;
    const midRow = ROWS - 1;
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (r === midRow && c === midCol) continue;
        out.push({
          key: `${r}-${c}`,
          left: (c - midCol) * CELL,
          top: (r - midRow) * CELL,
          delay: Math.hypot(c - midCol, r - midRow) * 55,
        });
      }
    }
    return out;
  }, []);
  return (
    <div className="ripple" aria-hidden>
      {cells.map((c) => (
        <span key={c.key} style={{ left: c.left, top: c.top, animationDelay: `${c.delay}ms` }}>
          <Icon name="mouse-pointer-2" size={14} strokeWidth={2} />
        </span>
      ))}
      <Icon name="mouse-pointer-2" size={14} strokeWidth={2.2} className="is-lit" />
    </div>
  );
}
