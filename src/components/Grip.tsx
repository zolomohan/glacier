import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

const STEP = 24;

/**
 * The right edge of whatever it's put in: drag it, or use the arrow keys, to
 * set how wide that is. Double-clicking puts it back.
 *
 * The width goes in a CSS variable and not through React, so a drag doesn't
 * draw the whole window again for each pixel. The stylesheet has the default
 * and the last word on what fits.
 */
export function Grip({ label, name, min, max }: { label: string; name: string; min: number; max: number }) {
  const key = `pgeon.width.${name}`;
  const variable = `--${name}-set`;
  const from = useRef<{ x: number; width: number } | null>(null);
  const grip = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const root = document.documentElement.style;
  const shown = () => grip.current!.parentElement!.getBoundingClientRect().width;
  const set = (w: number) => root.setProperty(variable, `${Math.round(Math.max(min, Math.min(w, max)))}px`);
  /** Keeps what's on screen, which a small window can hold under what was asked. */
  const keep = () => {
    set(shown());
    try {
      localStorage.setItem(key, String(Math.round(shown())));
    } catch {
      /* this visit only */
    }
  };
  const reset = () => {
    root.removeProperty(variable);
    try {
      localStorage.removeItem(key);
    } catch {
      /* nothing kept */
    }
  };

  useLayoutEffect(() => {
    try {
      const kept = Number(localStorage.getItem(key));
      if (kept) set(kept);
    } catch {
      /* the default */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Captured, so the drag carries on over the open email's own frame.
    e.currentTarget.setPointerCapture(e.pointerId);
    from.current = { x: e.clientX, width: shown() };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (from.current && e.clientX !== from.current.x) set(from.current.width + e.clientX - from.current.x);
  };
  const end = (e: PointerEvent) => {
    if (!from.current) return;
    // A plain click isn't a choice of width.
    if (e.clientX !== from.current.x) keep();
    from.current = null;
    setDragging(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const by = e.key === 'ArrowRight' ? STEP : e.key === 'ArrowLeft' ? -STEP : 0;
    if (!by) return;
    e.preventDefault();
    set(shown() + by);
    keep();
  };

  return (
    <div
      ref={grip}
      className={`grip ${dragging ? 'is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={reset}
      onKeyDown={onKeyDown}
    />
  );
}
