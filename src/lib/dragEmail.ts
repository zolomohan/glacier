import { useSyncExternalStore, type PointerEvent } from 'react';
import { moveTo, neighbours, type Place } from './arrange';
import type { Selection } from './chat';

/**
 * Emails on their way from the mail list to the agent, or folders from the
 * sidebar. While it's still over the sidebar, what was picked up there is
 * being moved among its neighbours instead.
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
  /** Set for something of the sidebar's, which can change places there. */
  moving?: Moving;
  /** It's over the sidebar, so letting go puts it where `landing` is. */
  inside: boolean;
  landing: Landing | null;
}

/** Something that can be moved within the sidebar, and how it looks on the way. */
export interface Moving extends Place {
  label: string;
  icon?: string;
}
interface Landing {
  /** What it goes in front of, or null for last. */
  before: string | null;
  /** The line drawn there. */
  y: number;
  left: number;
  width: number;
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

/** What's on its way to the agent. */
export const useDrag = () =>
  useSyncExternalStore(subscribe, () => (drag && !drag.inside && drag.carrying.emails.length + drag.carrying.folders.length > 0 ? drag : null));
/** What's changing places in the sidebar. */
export const useArranging = () => useSyncExternalStore(subscribe, () => (drag?.inside ? drag : null));

/** Where in the sidebar something would go if it were let go at this height. */
function landingAt({ list, id }: Moving, y: number, inset: number): Landing | null {
  const all = neighbours(list);
  const at = all.map((el) => el.getBoundingClientRect());
  const here = all.findIndex((el) => el.dataset.navId === id);
  let to = at.findIndex((r) => y < (r.top + r.bottom) / 2);
  if (to < 0) to = all.length;
  // Either side of itself is where it already is.
  if (here < 0 || to === here || to === here + 1) return null;
  const line = to === 0 ? at[0].top : to === all.length ? at[to - 1].bottom : (at[to - 1].bottom + at[to].top) / 2;
  const room = all[0].closest('.side-scroll')?.getBoundingClientRect();
  if (room && (line < room.top || line > room.bottom)) return null;
  return { before: all[to]?.dataset.navId ?? null, y: line, left: at[0].left + inset, width: at[0].width - inset };
}

/** How near the sidebar's top or bottom a drag scrolls it, and how fast. */
const EDGE = 32;
const PACE = 7;

let onDrop: (carried: Selection) => void = () => {};
/** What becomes of whatever is dropped on the agent. */
export const setEmailDrop = (f: typeof onDrop) => void (onDrop = f);

/** Goes on a row's pointer down: from there a drag, or still a click. With
 *  `moving`, the row can also be put somewhere else in the sidebar. */
export function dragToAgent(e: PointerEvent<HTMLElement>, carry: Partial<Selection>, moving?: Moving) {
  const carrying: Selection = { emails: [], folders: [], ...carry };
  // A finger on the list is scrolling it, and a press with Control held is a
  // right click on a Mac.
  if (e.button !== 0 || e.ctrlKey || e.pointerType === 'touch') return;
  const row = e.currentTarget;
  const { pointerId, clientX, clientY } = e;
  const sidebar = moving && row.closest<HTMLElement>('.sidebar');
  const scroll = sidebar?.querySelector('.side-scroll');
  const lifted = moving && row.closest<HTMLElement>('[data-nav-id]');
  /** The line that shows where it lands starts where the row's own words do. */
  const inset = moving ? parseFloat(getComputedStyle(row).paddingLeft) : 0;
  let frame = 0;

  /** Keeps the sidebar moving while the pointer waits by its top or bottom. */
  const creep = () => {
    frame = requestAnimationFrame(creep);
    if (!drag?.inside || !scroll) return;
    const { top, bottom } = scroll.getBoundingClientRect();
    const by = drag.y < top + EDGE ? -PACE : drag.y > bottom - EDGE ? PACE : 0;
    const was = scroll.scrollTop;
    if (by) scroll.scrollTop += by;
    if (scroll.scrollTop !== was) set({ ...drag, landing: landingAt(moving!, drag.y, inset) });
  };

  const follow = (at: globalThis.PointerEvent) => {
    if (!drag) {
      if (Math.hypot(at.clientX - clientX, at.clientY - clientY) < SLOP) return;
      // Captured, so the drag carries on over the open email's own frame.
      if (row.isConnected) row.setPointerCapture(pointerId);
      document.documentElement.classList.add('is-dragging-email');
      if (lifted) lifted.dataset.lifted = '';
      if (scroll) frame = requestAnimationFrame(creep);
    }
    const under = document.elementFromPoint(at.clientX, at.clientY);
    const inside = !!sidebar && at.clientX <= sidebar.getBoundingClientRect().right;
    set({
      carrying,
      x: at.clientX,
      y: at.clientY,
      over: !inside && !!under?.closest('[data-email-drop]'),
      moving,
      inside,
      landing: inside ? landingAt(moving!, at.clientY, inset) : null,
    });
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
    cancelAnimationFrame(frame);
    if (lifted) delete lifted.dataset.lifted;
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
    if (moving && dropped.landing) moveTo(moving, dropped.landing.before);
    else if (dropped.over && carrying.emails.length + carrying.folders.length > 0) onDrop(carrying);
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
