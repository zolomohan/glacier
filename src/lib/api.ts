import { invoke } from "@tauri-apps/api/core";

/**
 * Whether we're running inside the Tauri webview.
 *
 * `yarn tauri dev` starts a Vite server *and* a native window. Opening the
 * printed localhost URL in a normal browser gives you the UI with no bridge
 * behind it, and every command fails with an unhelpful "cannot read properties
 * of undefined". Detecting it up front is worth the six lines.
 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export type SenderStatus = "trusted" | "unknown" | "blocked";
export type Placement = "inbox" | "gatekeeper" | "blocked";
export type GatekeeperMode = "strict" | "balanced" | "off";

export type View =
  | "inbox"
  | "important"
  | "other"
  | "promotions"
  | "gatekeeper"
  | "sent"
  | "drafts"
  | "archive"
  | "spam"
  | "trash"
  | "starred"
  /** One of the user's own folders. Matches Rust's `View::Folder(id)`. */
  | { folder: number };

export function folderView(id: number): View {
  return { folder: id };
}

export function isFolderView(v: View): v is { folder: number } {
  return typeof v === "object" && "folder" in v;
}

/**
 * Mirrors the Rust `Reason` enum. Unit variants serialise to a bare string,
 * variants with data to a single-key object.
 */
export type Reason =
  | "sender_rule"
  | "user_sent_to"
  | "seen_before"
  | "thread_accepted"
  | "first_contact"
  | "gatekeeper_off"
  | "own_address"
  | { domain_rule: { domain: string } }
  | { list_rule: { list_id: string } };

export interface AccountInfo {
  email: string;
  /** From the Google profile; null for accounts connected without that scope. */
  display_name: string | null;
  picture_url: string | null;
  initial_sync_done: boolean;
  is_active: boolean;
}

export interface Counts {
  inbox: number;
  inbox_unread: number;
  gatekeeper: number;
  spam: number;
  trash: number;
  drafts: number;
  starred: number;
  important_unread: number;
  other_unread: number;
  promotions_unread: number;
}

export interface MessageSummary {
  gmail_message_id: string;
  gmail_thread_id: string;
  sender_name: string | null;
  sender_email: string;
  sender_domain: string;
  sender_status: SenderStatus;
  subject: string | null;
  snippet: string | null;
  received_at: number;
  is_unread: boolean;
  is_starred: boolean;
  placement: Placement;
  reason: Reason | null;
  /** Where Claude put it, once it has looked. */
  ai_category: Category | null;
  ai_kind: string | null;
  /** Claude's one line about the message. */
  ai_reason: string | null;
}

/** Claude's triage buckets. */
export type Category = "important" | "everyday" | "promotion";

export const CATEGORY_LABEL: Record<Category, string> = {
  important: "Important",
  everyday: "Other",
  promotion: "Promotions",
};

/** Where Claude's credential comes from, and which model triage uses. */
export interface AiInfo {
  source: "ant" | "keychain" | "env" | null;
  antPath: string | null;
  antSignedIn: boolean;
  antProblem: string | null;
  hasKey: boolean;
  hasEnvKey: boolean;
  model: string;
  models: string[];
  /** Messages triaged in the last 30 days. */
  triagedRecently: number;
}

export interface TriageReport {
  triaged: number;
  promotions: number;
}

export interface Correction {
  sender: string;
  /** How many times this sender's mail has now been moved here. */
  times: number;
}

export interface SenderSummary {
  sender_email: string;
  sender_name: string | null;
  domain: string;
  sender_status: SenderStatus;
  message_count: number;
  unread_count: number;
  latest_subject: string | null;
  latest_snippet: string | null;
  latest_received_at: number;
  domain_message_count: number;
  reason: Reason | null;
}

/** A folder the user made for allowed senders to land in — a Gmail label. */
export interface Folder {
  id: number;
  name: string;
  gmail_label_id: string;
  message_count: number;
  unread_count: number;
  /** How many sender rules file mail here. */
  sender_count: number;
}

export type RuleKind = "sender" | "domain";

/** A rule the user has set on a sender or domain, in either direction. */
export interface RuleEntry {
  kind: RuleKind;
  /** The address or domain the rule is written against. */
  target: string;
  display_name: string | null;
  domain: string;
  message_count: number;
  latest_received_at: number | null;
  decided_at: number;
  /** Where an allow rule files their mail. `null` is the inbox. */
  folder_id: number | null;
  folder_name: string | null;
  mark_read: boolean;
  /** Whether a block sends their mail straight to Trash. */
  auto_delete: boolean;
}

export interface MessageBody {
  html: string | null;
  text: string | null;
}

export interface BlockPreview {
  queued: number;
  in_inbox: number;
}

export interface SyncReport {
  messages_seen: number;
  sent_scanned: number;
  history_scanned: number;
  inbox_classified: number;
  gated: number;
  blocked: number;
  trusted_senders: number;
  dry_run: boolean;
  triaged: number;
  promotions: number;
  triage_error: string | null;
}

export type SyncStage =
  | { stage: "listing"; found: number }
  | { stage: "fetching"; done: number; total: number }
  | { stage: "classifying"; done: number; total: number }
  | { stage: "applying"; count: number }
  | { stage: "done" };

/** Progress carries the mailbox it belongs to: a sync outlives an account
    switch, so the receiver has to know whose numbers these are. */
export type SyncProgress = SyncStage & { account: string };

/**
 * The same answer as `explainReason`, without naming the sender.
 *
 * For lists, where the address is already on the row directly above and
 * repeating it in the sentence turns §10's explanation into wallpaper.
 */
export function reasonLabel(reason: Reason | null): string | null {
  if (!reason) return null;
  if (typeof reason === "object") {
    if ("domain_rule" in reason) return `Your rule for @${reason.domain_rule.domain}`;
    return `Your rule for the list ${reason.list_rule.list_id}`;
  }
  switch (reason) {
    case "sender_rule":
      return "Your rule for this sender";
    case "user_sent_to":
      return "You've written to them before";
    case "seen_before":
      return "You've had mail from them before";
    case "thread_accepted":
      return "Part of a conversation you accepted";
    case "first_contact":
      return "First contact";
    case "gatekeeper_off":
      return "Gatekeeper is off";
    case "own_address":
      return "You sent this";
  }
}

/** Identity of a reason, so a list can tell when it changes between rows. */
export function reasonKey(reason: Reason | null): string {
  if (!reason) return "";
  if (typeof reason === "object") {
    return "domain_rule" in reason
      ? `domain:${reason.domain_rule.domain}`
      : `list:${reason.list_rule.list_id}`;
  }
  return reason;
}

/** The "why is this email here?" sentence (§10). */
export function explainReason(reason: Reason | null, email: string): string | null {
  if (!reason) return null;
  if (typeof reason === "object") {
    if ("domain_rule" in reason) return `You set a rule for @${reason.domain_rule.domain}.`;
    return `You set a rule for the mailing list ${reason.list_rule.list_id}.`;
  }
  switch (reason) {
    case "sender_rule":
      return `You set a rule for ${email}.`;
    case "user_sent_to":
      return `You've sent email to ${email} before.`;
    case "seen_before":
      return `You've received email from ${email} before.`;
    case "thread_accepted":
      return "You've already accepted this conversation.";
    case "first_contact":
      return `You've never exchanged email with ${email}.`;
    case "gatekeeper_off":
      return "Gatekeeper is turned off.";
    case "own_address":
      return "You sent this.";
  }
}

export const api = {
  connectAccount: () => invoke<AccountInfo>("connect_account"),
  listAccounts: () => invoke<AccountInfo[]>("list_accounts"),
  switchAccount: (email: string) => invoke<AccountInfo>("switch_account", { email }),
  disconnectAccount: (email?: string) =>
    invoke<void>("disconnect_account", { email: email ?? null }),
  currentAccount: () => invoke<AccountInfo | null>("current_account"),
  syncNow: () => invoke<SyncReport>("sync_now"),

  listMessages: (
    view: View,
    opts: { query?: string; unreadOnly?: boolean; limit?: number; offset?: number } = {},
  ) =>
    invoke<MessageSummary[]>("list_messages", {
      view,
      query: opts.query ?? null,
      unreadOnly: opts.unreadOnly ?? false,
      limit: opts.limit ?? 200,
      offset: opts.offset ?? 0,
    }),
  /** The full size of a mail screen, which its paged-in list can't tell you. */
  countMessages: (
    view: View,
    opts: { query?: string; unreadOnly?: boolean } = {},
  ) =>
    invoke<number>("count_messages", {
      view,
      query: opts.query ?? null,
      unreadOnly: opts.unreadOnly ?? false,
    }),
  listGatekeeperSenders: (limit = 500) =>
    invoke<SenderSummary[]>("list_gatekeeper_senders", { limit }),
  /** Senders reaching the inbox on inferred trust, with no rule of their own. */
  listInboxSenders: (limit = 500) =>
    invoke<SenderSummary[]>("list_inbox_senders", { limit }),
  counts: () => invoke<Counts>("counts"),
  getMessageBody: (messageId: string) =>
    invoke<MessageBody>("get_message_body", { messageId }),

  /** `folderId` of null is "Allow to Inbox"; a folder files their mail there
      instead, optionally already read. */
  allowSender: (email: string, folderId: number | null = null, markRead = false) =>
    invoke<number>("allow_sender", { email, folderId, markRead }),
  allowDomain: (email: string) => invoke<number>("allow_domain", { email }),

  listFolders: () => invoke<Folder[]>("list_folders"),
  /** A folder's contents, grouped by sender the way the queue is. */
  listFolderSenders: (folderId: number, limit = 500) =>
    invoke<SenderSummary[]>("list_folder_senders", { folderId, limit }),
  /** Creates the Gmail label behind the folder, or adopts one already named
      the same. */
  createFolder: (name: string) => invoke<Folder>("create_folder", { name }),
  /** Local only: the Gmail label and the mail under it are left alone. */
  deleteFolder: (folderId: number) => invoke<void>("delete_folder", { folderId }),
  /** Ask before blocking: non-zero `in_inbox` means delivered mail would move. */
  previewBlock: (email: string, wholeDomain: boolean) =>
    invoke<BlockPreview>("preview_block", { email, wholeDomain }),
  /** `autoDelete` sends their mail to Trash — this and everything to come.
      Trash, not oblivion: Gmail keeps it for 30 days. */
  blockSender: (email: string, sweepInbox = false, autoDelete = false) =>
    invoke<number>("block_sender", { email, sweepInbox, autoDelete }),
  blockDomain: (email: string, sweepInbox = false, autoDelete = false) =>
    invoke<number>("block_domain", { email, sweepInbox, autoDelete }),
  listBlocked: () => invoke<RuleEntry[]>("list_blocked"),
  listAllowed: () => invoke<RuleEntry[]>("list_allowed"),
  listMessagesFrom: (target: string, wholeDomain: boolean, limit = 200) =>
    invoke<MessageSummary[]>("list_messages_from", { target, wholeDomain, limit }),
  /** `restore` also puts their mail back in the inbox, rather than only
      dropping the rule. */
  unblock: (target: string, wholeDomain: boolean, restore: boolean) =>
    invoke<number>("unblock", { target, wholeDomain, restore }),
  /** Back to undecided — undoes an Allow or a Block. */
  clearRule: (email: string, wholeDomain = false) =>
    invoke<void>("clear_rule", { email, wholeDomain }),
  /** Drops the rule *and* puts the mail it moved back where it was. Returns how
      many messages were restored. */
  undoDecision: (email: string, wholeDomain = false) =>
    invoke<number>("undo_decision", { email, wholeDomain }),

  archiveMessage: (messageId: string) => invoke<void>("archive_message", { messageId }),
  trashMessage: (messageId: string) => invoke<void>("trash_message", { messageId }),
  markSpam: (messageId: string) => invoke<void>("mark_spam", { messageId }),
  setRead: (messageId: string, read: boolean) =>
    invoke<void>("set_read", { messageId, read }),
  setStarred: (messageId: string, starred: boolean) =>
    invoke<void>("set_starred", { messageId, starred }),

  /** Replies in-thread and trusts the recipient (§4 rule 1). */
  reply: (messageId: string, body: string) =>
    invoke<void>("reply", { messageId, body }),

  cleanSpam: (confirmedCount: number) =>
    invoke<number>("clean_spam", { confirmedCount }),

  aiStatus: () => invoke<AiInfo>("ai_status"),
  aiSaveKey: (key: string) => invoke<void>("ai_save_key", { key }),
  aiForgetKey: () => invoke<void>("ai_forget_key"),
  /** Resolves to the model's display name when the connection works. */
  aiTest: () => invoke<string>("ai_test"),
  setAiModel: (model: string) => invoke<void>("set_ai_model", { model }),
  /** Triages inbox mail from the last `days` days that Claude hasn't seen. */
  triageRecent: (days: number) => invoke<TriageReport>("triage_recent", { days }),
  /** Moves a message between Important, Other and Promotions, in Gmail too. */
  setCategory: (messageId: string, category: Category) =>
    invoke<Correction>("set_category", { messageId, category }),
  /** "Always treat this sender as …"; null hands them back to Claude. */
  setSenderCategory: (email: string, category: Category | null) =>
    invoke<void>("set_sender_category", { email, category }),

  getGatekeeperMode: () => invoke<GatekeeperMode>("get_gatekeeper_mode"),
  setGatekeeperMode: (mode: GatekeeperMode) =>
    invoke<void>("set_gatekeeper_mode", { mode }),
};

/** Compact relative time, the way a mail client shows it. */
export function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: days > 300 ? "numeric" : undefined,
  });
}
