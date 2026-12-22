import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

const KEY = 'glacier.agent.width';
const START = 420;
const MIN = 320;
/** What dragging always leaves for mail. `.agent-side` in agent.css holds to the same. */
const MAIL_MIN = 400;
const STEP = 24;

/** How wide the agent's sidebar is, kept between visits. */
export function useAgentWidth() {
  const [width, setWidth] = useState(() => {
    try {
      return Math.max(MIN, Number(localStorage.getItem(KEY)) || START);
    } catch {
      return START;
    }
  });
  const keep = useCallback((w: number) => {
    setWidth(w);
    try {
      localStorage.setItem(KEY, String(w));
    } catch {
      /* this visit only */
    }
  }, []);
  return [width, keep] as const;
}

/** The edge between mail and the agent: drag it, or use the arrow keys.
 *  Double-clicking puts it back where it started. */
export function AgentGrip({ width, onWidth }: { width: number; onWidth: (width: number) => void }) {
  const grip = useRef<HTMLDivElement>(null);
  const from = useRef<{ x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const room = () => (grip.current?.parentElement?.clientWidth ?? Infinity) - MAIL_MIN;
  const resize = (w: number) => onWidth(Math.round(Math.max(MIN, Math.min(w, room()))));
  /** What's on screen: a narrow window can hold the sidebar under its set width. */
  const shown = () => grip.current?.nextElementSibling?.getBoundingClientRect().width ?? width;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Captured, so the drag carries on over the email's own frame.
    e.currentTarget.setPointerCapture(e.pointerId);
    from.current = { x: e.clientX, width: shown() };
    setDragging(true);
  };
  const end = () => {
    from.current = null;
    setDragging(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const by = e.key === 'ArrowLeft' ? STEP : e.key === 'ArrowRight' ? -STEP : 0;
    if (!by) return;
    e.preventDefault();
    resize(shown() + by);
  };

  return (
    <div
      ref={grip}
      className={`agent-grip ${dragging ? 'is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize agent"
      aria-valuenow={width}
      aria-valuemin={MIN}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={(e) => from.current && resize(from.current.width + from.current.x - e.clientX)}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={() => resize(START)}
      onKeyDown={onKeyDown}
    />
  );
}
