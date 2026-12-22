import { useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from '../components/Icon';
import { Mark } from '../components/Mark';
import { ChatHistory } from '../components/ChatHistory';
import { Composer } from '../components/Composer';
import { Conversation, isFresh } from '../components/Conversation';
import { AgentDrop } from '../components/EmailDrag';
import { PanelHeader } from '../components/Shell';
import { ask, newChat, saveChat, unsaveChat, useChat } from '../lib/chat';
import { DROP } from '../lib/dragEmail';
import type { AiInfo, EmailRow } from '../lib/api';

/** What the empty chat offers to start with. */
const EXAMPLES: { icon: string; title: string; body: string; prompt: string }[] = [
  {
    icon: 'clock-3',
    title: 'Catch me up',
    body: 'See what came in and what needs a reply',
    prompt: 'Catch me up on everything since yesterday, and tell me what needs a reply.',
  },
  {
    icon: 'folder-plus',
    title: 'Create a smart folder',
    body: 'File every flight, past and future, in one place',
    prompt: 'Make a folder for all my flights',
  },
  {
    icon: 'newspaper',
    title: 'Clear out newsletters',
    body: 'Find the ones you never open and send them to Junk',
    prompt: 'Find newsletters I never open and send them to Junk',
  },
];

const EXAMPLES_KEY = 'glacier.examples.hidden';

/**
 * The agent, in the sidebar down the right: a greeting and some places to
 * start when the chat is empty, the conversation once there is one, and the
 * composer held under both.
 */
export function Chat({
  ai,
  onAiChanged,
  onOpenSettings,
  onOpenEmail,
  onOpenEmailId,
  onClose,
}: {
  ai: AiInfo | null;
  onAiChanged: () => Promise<void>;
  onOpenSettings: (section: 'claude' | 'folders') => void;
  onOpenEmail: (email: EmailRow) => void;
  onOpenEmailId: (id: string) => void;
  onClose: () => void;
}) {
  const chat = useChat();
  const [listOpen, setListOpen] = useState(false);
  const title = useRef<HTMLButtonElement>(null);
  const connected = ai?.source != null;
  const fresh = isFresh(chat);

  return (
    <div className="agent" {...DROP}>
      <AgentDrop />
      <PanelHeader
        actions={
          <>
            {chat.chatId && (
              <button
                className={`round is-md save-chat ${chat.saved ? 'is-saved' : ''}`}
                onClick={() => void (chat.saved ? unsaveChat() : saveChat())}
                aria-label="Save chat"
                aria-pressed={chat.saved}
                data-tip={chat.saved ? 'Saved. Click to stop keeping it' : 'Save chat'}
              >
                <Icon name="bookmark" size={14} strokeWidth={2.2} />
              </button>
            )}
            {chat.chatId && (
              <button className="round is-md" onClick={() => newChat()} aria-label="New chat" data-tip="New chat" data-tip-key="⌘K">
                <Icon name="square-pen" size={14} strokeWidth={2.2} />
              </button>
            )}
            <button className="round is-md" onClick={onClose} aria-label="Hide agent" data-tip="Hide agent" data-tip-key="]">
              <Icon name="x" size={14} strokeWidth={2.2} />
            </button>
          </>
        }
      >
        <button ref={title} className="title-button" aria-expanded={listOpen} aria-label="Switch chat" onClick={() => setListOpen((o) => !o)}>
          <h2>{chat.chatId ? chat.title || 'Untitled chat' : 'New chat'}</h2>
          <Icon name="chevron-down" size={10} strokeWidth={3} />
        </button>
        <ChatHistory open={listOpen} onClose={() => setListOpen(false)} anchor={title} />
      </PanelHeader>

      <div className={`agent-body ${fresh ? 'is-fresh' : ''}`}>
        {fresh ? (
          <div className="agent-hero">
            <div className="agent-greeting">
              <Mark size={336} className="agent-mark" />
              <motion.h3 initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4 }}>
                Introducing Glacier Agent
              </motion.h3>
            </div>
            {ai && (
              <div className="agent-setup">
                <button className="pill" onClick={() => onOpenSettings(connected ? 'folders' : 'claude')}>
                  <Icon name={connected ? 'folder' : 'key-round'} size={14} strokeWidth={2.2} className="is-lit" />
                  {connected ? 'Set up smart folders' : 'Connect Claude'}
                </button>
              </div>
            )}
            <Examples disabled={!connected} />
          </div>
        ) : (
          <div className="agent-thread">
            <Conversation onOpenEmail={onOpenEmail} onOpenEmailId={onOpenEmailId} />
          </div>
        )}
      </div>
      <div className="agent-composer">
        <Composer ai={ai} onAiChanged={onAiChanged} placeholder="What would you like to do or ask about?" />
      </div>
    </div>
  );
}

function Examples({ disabled }: { disabled: boolean }) {
  const [shown, setShown] = useState(() => {
    try {
      return localStorage.getItem(EXAMPLES_KEY) !== '1';
    } catch {
      return true;
    }
  });
  const dismiss = () => {
    setShown(false);
    try {
      localStorage.setItem(EXAMPLES_KEY, '1');
    } catch {
      /* this visit only */
    }
  };
  return (
    <AnimatePresence initial={false}>
      {shown && (
        <motion.section className="examples" exit={{ opacity: 0 }} transition={{ duration: 0.15 }}>
          <header>
            <span>Get started with some examples</span>
            <button className="round" onClick={dismiss} aria-label="Dismiss" data-tip="Dismiss">
              <Icon name="x" size={14} strokeWidth={2.2} />
            </button>
          </header>
          <div className="example-cards">
            {EXAMPLES.map((e) => (
              <button key={e.title} className="example" disabled={disabled} onClick={() => void ask(e.prompt)}>
                <Icon name={e.icon} size={14} strokeWidth={2.2} className="is-lit" />
                <strong>{e.title}</strong>
                <span>{e.body}</span>
              </button>
            ))}
          </div>
        </motion.section>
      )}
    </AnimatePresence>
  );
}
