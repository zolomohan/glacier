import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from './Icon';
import { Mark } from './Mark';
import { useChat } from '../lib/chat';

const MODE_KEY = 'glacier.agent.floating';
const SIZE_KEY = 'glacier.agent.popup';
const START = { width: 400, height: 640 };
const MIN = { width: 320, height: 360 };
/** Kept clear around it. `.agent-popup` in agent.css holds to the same. */
const EDGE = 16;
const STEP = 24;

type Size = typeof START;

const keep = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* this visit only */
  }
};

/** Whether the agent floats over the corner rather than standing beside the mail. */
export function useAgentFloating() {
  const [floating, setFloating] = useState(() => {
    try {
      return localStorage.getItem(MODE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const change = useCallback((on: boolean) => {
    setFloating(on);
    keep(MODE_KEY, on ? '1' : '0');
  }, []);
  return [floating, change] as const;
}

const savedSize = (): Size => {
  try {
    const { width, height } = JSON.parse(localStorage.getItem(SIZE_KEY) ?? '{}');
    return { width: Math.max(MIN.width, Number(width) || START.width), height: Math.max(MIN.height, Number(height) || START.height) };
  } catch {
    return START;
  }
};

/**
 * The agent as a support chat: a panel over the bottom right corner, which
 * shrinks to a round button there and comes back from it.
 */
export function AgentPopup({ open, onOpen, children }: { open: boolean; onOpen: () => void; children: ReactNode }) {
  const [size, setSize] = useState(savedSize);
  const panel = useRef<HTMLElement>(null);

  const resize = (to: Size) => {
    const next = {
      width: Math.round(Math.max(MIN.width, Math.min(to.width, window.innerWidth - EDGE * 2))),
      height: Math.round(Math.max(MIN.height, Math.min(to.height, window.innerHeight - EDGE * 2))),
    };
    setSize(next);
    keep(SIZE_KEY, JSON.stringify(next));
  };

  return (
    <AnimatePresence initial={false}>
      {open ? (
        <motion.aside
          key="popup"
          ref={panel}
          className="agent-popup"
          aria-label="Agent"
          style={size}
          initial={{ opacity: 0, scale: 0.92, y: 12 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.92, y: 12 }}
          transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
        >
          {children}
          <Corner
            size={() => ({ width: panel.current?.offsetWidth ?? size.width, height: panel.current?.offsetHeight ?? size.height })}
            onSize={resize}
          />
        </motion.aside>
      ) : (
        <Bubble key="bubble" onOpen={onOpen} />
      )}
    </AnimatePresence>
  );
}

/** Where the popup shrinks to. It shows when Claude is working or waiting. */
function Bubble({ onOpen }: { onOpen: () => void }) {
  const chat = useChat();
  const waiting = chat.pending.length > 0 && chat.run === null;
  const label = waiting ? 'Show agent, a change is waiting for you' : chat.run ? 'Show agent, Claude is working' : 'Show agent';
  return (
    <motion.button
      className={`agent-bubble ${chat.run ? 'is-working' : ''}`}
      onClick={onOpen}
      aria-label={label}
      data-tip={waiting ? 'A change is waiting for you' : 'Show agent'}
      data-tip-key="]"
      initial={{ opacity: 0, scale: 0.6 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.6 }}
      transition={{ duration: 0.16 }}
    >
      <Mark size={26} />
      {waiting && <i />}
    </motion.button>
  );
}

/** The top left corner, which is the one that's free to move: drag it, or
 *  use the arrow keys. Double-clicking puts the size back. */
function Corner({ size, onSize }: { size: () => Size; onSize: (size: Size) => void }) {
  const from = useRef<{ x: number; y: number; size: Size } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    from.current = { x: e.clientX, y: e.clientY, size: size() };
  };
  const onPointerMove = (e: PointerEvent) => {
    const start = from.current;
    if (start) onSize({ width: start.size.width + start.x - e.clientX, height: start.size.height + start.y - e.clientY });
  };
  const end = () => void (from.current = null);
  const onKeyDown = (e: KeyboardEvent) => {
    const wide = e.key === 'ArrowLeft' ? STEP : e.key === 'ArrowRight' ? -STEP : 0;
    const tall = e.key === 'ArrowUp' ? STEP : e.key === 'ArrowDown' ? -STEP : 0;
    if (!wide && !tall) return;
    e.preventDefault();
    const now = size();
    onSize({ width: now.width + wide, height: now.height + tall });
  };
  return (
    <div
      className="agent-corner"
      role="separator"
      aria-label="Resize agent"
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={() => onSize(START)}
      onKeyDown={onKeyDown}
    />
  );
}

/** Switches the agent between the two, from its own header. */
export function FloatButton({ floating, onFloat }: { floating: boolean; onFloat: (on: boolean) => void }) {
  const label = floating ? 'Dock to the side' : 'Pop out to the corner';
  return (
    <button className="round is-md" onClick={() => onFloat(!floating)} aria-label={label} data-tip={label}>
      <Icon name={floating ? 'panel-right' : 'picture-in-picture'} size={14} strokeWidth={2.2} />
    </button>
  );
}
