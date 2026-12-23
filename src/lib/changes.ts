import { folderLabel } from './folders';
import type { EmailRow } from './api';

/** What a change is said to act on: plain words, or a name to pick out. */
export type Said = string | { name: string };

export interface ChangeLine {
  /** The whole line, e.g. "Filed", "15 emails", "in", "Receipts › Uber". */
  said: Said[];
  /** What a new rule or folder covers, or a reply's words. */
  body?: string;
}

export type ChangeStatus = 'applied' | 'declined' | 'failed';

interface Input {
  ids?: unknown;
  id?: unknown;
  read?: boolean;
  starred?: boolean;
  category?: string | null;
  email?: string;
  name?: string;
  description?: string;
  junk?: boolean;
  important?: boolean;
  folder?: string;
  new_name?: string;
  folders?: string[];
  into?: string;
  level?: string;
  body?: string;
  account?: string;
}

/** A change in words: done, then the plain verb, then the rest of the line. */
type Words = [done: string, verb: string, ...rest: Said[]];

const count = (input: Input): Said => {
  const n = changeIds(input).length;
  return { name: `${n.toLocaleString()} ${n === 1 ? 'email' : 'emails'}` };
};
const level = (l?: string) => (l === 'important' ? 'Important' : l ? `${l[0].toUpperCase()}${l.slice(1)} priority` : 'a priority');
const folder = (name?: string): Said => ({ name: name ? folderLabel(name) : 'a folder' });
const bucket = (category?: string | null): Said => ({ name: category === 'important' ? 'Important' : 'Junk' });

/** Every tool that changes the mailbox, and how it reads once it's answered.
 *  Worked out from the call itself, which a saved chat keeps. */
const CHANGES: Record<string, (input: Input, email?: EmailRow) => Words> = {
  archive_emails: (i) => ['Archived', 'archive', count(i)],
  trash_emails: (i) => ['Moved', 'move', count(i), 'to', { name: 'Trash' }],
  mark_read: (i) => ['Marked', 'mark', count(i), i.read === false ? 'as unread' : 'as read'],
  star_emails: (i) => (i.starred === false ? ['Unstarred', 'unstar', count(i)] : ['Starred', 'star', count(i)]),
  move_emails: (i) => ['Moved', 'move', count(i), 'to', bucket(i.category)],
  always_treat_sender: (i) =>
    i.category
      ? ['Set', 'set', 'mail from', { name: i.email ?? 'a sender' }, 'to always go to', bucket(i.category)]
      : ['Cleared', 'clear', 'the rule for', { name: i.email ?? 'a sender' }],
  block_sender: (i) => ['Blocked', 'block', { name: i.email ?? 'a sender' }],
  send_reply: (_, email) => ['Sent', 'send', 'your reply', ...(email ? ['to', { name: email.from_name || email.from }] : [])],
  create_smart_folder: (i) => [
    'Set up',
    'set up',
    'the smart folder',
    folder(i.junk && i.name && !i.name.startsWith('Junk/') ? `Junk/${i.name}` : i.name),
  ],
  file_emails: (i) => ['Filed', 'file', count(i), 'in', folder(i.folder)],
  remove_from_folder: (i) => ['Took', 'take', count(i), 'out of', folder(i.folder)],
  set_important_rule: (i) => ['Added', 'add', 'a rule for what', i.important ? 'goes in' : 'stays out of', { name: 'Important' }],
  remove_important_rule: () => ['Deleted', 'delete', 'a rule for', { name: 'Important' }],
  set_priority: (i) => ['Set', 'set', count(i), 'to', { name: level(i.level) }],
  set_priority_rule: (i) => ['Added', 'add', 'a rule giving mail', { name: level(i.level) }],
  remove_priority_rule: () => ['Deleted', 'delete', 'a priority rule'],
  rename_folder: (i) => ['Renamed', 'rename', folder(i.folder), 'to', folder(i.new_name)],
  merge_folders: (i) => [
    'Merged',
    'merge',
    { name: (i.folders ?? []).map(folderLabel).join(', ') || 'folders' },
    'into',
    folder(i.into),
  ],
};

export const isWriteTool = (tool: string) => tool in CHANGES;

/** The emails a change touches, by id. */
export function changeIds(input: unknown): string[] {
  const { ids, id } = (input ?? {}) as Input;
  if (Array.isArray(ids)) return [...new Set(ids.map(String))];
  return typeof id === 'string' ? [id] : [];
}

/** Says what became of a change: "Filed 15 emails in Junk › Marketing". */
export function changeLine(tool: string, raw: unknown, status: ChangeStatus, email?: EmailRow): ChangeLine {
  const input = (raw ?? {}) as Input;
  const [done, verb, ...rest] = CHANGES[tool]?.(input, email) ?? ['Made', 'make', 'a change'];
  const start = status === 'applied' ? done : `${status === 'declined' ? 'Didn’t' : 'Couldn’t'} ${verb}`;
  return {
    said: [start, ...rest, ...(input.account ? [`in ${input.account}`] : [])],
    body: input.body?.trim() || input.description?.trim() || undefined,
  };
}
