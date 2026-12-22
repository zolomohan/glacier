import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon';
import { ChatHistory } from './ChatHistory';

/** Whether the sidebar is out of the way, and the way to bring it back. */
export const SidebarControl = createContext<{ hidden: boolean; show: () => void }>({ hidden: false, show: () => {} });

/**
 * The strip along the top of every panel. It moves the window, and when the
 * sidebar is hidden it holds the button that brings it back.
 */
export function PanelHeader({ children, actions, plain }: { children: ReactNode; actions?: ReactNode; plain?: boolean }) {
  const sidebar = useContext(SidebarControl);
  return (
    <header className={`panel-head ${plain ? 'is-plain' : ''} ${sidebar.hidden ? 'has-toggle' : ''}`} data-tauri-drag-region>
      {sidebar.hidden && (
        <button className="round is-md" onClick={sidebar.show} aria-label="Open sidebar" data-tip="Open sidebar" data-tip-key="[">
          <Icon name="panel-left" size={14} strokeWidth={2.2} />
        </button>
      )}
      <div className="panel-title" data-tauri-drag-region>
        {children}
      </div>
      {actions && <div className="panel-actions">{actions}</div>}
    </header>
  );
}

/** The foot of the window: the agent, one press away, and every past chat. */
export function Footer({
  status,
  agentOpen,
  onAgent,
  onChatOpened,
}: {
  /** What the app is busy with, said at the left. */
  status: ReactNode;
  agentOpen: boolean;
  onAgent: () => void;
  onChatOpened: () => void;
}) {
  const [open, setOpen] = useState(false);
  const history = useRef<HTMLButtonElement>(null);
  return (
    <footer className="foot">
      <div className="foot-status">{status}</div>
      <button className={`foot-agent ${agentOpen ? 'is-open' : ''}`} onClick={onAgent} aria-expanded={agentOpen} data-tip={agentOpen ? 'Hide agent' : 'Show agent'} data-tip-key="]">
        <Icon name="mouse-pointer-2" size={14} strokeWidth={2.2} />
        Agent
      </button>
      <button
        ref={history}
        className={`foot-history ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-label="Chat history"
        aria-expanded={open}
        data-tip="Chat history"
      >
        <Icon name="history" size={14} strokeWidth={2.2} />
      </button>
      <ChatHistory open={open} onClose={() => setOpen(false)} anchor={history} side="top-end" onOpened={onChatOpened} />
    </footer>
  );
}
