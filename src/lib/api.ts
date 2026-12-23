import { invoke } from '@tauri-apps/api/core';

/** Whether this is the app's own window rather than the dev server opened in
 *  a browser, where every command would fail. */
export const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** Claude's triage: important, or junk ('promotion', its older name).
 *  'everyday' was the old Other bucket and now reads as important. */
export type Category = 'important' | 'everyday' | 'promotion';

export const CATEGORY_LABEL: Record<Category, string> = {
  important: 'Inbox',
  everyday: 'Inbox',
  promotion: 'Junk',
};

/** The mail screens. A folder or Junk section is one of the user's labels. */
/** What can be done to a selection in one go. */
export type BulkChange = 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar';
/** Highest first. Important is the only one with its own tab. */
export type Priority = 'important' | 'high' | 'normal' | 'low';
export const PRIORITIES: Priority[] = ['important', 'high', 'normal', 'low'];
export const PRIORITY_LABEL: Record<Priority, string> = { important: 'Important', high: 'High', normal: 'Normal', low: 'Low' };

export type Sort = 'newest' | 'oldest' | 'priority' | 'sender' | 'unread';
export const SORTS: { id: Sort; label: string }[] = [
  { id: 'newest', label: 'Newest first' },
  { id: 'oldest', label: 'Oldest first' },
  { id: 'priority', label: 'Priority' },
  { id: 'unread', label: 'Unread first' },
  { id: 'sender', label: 'Sender' },
];

export type View = 'important' | 'mail' | 'archive' | 'sent' | 'starred' | 'trash' | { folder: number };

export type Provider = 'gmail' | 'icloud';
export const PROVIDER_NAME: Record<Provider, string> = { gmail: 'Gmail', icloud: 'iCloud' };

export interface AccountInfo {
  /** What an email's id starts with when it's in this account. */
  id: number;
  email: string;
  display_name: string | null;
  picture_url: string | null;
  initial_sync_done: boolean;
  is_active: boolean;
  provider: Provider;
  /** Unread mail that matters, for the switcher. */
  unread: number;
  /** Nothing new arrives until the user signs in again. */
  needs_sign_in: boolean;
}

export interface Counts {
  inbox: number;
  inbox_unread: number;
  spam: number;
  trash: number;
  drafts: number;
  starred: number;
  important_unread: number;
  /** Unread in the inbox, outside Junk and Transactions. */
  mail_unread: number;
  other_unread: number;
  promotions_unread: number;
}

export interface MessageSummary {
  /** `account:id`, so a change to it is made in the account it's in. */
  gmail_message_id: string;
  /** The address of the account it's in, when there are several. */
  account: string | null;
  gmail_thread_id: string;
  sender_name: string | null;
  sender_email: string;
  sender_domain: string;
  subject: string | null;
  snippet: string | null;
  received_at: number;
  is_unread: boolean;
  is_starred: boolean;
  ai_category: Category | null;
  ai_kind: string | null;
  ai_reason: string | null;
  /** The subject in simpler words; empty or null while there's none. */
  ai_subject: string | null;
  /** Set by the person, or by a priority rule; null is normal. */
  priority: Priority | null;
}

export interface Attachment {
  part: string;
  filename: string;
  mime_type: string;
  size: number;
}

export interface MessageBody {
  html: string | null;
  text: string | null;
  attachments?: Attachment[];
}

export interface Folder {
  id: number;
  /** The same folder in every account shown, `id` first. */
  ids: number[];
  name: string;
  gmail_label_id: string;
  message_count: number;
  unread_count: number;
  sender_count: number;
}

/** A folder Claude keeps filled, and what belongs in it. */
export interface SmartRule {
  id: number;
  /** The address of the account it files mail in. */
  account: string;
  folderId: number;
  name: string;
  gmailLabelId: string;
  description: string;
  isJunk: boolean;
}

export const JUNK_PREFIX = 'Junk/';
/** One-time codes and verification emails; each goes to Junk after 3 days. */
export const CODES_FOLDER = 'Codes';
export const TRANSACTIONS = 'Transactions';
/** Where Claude puts junk no rule of the user's covers. */
const JUNK_SECTIONS = ['Promotions', 'Newsletters', 'Notifications', 'Social'];
/** Folders pgeon makes and fills by name, so they can't be renamed or removed. */
export const isBuiltIn = (name: string) =>
  name === CODES_FOLDER || name === 'Junk' || name === TRANSACTIONS || name.startsWith(`${TRANSACTIONS}/`) ||
  JUNK_SECTIONS.some((s) => name === JUNK_PREFIX + s);

export interface AiInfo {
  source: 'ant' | 'keychain' | 'env' | null;
  antPath: string | null;
  antSignedIn: boolean;
  antProblem: string | null;
  hasKey: boolean;
  hasEnvKey: boolean;
  model: string;
  models: string[];
  triagedRecently: number;
}

/** What pgeon used Claude for. */
export type UsageFeature = 'chat' | 'sorting' | 'folders' | 'subjects';

/** One day's use of one model for one feature. */
export interface UsageRow {
  /** The local day, as 2026-12-23. */
  day: string;
  feature: UsageFeature;
  model: string;
  requests: number;
  /** All of the prompt; `cached` is the part of it read back from the cache. */
  input: number;
  cached: number;
  output: number;
  /** Dollars at list prices, leaving out `unpriced` requests. */
  cost: number;
  unpriced: number;
}

export interface UsageReport {
  rows: UsageRow[];
  /** When the first request was counted, or null if none has been. */
  since: number | null;
}

export interface SyncReport {
  messages_seen: number;
  triaged: number;
  promotions: number;
  filed: number;
  triage_error: string | null;
}

export type SyncStage =
  | { stage: 'listing'; found: number }
  | { stage: 'fetching'; done: number; total: number }
  | { stage: 'classifying'; done: number; total: number }
  | { stage: 'applying'; count: number }
  | { stage: 'done' };
export type SyncProgress = SyncStage & { account: string };

export interface Correction {
  sender: string;
  times: number;
}

// ------------------------------------------------------------------ chat

/** One email as Claude and the chat's cards see it. */
export interface EmailRow {
  /** Its id, or `account:id` when it's in another account than the chat's. */
  id: string;
  /** The address of the account it's in, when there are several. */
  account?: string;
  from_name: string | null;
  from: string;
  subject: string;
  snippet: string;
  received_at: number;
  unread: boolean;
  starred: boolean;
  category: Category | null;
  reason: string | null;
  priority?: Priority | null;
}

/** A change Claude wants to make, waiting on Apply or Decline. */
export interface PendingChange {
  id: string;
  tool: string;
  title: string;
  /** A reply's text, or a smart folder's description. */
  body: string | null;
  emails: EmailRow[];
}

export interface ChatReply {
  messages: unknown[];
  pending: PendingChange[];
}

export interface ChatProgress {
  run: string;
  kind: 'step' | 'text' | 'tool' | 'tool_done';
  text?: string;
  tool?: string;
  input?: unknown;
  result?: unknown;
  error?: string;
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export interface SavedChat {
  id: string;
  /** The account it belongs to. */
  account: string;
  title: string;
  messages: unknown[];
  pending: PendingChange[];
}

export const api = {
  connectAccount: () => invoke<AccountInfo>('connect_account'),
  /** Stops waiting for a Google sign-in the user has given up on. */
  cancelConnect: () => invoke<void>('cancel_connect'),
  connectIcloud: (email: string, password: string) => invoke<AccountInfo>('connect_icloud', { email, password }),
  /** Keeps a picture, as a small data URL, for an account that has none. */
  setAccountPicture: (email: string, picture: string) => invoke<void>('set_account_picture', { email, picture }),
  listAccounts: () => invoke<AccountInfo[]>('list_accounts'),
  switchAccount: (email: string) => invoke<AccountInfo>('switch_account', { email }),
  disconnectAccount: (email?: string) => invoke<void>('disconnect_account', { email: email ?? null }),
  currentAccount: () => invoke<AccountInfo | null>('current_account'),
  syncNow: (email: string) => invoke<SyncReport>('sync_now', { email }),

  listMessages: (view: View, opts: { query?: string; limit?: number; offset?: number; sort?: Sort; all?: boolean } = {}) =>
    invoke<MessageSummary[]>('list_messages', {
      view,
      sort: opts.sort ?? null,
      query: opts.query ?? null,
      unreadOnly: false,
      limit: opts.limit ?? 200,
      offset: opts.offset ?? 0,
      all: opts.all ?? false,
    }),
  // `all` is every account together, and otherwise only the one on screen.
  counts: (all: boolean) => invoke<Counts>('counts', { all }),
  getMessageBody: (messageId: string) => invoke<MessageBody>('get_message_body', { messageId }),
  /** Saves an attachment to Downloads and opens it; resolves to where. */
  openAttachment: (messageId: string, part: string) => invoke<string>('open_attachment', { messageId, part }),
  listFolders: (all: boolean) => invoke<Folder[]>('list_folders', { all }),
  deleteFolder: (folderId: number) => invoke<void>('delete_folder', { folderId }),

  /** Each works in the account the folder is in. */
  renameFolder: (folderId: number, name: string) => invoke<void>('folder_rename', { folderId, name }),
  addSubfolder: (folderId: number, name: string) => invoke<void>('folder_add', { folderId, name }),
  describeFolder: (folderId: number, description: string) => invoke<void>('folder_describe', { folderId, description }),
  markFolderRead: (folderId: number) => invoke<number>('folder_mark_read', { folderId }),
  /** Off the sidebar, subfolders too; the mailbox keeps them. */
  removeFolder: (folderId: number) => invoke<void>('folder_remove', { folderId }),

  archiveMessage: (messageId: string) => invoke<void>('archive_message', { messageId }),
  trashMessage: (messageId: string) => invoke<void>('trash_message', { messageId }),
  setRead: (messageId: string, read: boolean) => invoke<void>('set_read', { messageId, read }),
  setStarred: (messageId: string, starred: boolean) => invoke<void>('set_starred', { messageId, starred }),
  /** The same change to many messages at once. */
  changeMessages: (messageIds: string[], change: BulkChange) => invoke<void>('change_messages', { messageIds, change }),
  reply: (messageId: string, body: string) => invoke<void>('reply', { messageId, body }),

  aiStatus: () => invoke<AiInfo>('ai_status'),
  aiSaveKey: (key: string) => invoke<void>('ai_save_key', { key }),
  aiForgetKey: () => invoke<void>('ai_forget_key'),
  aiTest: () => invoke<string>('ai_test'),
  setAiModel: (model: string) => invoke<void>('set_ai_model', { model }),
  triageRecent: (days: number) => invoke<{ triaged: number; promotions: number }>('triage_recent', { days }),
  /** The last `days` days, today included. */
  aiUsage: (days: number) => invoke<UsageReport>('ai_usage', { days }),
  logoKey: () => invoke<string | null>('logo_key'),
  /** Null forgets it. */
  setLogoKey: (key: string | null) => invoke<void>('set_logo_key', { key }),
  /** This one email; "normal" clears it. */
  setPriority: (messageId: string, level: Priority) => invoke<void>('set_priority', { messageId, level }),
  setCategory: (messageId: string, category: Category) =>
    invoke<Correction>('set_category', { messageId, category }),

  chatAsk: (account: string, run: string, messages: unknown[], together: boolean, decisions?: Record<string, boolean>) =>
    invoke<ChatReply>('chat_ask', { account, run, messages, together, decisions: decisions ?? {} }),
  /** An email by its full id, as the chat lists it; null if it isn't in the local copy. */
  chatEmail: (id: string) => invoke<EmailRow | null>('chat_email', { id }),
  chatStop: (run: string) => invoke<void>('chat_stop', { run }),
  chatList: (all: boolean) => invoke<ChatSummary[]>('chat_list', { all }),
  chatLoad: (id: string) => invoke<SavedChat | null>('chat_load', { id }),
  chatSave: (account: string, id: string, title: string, messages: unknown[], pending: PendingChange[]) =>
    invoke<void>('chat_save', { account, id, title, messages, pending }),
  chatDelete: (id: string) => invoke<void>('chat_delete', { id }),
  chatRename: (id: string, title: string) => invoke<void>('chat_rename', { id, title }),
  listSmartRules: (all: boolean) => invoke<SmartRule[]>('list_smart_rules', { all }),
  deleteSmartRule: (folderId: number) => invoke<void>('delete_smart_rule', { folderId }),
};

/** Compact time, the way a mail list shows it: a time today, a day this
 *  week, a date otherwise. */
export function when(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  const days = (now.getTime() - ms) / 86_400_000;
  if (days < 6) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  });
}

/** A model id as people say it: `claude-opus-5-5` is Opus 5.5. */
export function modelName(id: string): string {
  const [family, ...version] = id.replace(/^claude-/, '').split('-');
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version.join('.')}`.trim();
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
