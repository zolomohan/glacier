import {
  useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from './Icon';

type Side = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end';

/** Space between a control and what it opens, and the least kept to the
 *  window's edge. */
const GAP = 4;
const EDGE = 8;

/**
 * The panel every menu here opens in: hung off a control, kept on screen,
 * closed by Escape or a press anywhere else.
 */
export function Popover({
  open,
  onClose,
  anchor,
  side = 'bottom-start',
  width,
  label,
  children,
}: {
  open: boolean;
  onClose: () => void;
  anchor: RefObject<HTMLElement | null>;
  side?: Side;
  width?: number;
  label: string;
  children: ReactNode;
}) {
  return createPortal(
    <AnimatePresence>
      {open && (
        <Panel onClose={onClose} anchor={anchor} side={side} width={width} label={label}>
          {children}
        </Panel>
      )}
    </AnimatePresence>,
    document.body,
  );
}

function Panel({
  onClose,
  anchor,
  side,
  width,
  label,
  children,
}: {
  onClose: () => void;
  anchor: RefObject<HTMLElement | null>;
  side: Side;
  width?: number;
  label: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Placed after it's measured, and again whenever it or the window changes
  // size: a search that narrows a list opened upwards must stay on its control.
  useLayoutEffect(() => {
    const place = () => {
      const from = anchor.current?.getBoundingClientRect();
      const el = panel.current;
      if (!from || !el) return;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const below = from.bottom + GAP;
      const above = from.top - GAP - h;
      const wantsBelow = side.startsWith('bottom');
      const fits = wantsBelow ? below + h <= window.innerHeight - EDGE : above >= EDGE;
      const top = fits === wantsBelow ? below : above;
      const left = side.endsWith('start') ? from.left : from.right - w;
      setAt({
        left: Math.max(EDGE, Math.min(left, window.innerWidth - w - EDGE)),
        top: Math.max(EDGE, Math.min(top, window.innerHeight - h - EDGE)),
      });
    };
    place();
    const watch = new ResizeObserver(place);
    if (panel.current) watch.observe(panel.current);
    window.addEventListener('resize', place);
    return () => {
      watch.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchor, side]);

  useEffect(() => {
    const onDown = (e: globalThis.MouseEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !anchor.current?.contains(t)) close.current();
    };
    // Captured, so Escape closes this and not the dialog it was opened from.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.stopPropagation();
      close.current();
      anchor.current?.focus({ preventScroll: true });
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [anchor]);

  return (
    <motion.div
      ref={panel}
      className="popover"
      role="dialog"
      aria-label={label}
      style={{ left: at?.left ?? 0, top: at?.top ?? 0, width }}
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.98 }}
      transition={{ duration: 0.1 }}
    >
      {children}
    </motion.div>
  );
}

/** Opened by a right click, where the pointer was. */
export function MenuAt({
  x, y, width, label, onClose, children,
}: { x: number; y: number; width: number; label: string; onClose: () => void; children: ReactNode }) {
  const point = useRef<HTMLSpanElement>(null);
  return (
    <>
      {createPortal(<span ref={point} style={{ position: 'fixed', left: x, top: y }} />, document.body)}
      <Popover open onClose={onClose} anchor={point} width={width} label={label}>
        {children}
      </Popover>
    </>
  );
}

/** Where a right click asks for its menu. From the keyboard there's no
 *  pointer to open at, so it's under the row. */
export function pointOf(e: MouseEvent<HTMLElement>): { x: number; y: number } {
  const row = e.currentTarget.getBoundingClientRect();
  return e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: row.left + 48, y: row.bottom };
}

export interface MenuEntry {
  id: string;
  label: string;
  icon?: string;
  /** Drawn in place of an icon: an account's picture. */
  art?: ReactNode;
  /** Said quietly at the right: a time, a sender. */
  detail?: string;
  keys?: string[];
  checked?: boolean;
  danger?: boolean;
  /** Starts a new run, with a rule above it. */
  separated?: boolean;
  run: () => void;
}

/**
 * The rows inside a popover. Arrows and Enter work from wherever the focus
 * is, the search field included.
 */
export function MenuList({
  entries,
  onDone,
  onChoose,
  search,
  onSearch,
  empty = 'No results',
}: {
  entries: MenuEntry[];
  /** After a row is chosen. */
  onDone: () => void;
  /** Takes choosing a row over, for a menu that goes on to a next step. */
  onChoose?: (entry: MenuEntry) => void;
  /** The field's placeholder; leave out for a menu too short to search. */
  search?: string;
  /** Takes the search over; otherwise rows are matched by label. */
  onSearch?: (query: string) => void;
  empty?: string;
}) {
  const [query, setQuery] = useState('');
  const shown =
    onSearch || !query.trim() ? entries : entries.filter((e) => e.label.toLowerCase().includes(query.trim().toLowerCase()));
  const [active, setActive] = useState(() => Math.max(0, entries.findIndex((e) => e.checked)));
  const at = Math.min(active, shown.length - 1);
  const list = useRef<HTMLUListElement>(null);

  // A menu with nothing to type in takes the focus itself.
  useEffect(() => {
    if (!search) list.current?.focus({ preventScroll: true });
  }, [search]);

  const choose = (e: MenuEntry) => {
    if (onChoose) return onChoose(e);
    onDone();
    e.run();
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length === 0) return;
      const next = (at + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
      setActive(next);
      list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (shown[at]) choose(shown[at]);
    }
  };

  return (
    <div onKeyDown={onKey}>
      {search && (
        <input
          className="menu-search"
          autoFocus
          value={query}
          placeholder={search}
          aria-label={search}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            onSearch?.(e.target.value);
          }}
        />
      )}
      <ul className="menu" role="menu" tabIndex={-1} ref={list}>
        {shown.map((e, i) => (
          <li
            key={e.id}
            role="menuitem"
            className={`menu-item ${i === at ? 'is-active' : ''} ${e.separated && i > 0 ? 'is-separated' : ''} ${e.danger ? 'is-danger' : ''}`}
            onMouseMove={() => setActive(i)}
            onClick={() => choose(e)}
          >
            {e.art ?? (e.icon && <Icon name={e.icon} size={16} />)}
            <span className="menu-label">{e.label}</span>
            {e.detail && <span className="menu-detail">{e.detail}</span>}
            {e.keys && (
              <span className="menu-keys">
                {e.keys.map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
              </span>
            )}
            {e.checked && <Icon name="check" size={16} className="menu-check" />}
          </li>
        ))}
        {shown.length === 0 && <li className="menu-empty">{empty}</li>}
      </ul>
    </div>
  );
}
