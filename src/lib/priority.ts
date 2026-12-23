import { PRIORITIES, PRIORITY_LABEL, type Priority } from './api';
import type { MenuEntry } from '../components/Popover';

/** Its flag in a row and a menu; normal has none. */
export const PRIORITY_ICON: Record<Priority, string> = { important: 'flag', high: 'arrow-up', normal: 'minus', low: 'arrow-down' };

/** The levels, as menu rows, with the one these emails share ticked. */
export const priorityEntries = (current: Priority | null | undefined, pick: (level: Priority) => void): MenuEntry[] =>
  PRIORITIES.map((level) => ({
    id: `priority-${level}`,
    label: PRIORITY_LABEL[level],
    icon: PRIORITY_ICON[level],
    checked: (current ?? 'normal') === level,
    run: () => pick(level),
  }));
