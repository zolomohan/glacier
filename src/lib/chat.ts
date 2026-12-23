import { useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';
import { toast } from './toasts';
import { api, errorText, isDesktop, type ChatProgress, type ChatSummary, type EmailRow, type PendingChange } from './api';

/**
 * The conversation with Claude, the way Flow's Ask keeps it. It lives here
 * rather than in the screen, so opening an email and coming back finds it
 * where it was, and an answer on its way keeps arriving meanwhile.
 *
 * `messages` is the Claude API's own transcript, thinking and tool calls
 * included. It goes back to Rust whole with every question, and the screen
 * reads what it shows out of it.
 *
 * When Claude wants to change something (archive, reply, file, make a
 * folder) the reply comes back with those changes `pending`. Each is applied
 * or declined here; once all have an answer the conversation carries on.
 *
 * A chat is only kept if the user saves it. From then on it's saved after
 * each reply; any other is gone once another chat takes its place.
 */

/** How an email picked in a mail list is handed to a question: this line,
 *  then one line per email, its id first. Never drawn as the question. */
export const SELECTED = 'Emails the user picked:';
/** The same for folders: one full name per line, as the tools know them. */
export const FOLDERS = 'Folders the user picked:';
const isPicked = (text?: string) => !!text && (text.startsWith(SELECTED) || text.startsWith(FOLDERS));

/** What a question is about: emails, and folders by full name. */
export interface Selection {
  emails: { id: string; from: string; subject: string }[];
  folders: string[];
}

const WRITE_TOOLS = new Set([
  'archive_emails',
  'trash_emails',
  'mark_read',
  'star_emails',
  'move_emails',
  'always_treat_sender',
  'block_sender',
  'send_reply',
  'create_smart_folder',
  'file_emails',
]);
export const isWriteTool = (tool: string) => WRITE_TOOLS.has(tool);

export interface Lookup {
  tool: string;
  input?: unknown;
  done: boolean;
  error?: string;
  /** What a search found, for its cards. */
  emails?: EmailRow[];
  total?: number;
  /** The attachment it opened. */
  file?: string;
}

export interface Change {
  tool: string;
  title: string;
  status: 'applied' | 'declined' | 'failed';
  error?: string;
}

export type Part =
  | { kind: 'text'; text: string }
  | ({ kind: 'lookup' } & Lookup)
  | ({ kind: 'change' } & Change);

export interface Turn {
  question: string;
  selected: Selection;
  answer: Part[];
}

interface State {
  chatId: string | null;
  title: string;
  /** The user has saved this chat. */
  saved: boolean;
  chats: ChatSummary[];
  selection: Selection | null;
  askingSelection: Selection | null;
  messages: unknown[];
  live: Part[] | null;
  run: string | null;
  asking: string | null;
  pending: PendingChange[];
  decisions: Record<string, boolean>;
  error: string | null;
  returned: string | null;
  /** What's typed and not sent, so it's still there when the agent is put
   *  away and brought back. */
  draft: string;
}

type LookupPart = Part & { kind: 'lookup' };

/** What each change was called on its card, so a declined one still reads
 *  as what it was. */
const titles = new Map<string, string>();

// ------------------------------------------------------------- auto mode
//
// With auto mode on, every change Claude proposes is applied as it comes.
// ⇧Tab turns it on and off; it's remembered on this Mac.

const AUTO_KEY = 'glacier.chat.auto';
let auto = (() => {
  try {
    return localStorage.getItem(AUTO_KEY) === '1';
  } catch {
    return false;
  }
})();
const autoSubscribers = new Set<() => void>();

export function setAutoMode(on: boolean) {
  if (on === auto) return;
  auto = on;
  try {
    localStorage.setItem(AUTO_KEY, on ? '1' : '0');
  } catch {
    /* for this visit only */
  }
  autoSubscribers.forEach((f) => f());
  if (auto && !state.run && state.pending.length > 0 && Object.keys(state.decisions).length === 0) {
    decideAll(true);
  }
}
export const toggleAutoMode = () => setAutoMode(!auto);
export function useAutoMode(): boolean {
  return useSyncExternalStore(
    (f) => {
      autoSubscribers.add(f);
      return () => autoSubscribers.delete(f);
    },
    () => auto,
  );
}
export const isAutoKey = (e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean }) =>
  e.key === 'Tab' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;

// ------------------------------------------------------------- the store

/** The account the chat belongs to. Its chats are its own. */
let account = '';

/** A chat with nothing in it. */
const EMPTY = {
  chatId: null,
  title: '',
  saved: false,
  selection: null,
  askingSelection: null,
  messages: [],
  live: null,
  run: null,
  asking: null,
  pending: [],
  decisions: {},
  error: null,
  returned: null,
} satisfies Partial<State>;

let state: State = { ...EMPTY, chats: [], draft: '' };
const subscribers = new Set<() => void>();
function set(next: Partial<State>) {
  state = { ...state, ...next };
  subscribers.forEach((f) => f());
}

function findLast<T>(list: T[], test: (x: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) return i;
  return -1;
}

function searchResult(v: unknown): { emails?: EmailRow[]; total?: number; file?: string } {
  const r = v as { emails?: EmailRow[]; total?: number; filename?: string } | null;
  if (Array.isArray(r?.emails)) return { emails: r!.emails, total: r!.total };
  if (typeof r?.filename === 'string') return { file: r.filename };
  // An opened attachment, read back from the transcript: its first block names it.
  if (Array.isArray(v)) {
    const head = (v as { type?: string; text?: string }[])[0];
    const m = head?.type === 'text' ? head.text?.match(/^Attachment (.+?) \(/) : null;
    if (m) return { file: m[1] };
  }
  return {};
}

function onProgress(p: ChatProgress) {
  if (p.run !== state.run || state.live === null) return;
  const live = [...state.live];
  const last = live[live.length - 1];
  if (p.kind === 'text' && p.text) {
    if (last?.kind === 'text') live[live.length - 1] = { ...last, text: last.text + p.text };
    else live.push({ kind: 'text', text: p.text });
  } else if (p.kind === 'tool' && p.tool) {
    if (isWriteTool(p.tool)) return;
    // Announced twice: once as it starts, and again with its input.
    const open = findLast(live, (x) => x.kind === 'lookup' && !x.done && x.tool === p.tool && x.input === undefined);
    if (p.input !== undefined && open !== -1) live[open] = { ...(live[open] as LookupPart), input: p.input };
    else live.push({ kind: 'lookup', tool: p.tool, input: p.input, done: false });
  } else if (p.kind === 'tool_done' && p.tool) {
    if (isWriteTool(p.tool)) return;
    const i = live.findIndex((x) => x.kind === 'lookup' && !x.done && x.tool === p.tool);
    if (i !== -1) live[i] = { ...(live[i] as LookupPart), done: true, error: p.error, ...searchResult(p.result) };
  } else {
    return;
  }
  set({ live });
}

let listening = false;
function startListening() {
  if (listening || !isDesktop) return;
  listening = true;
  void listen<ChatProgress>('chat-progress', (e) => onProgress(e.payload));
}

async function send(messages: unknown[], fallback: unknown[], asking: string | null, decisions?: Record<string, boolean>) {
  const run = crypto.randomUUID();
  set({ run, live: [], asking, error: null, returned: null, pending: [], decisions: {} });
  let reply;
  try {
    reply = await api.chatAsk(account, run, messages, decisions);
  } catch (err) {
    if (state.run !== run) return;
    const message = errorText(err);
    set({
      messages: fallback,
      live: null,
      run: null,
      asking: null,
      askingSelection: null,
      selection: asking !== null ? state.askingSelection : state.selection,
      error: message === 'Stopped.' ? null : message,
      returned: asking,
    });
    return;
  }
  if (state.run !== run) return;
  for (const p of reply.pending) titles.set(p.id, p.title);
  set({
    messages: reply.messages,
    live: null,
    run: null,
    asking: null,
    askingSelection: null,
    pending: reply.pending,
    decisions: {},
  });
  if (auto && reply.pending.length > 0) {
    await resume(Object.fromEntries(reply.pending.map((p) => [p.id, true])));
    return;
  }
  await persist();
}

async function persist() {
  if (!state.saved || !state.chatId || state.messages.length === 0) return;
  try {
    await api.chatSave(account, state.chatId, state.title, state.messages, state.pending);
    await refreshChats();
  } catch (err) {
    set({ error: `The chat couldn't be saved: ${errorText(err)}` });
  }
}

/** The transcript as it was last sent, its question not answered yet. */
let asked: unknown[] = [];

/** Keeps the open chat, from here on. */
export async function saveChat() {
  if (!state.chatId || state.saved) return;
  set({ saved: true });
  remember(state.chatId);
  if (!state.run) return persist();
  // Mid-answer the question is kept; mid-change it waits for the reply.
  if (state.asking) await api.chatSave(account, state.chatId, state.title, asked, []).then(refreshChats).catch(() => {});
}

/** Stops keeping the open chat. It stays on screen until another replaces it. */
export async function unsaveChat() {
  const id = state.chatId;
  if (!id || !state.saved) return;
  set({ saved: false });
  remember(null);
  try {
    await api.chatDelete(id);
  } catch (err) {
    set({ saved: true, error: errorText(err) });
    remember(id);
  }
  await refreshChats();
}

export async function refreshChats() {
  if (!isDesktop) return;
  const of = account;
  try {
    const chats = await api.chatList();
    if (of === account) set({ chats });
  } catch {
    /* the list stays as it was */
  }
}

// The chat that was open in each account, reopened at launch and on a switch.
const LAST_KEY = 'glacier.chat.last';
const lastKey = () => `${LAST_KEY}:${account}`;
function remember(id: string | null) {
  try {
    if (id) localStorage.setItem(lastKey(), id);
    else localStorage.removeItem(lastKey());
  } catch {
    /* this visit only */
  }
}

/** Chats open in the accounts not on screen, saved or not, to go back to. */
const parked = new Map<string, Partial<State>>();

/** Turns to an account's chats: the one left open there, or at launch the
 *  saved one that was last open. A question still being answered in the
 *  account before is stopped, and waits in the composer for the way back. */
export async function openAccountChats(email: string) {
  if (email === account) return;
  if (state.run) stop();
  if (account && state.chatId) {
    const { chatId, title, saved, messages, pending, asking } = state;
    parked.set(account, { chatId, title, saved, messages, pending, returned: asking });
  }
  account = email;
  const left = parked.get(email);
  parked.delete(email);
  set({ ...EMPTY, chats: [], ...left });
  if (left) return refreshChats();
  let id: string | null = null;
  try {
    // Kept without an account's name while there could only be one.
    const old = localStorage.getItem(LAST_KEY);
    if (old) {
      localStorage.setItem(lastKey(), old);
      localStorage.removeItem(LAST_KEY);
    }
    id = localStorage.getItem(lastKey());
  } catch {
    /* nothing to restore */
  }
  if (id && !state.chatId && state.messages.length === 0) await openChat(id);
  else await refreshChats();
}

/** Lets go of a disconnected account's chats. */
export function forgetAccountChats(email: string) {
  parked.delete(email);
  if (email === account) {
    newChat({ quiet: true });
    account = '';
  }
  try {
    localStorage.removeItem(`${LAST_KEY}:${email}`);
  } catch {
    /* nothing kept */
  }
}

export async function openChat(id: string) {
  if (state.run || id === state.chatId) return;
  const of = account;
  try {
    const chat = await api.chatLoad(id);
    if (of !== account) return;
    if (!chat) {
      remember(null);
      return void refreshChats();
    }
    for (const p of chat.pending) titles.set(p.id, p.title);
    // A question the app quit before answering goes back in the composer.
    let messages = chat.messages as { role: string; content: unknown }[];
    let returned: string | null = null;
    const last = messages[messages.length - 1];
    if (last?.role === 'user' && !(Array.isArray(last.content) && last.content.some((b) => (b as { type?: string }).type === 'tool_result'))) {
      messages = messages.slice(0, -1);
      returned =
        typeof last.content === 'string'
          ? last.content
          : ((last.content as { type?: string; text?: string }[]).find((b) => b.type === 'text' && !isPicked(b.text))?.text ?? null);
    }
    offerBack();
    remember(chat.id);
    set({
      chatId: chat.id,
      title: chat.title,
      saved: true,
      messages,
      pending: chat.pending,
      decisions: {},
      live: null,
      asking: null,
      error: null,
      returned,
      selection: null,
    });
  } catch (err) {
    set({ error: errorText(err) });
  }
}

export async function renameChat(id: string, title: string) {
  const name = title.replace(/\s+/g, ' ').trim();
  if (!name) return;
  if (id === state.chatId) set({ title: name });
  await api.chatRename(id, name);
  await refreshChats();
}

export async function deleteChat(id: string) {
  await api.chatDelete(id);
  if (id === state.chatId) newChat({ quiet: true });
  await refreshChats();
}

/** Puts emails picked in a list in the composer, in a new chat. */
export function bringEmails(emails: Selection['emails']) {
  if (emails.length === 0) return;
  newChat();
  set({ selection: { emails, folders: [] } });
}

/** Puts emails in the composer of the chat that's open, to ask about them there. */
export function pickEmails(emails: Selection['emails']) {
  if (emails.length > 0) set({ selection: { emails, folders: [] } });
}

/** Adds emails and folders to what's already waiting in the composer. */
export function addToSelection(more: Partial<Selection>) {
  const { emails, folders } = state.selection ?? { emails: [], folders: [] };
  set({
    selection: {
      emails: [...emails, ...(more.emails ?? []).filter((m) => !emails.some((e) => e.id === m.id))],
      folders: [...new Set([...folders, ...(more.folders ?? [])])],
    },
  });
}

/** Takes the emails, or one folder, back out of the composer. */
export function dropFromSelection(what: 'emails' | { folder: string }) {
  if (!state.selection) return;
  let { emails, folders } = state.selection;
  if (what === 'emails') emails = [];
  else folders = folders.filter((f) => f !== what.folder);
  set({ selection: emails.length + folders.length > 0 ? { emails, folders } : null });
}

/** A folder's name, its parents first: Receipts › Uber. */
export const folderLabel = (name: string) => name.split('/').join(' › ');

/** One line for a selection of one kind. */
export function selectionLabel({ emails, folders }: Selection): string {
  if (emails.length === 1) return `${emails[0].from}: ${emails[0].subject || '(no subject)'}`;
  if (emails.length > 1) return `${emails.length} emails`;
  return folders.length === 1 ? folderLabel(folders[0]) : `${folders.length} folders`;
}

/** One block for the emails and one for the folders, whichever there are. */
function selectionBlocks({ emails, folders }: Selection) {
  const block = (head: string, lines: string[]) =>
    lines.length > 0 ? [{ type: 'text', text: [head, ...lines.map((l) => `- ${l}`)].join('\n') }] : [];
  return [
    ...block(SELECTED, emails.map((e) => `${e.id} · ${e.from} · ${e.subject}`)),
    ...block(FOLDERS, folders),
  ];
}

export async function ask(question: string) {
  const selection = state.selection;
  const q = question.trim() || (selection ? 'What should I do with this?' : '');
  if (!q || state.run || state.pending.length > 0) return;
  const before = state.messages;
  const content = selection ? [{ type: 'text', text: q }, ...selectionBlocks(selection)] : q;
  if (!state.chatId) {
    set({ chatId: crypto.randomUUID(), title: q.replace(/\s+/g, ' ').slice(0, 80) });
  }
  set({ selection: null, askingSelection: selection });
  asked = [...before, { role: 'user', content }];
  // A saved chat is written before Claude answers, so a question survives
  // the app quitting mid-answer: reopened, it comes back in the composer.
  if (state.saved) void api.chatSave(account, state.chatId!, state.title, asked, []).then(refreshChats).catch(() => {});
  await send(asked, before, q);
}

export function decide(id: string, applied: boolean) {
  if (state.run || !state.pending.some((p) => p.id === id)) return;
  const decisions = { ...state.decisions, [id]: applied };
  set({ decisions });
  if (state.pending.every((p) => p.id in decisions)) void resume(decisions);
}

export function decideAll(applied: boolean) {
  if (state.run || state.pending.length === 0) return;
  void resume(Object.fromEntries(state.pending.map((p) => [p.id, applied])));
}

async function resume(decisions: Record<string, boolean>) {
  const pending = state.pending;
  const messages = state.messages;
  await send(messages, messages, null, decisions);
  // A failed resume leaves the changes waiting, so they can be answered again.
  if (state.error && state.messages === messages && state.pending.length === 0) set({ pending, decisions: {} });
  if (state.messages === messages) await persist();
}

export function stop() {
  if (state.run) void api.chatStop(state.run).catch(() => {});
}

/** A chat that was never saved is about to be replaced: for a moment it can
 *  still be brought back. */
function offerBack() {
  if (state.saved || state.messages.length === 0) return;
  const { chatId, title, messages, pending } = state;
  const of = account;
  toast('That chat wasn’t saved', {
    action: {
      label: 'Bring back',
      run: () => {
        if (state.run || of !== account) return;
        newChat();
        set({ chatId, title, messages, pending });
      },
    },
  });
}

export function newChat({ quiet = false } = {}) {
  if (!quiet) offerBack();
  if (state.run) stop();
  remember(null);
  set(EMPTY);
}

export function setDraft(draft: string) {
  set({ draft });
}

/** Puts words in the composer, for the user to send or change. */
export function prefill(text: string) {
  set({ returned: text });
}

export function takeReturned(): string | null {
  const q = state.returned;
  if (q !== null) set({ returned: null });
  return q;
}

export function useChat() {
  startListening();
  return useSyncExternalStore(
    (f) => {
      subscribers.add(f);
      return () => subscribers.delete(f);
    },
    () => state,
  );
}

// ------------------------------------------------------------ reading it

type Block = { type: string; [k: string]: unknown };
type Message = { role: string; content: string | Block[] };
type Result = { error?: string; declined?: boolean; value?: unknown };

/** The transcript as exchanges: each question, and the text, lookups and
 *  changes Claude made answering it. Thinking stays out of sight, and so do
 *  changes still waiting on an answer. */
export function turns(messages: unknown[]): Turn[] {
  const out: Turn[] = [];
  const results = new Map<string, Result>();
  for (const m of messages as Message[]) {
    if (m.role !== 'user' || typeof m.content === 'string') continue;
    for (const b of m.content) {
      if (b.type !== 'tool_result') continue;
      const id = String(b.tool_use_id);
      const content = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
      if (b.is_error) results.set(id, { error: content });
      else if (content.startsWith('Declined by the user')) results.set(id, { declined: true });
      else {
        try {
          results.set(id, { value: JSON.parse(content) });
        } catch {
          results.set(id, {});
        }
      }
    }
  }

  for (const m of messages as Message[]) {
    if (m.role === 'user') {
      const texts =
        typeof m.content === 'string'
          ? [m.content]
          : m.content.filter((b) => b.type === 'text').map((b) => String(b.text));
      if (texts.length === 0) continue;
      const lines = (head: string) =>
        (texts.find((t) => t.startsWith(head)) ?? '')
          .split('\n')
          .slice(1)
          .map((l) => l.replace(/^\s*-\s*/, ''));
      const selected: Selection = {
        emails: lines(SELECTED)
          .map((l) => l.split(' · '))
          .map(([id, from, ...subject]) => ({ id, from: from ?? '', subject: subject.join(' · ') })),
        folders: lines(FOLDERS),
      };
      const question = texts.filter((t) => !isPicked(t)).join('\n');
      out.push({ question, selected, answer: [] });
      continue;
    }
    const turn = out[out.length - 1];
    if (!turn || typeof m.content === 'string') continue;
    for (const b of m.content) {
      if (b.type === 'text' && b.text) {
        turn.answer.push({ kind: 'text', text: String(b.text) });
      } else if (b.type === 'tool_use') {
        const tool = String(b.name);
        const r = results.get(String(b.id));
        if (isWriteTool(tool)) {
          if (!r) continue;
          turn.answer.push({
            kind: 'change',
            tool,
            title: titles.get(String(b.id)) ?? changeName(tool),
            status: r.declined ? 'declined' : r.error ? 'failed' : 'applied',
            error: r.error,
          });
        } else {
          turn.answer.push({
            kind: 'lookup',
            tool,
            input: b.input,
            done: true,
            error: r?.error,
            ...searchResult(r?.value),
          });
        }
      }
    }
  }
  return out;
}

function changeName(tool: string): string {
  switch (tool) {
    case 'archive_emails': return 'Archive emails';
    case 'trash_emails': return 'Move emails to Trash';
    case 'mark_read': return 'Mark emails read';
    case 'star_emails': return 'Star emails';
    case 'move_emails': return 'Move emails';
    case 'always_treat_sender': return 'Set a rule for a sender';
    case 'block_sender': return 'Block a sender';
    case 'send_reply': return 'Send a reply';
    case 'create_smart_folder': return 'Create a smart folder';
    case 'file_emails': return 'File emails';
    default: return tool;
  }
}
