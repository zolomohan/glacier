import { useSyncExternalStore, type PointerEvent } from 'react';
import type { Selection } from './chat';

/**
 * Emails on their way from the mail list to the agent, or folders from the
 * sidebar.
 *
 * Followed by pointer rather than the browser's own drag and drop: the
 * desktop window takes those events for files dropped from outside, and they
 * may never reach the page.
 */
export interface Drag {
  carrying: Selection;
  x: number;
  y: number;
  /** It's over the agent, so letting go hands it over. */
  over: boolean;
}

/** How far a press travels before it's a drag and not a click. */
const SLOP = 6;
/** Marks what they can be dropped on. */
export const DROP = { 'data-email-drop': '' };

let drag: Drag | null = null;
const subscribers = new Set<() => void>();
const set = (next: Drag | null) => {
  drag = next;
  subscribers.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subscribers.add(f);
  return () => subscribers.delete(f);
};

export const useDrag = () => useSyncExternalStore(subscribe, () => drag);

let onDrop: (carried: Selection) => void = () => {};
/** What becomes of whatever is dropped on the agent. */
export const setEmailDrop = (f: typeof onDrop) => void (onDrop = f);

/** Goes on a row's pointer down: from there a drag, or still a click. */
export function dragToAgent(e: PointerEvent<HTMLElement>, carry: Partial<Selection>) {
  const carrying: Selection = { emails: [], folders: [], ...carry };
  // A finger on the list is scrolling it, and a press with Control held is a
  // right click on a Mac.
  if (e.button !== 0 || e.ctrlKey || e.pointerType === 'touch') return;
  const row = e.currentTarget;
  const { pointerId, clientX, clientY } = e;

  const follow = (at: globalThis.PointerEvent) => {
    if (!drag) {
      if (Math.hypot(at.clientX - clientX, at.clientY - clientY) < SLOP) return;
      // Captured, so the drag carries on over the open email's own frame.
      if (row.isConnected) row.setPointerCapture(pointerId);
      document.documentElement.classList.add('is-dragging-email');
    }
    const under = document.elementFromPoint(at.clientX, at.clientY);
    set({ carrying, x: at.clientX, y: at.clientY, over: !!under?.closest('[data-email-drop]') });
  };
  const move = (at: globalThis.PointerEvent) => {
    if (at.pointerId !== pointerId) return;
    // Let go somewhere this window never heard about.
    if (at.buttons === 0) return end();
    follow(at);
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', end);
    window.removeEventListener('keydown', key, true);
    document.documentElement.classList.remove('is-dragging-email');
    if (row.hasPointerCapture(pointerId)) row.releasePointerCapture(pointerId);
    if (drag) set(null);
  };
  const up = (at: globalThis.PointerEvent) => {
    if (at.pointerId !== pointerId) return;
    // Where it was let go is what counts: a quick flick can outrun the moves.
    follow(at);
    const dropped = drag;
    end();
    if (!dropped) return;
    // The press that ends a drag would open the row too.
    const swallow = (c: MouseEvent) => {
      c.stopPropagation();
      c.preventDefault();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener('click', swallow, true), 60);
    if (dropped.over) onDrop(carrying);
  };
  const key = (k: KeyboardEvent) => {
    if (k.key !== 'Escape' || !drag) return;
    k.stopPropagation();
    k.preventDefault();
    end();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', end);
  window.addEventListener('keydown', key, true);
}
