import { useSyncExternalStore } from 'react';

/**
 * The order the user has put the sidebar in, list by list: the sections, the
 * mail screens, and the folders side by side under each parent. A list holds
 * ids in order, and anything the user hasn't moved stays by the neighbour it
 * comes after on its own.
 */
type Orders = Record<string, string[]>;
const KEY = 'pgeon.nav.order';

let orders: Orders = (() => {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (!kept || typeof kept !== 'object') return {};
    return Object.fromEntries(Object.entries(kept).filter(([, ids]) => Array.isArray(ids)));
  } catch {
    return {};
  }
})();
const subscribers = new Set<() => void>();
const subscribe = (f: () => void) => {
  subscribers.add(f);
  return () => subscribers.delete(f);
};

/** `ids` as arranged. One that was never placed follows whatever is before it in `ids`. */
function arranged(ids: string[], order: string[] = []): string[] {
  const out = order.filter((id) => ids.includes(id));
  ids.forEach((id, i) => {
    if (!out.includes(id)) out.splice(i === 0 ? 0 : out.indexOf(ids[i - 1]) + 1, 0, id);
  });
  return out;
}

/** Sorts a list of the sidebar's the way the user left it. */
export function useArranged() {
  const now = useSyncExternalStore(subscribe, () => orders);
  return (list: string, ids: string[]) => arranged(ids, now[list]);
}

/** Where something in the sidebar can be moved: among the others in its list. */
export interface Place {
  list: string;
  id: string;
}

/** Marks an element as one of a list, for finding its neighbours on screen. */
export const placed = (at?: Place) => (at ? { 'data-nav-list': at.list, 'data-nav-id': at.id } : {});

/** The elements of a list, top to bottom. */
export const neighbours = (list: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-nav-list]')].filter((el) => el.dataset.navList === list);

/** Puts `id` in front of `before`, or last. */
export function moveTo({ list, id }: Place, before: string | null) {
  const next = neighbours(list)
    .map((el) => el.dataset.navId!)
    .filter((x) => x !== id);
  next.splice(before === null ? next.length : next.indexOf(before), 0, id);
  // Folders of an account that isn't on screen keep their places.
  const was = orders[list] ?? [];
  orders = { ...orders, [list]: arranged([...was, ...next.filter((x) => !was.includes(x))], next) };
  try {
    localStorage.setItem(KEY, JSON.stringify(orders));
  } catch {
    /* this visit only */
  }
  subscribers.forEach((f) => f());
}

/** One step up or down, for the keyboard. */
export function nudge(at: Place, by: -1 | 1) {
  const ids = neighbours(at.list).map((el) => el.dataset.navId!);
  const to = ids.indexOf(at.id) + by;
  if (to < 0 || to >= ids.length) return;
  moveTo(at, by < 0 ? ids[to] : (ids[to + 1] ?? null));
}
