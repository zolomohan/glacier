import type {
  AccountInfo, AiInfo, BulkChange, Category, ChatProgress, ChatReply, Counts, EmailRow, Folder, MessageBody, MessageSummary,
  SavedChat, SmartRule, UsageFeature, UsageReport, UsageRow, View,
} from '../lib/api';
import { dayKey } from '../lib/usage';

/**
 * Stands in for the Rust side when the dev server is opened in a browser:
 * made-up mail, a chat that answers from a script, and changes that only
 * happen in this tab. Everyone and everything in here is invented.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = Date.now();

type Place = 'inbox' | 'archive' | 'sent' | 'trash';
interface Mail extends MessageSummary {
  /** Whose mailbox it's in. */
  owner: string;
  place: Place;
  folder: number | null;
  body: string;
}

/** The subjects as Claude would put them; the rest are plain enough. */
const SIMPLE: Record<string, string> = {
  'Contract for the spring project': 'Sign the spring contract by Thursday',
  'Please confirm your appointment': 'Confirm your check-up, Monday 9:40',
  'Your tenancy renewal': 'Tenancy ends 31 January, renewal terms to review',
  'Notes from this morning': 'Three small decisions before Friday',
  'Your flight to Lisbon, NL 482': 'Flight to Lisbon, Friday 07:15',
  'Your December statement': 'December statement is ready',
  'Your order has shipped': 'Two books arriving Wednesday',
  'Issue 91: What the tide left': 'Salt marshes, slow roads and a moving village',
  'Receipt for your journey': '£38.20 return ticket',
  '40% off everything, today only': '40% off until midnight',
  'New in: heavy linen': 'New linen in six colours',
  'Your flight home, NL 487': 'Flight to London, Tuesday 18:40',
  'Quick question about your pipeline': 'Sales pitch, asks for fifteen minutes',
  'Form for the museum trip': 'Return the museum trip form by Friday',
  'Your bike is ready': 'Bike ready to collect, open until six',
  'Keys': 'Your keys are with the neighbour at number 12',
};

const SAMPLE = 'you@sample.example';
const CLOUD = 'you@icloud.example';
let nextId = 1;
const mail = (
  name: string,
  address: string,
  subject: string,
  snippet: string,
  ago: number,
  category: Category | null,
  reason: string | null,
  more: Partial<Mail> = {},
): Mail => {
  const id = `sample-${nextId++}`;
  return {
    gmail_message_id: id,
    account: null,
    gmail_thread_id: id,
    sender_name: name,
    sender_email: address,
    sender_domain: address.split('@')[1],
    subject,
    snippet,
    received_at: now - ago,
    is_unread: false,
    is_starred: false,
    ai_category: category,
    ai_kind: null,
    ai_reason: reason,
    ai_subject: SIMPLE[subject] ?? null,
    priority: null,
    owner: SAMPLE,
    place: category === 'promotion' ? 'archive' : 'inbox',
    folder: null,
    body: `${snippet}\n\nThanks,\n${name}`,
    ...more,
  };
};

const FLIGHTS = 1;
const RECEIPTS = 2;
const COLD_SALES = 3;
const BIKE = 20;

const MAIL: Mail[] = [
  mail('Maya Lindqvist', 'maya@fjordworks.example', 'Contract for the spring project', 'The revised contract is ready. Could you sign it by Thursday so we can book the crew?', 12 * MINUTE, 'important', 'Needs your signature by Thursday', { is_unread: true, priority: 'important' }),
  mail('Dr. Osei’s clinic', 'desk@oseiclinic.example', 'Please confirm your appointment', 'Your check-up is on Monday at 9:40. Reply to confirm or pick another time.', 2 * HOUR, 'important', 'Waiting on you to confirm Monday, 9:40', { is_unread: true }),
  mail('Tomas Reyes', 'tomas@reyes.example', 'Dinner on Saturday?', 'We are thinking eight o’clock at ours. Bring nothing, or bring that lemon thing.', 5 * HOUR, 'important', 'A friend asked you a question', { is_unread: true, is_starred: true }),
  mail('Harbour Lettings', 'renewals@harbourlettings.example', 'Your tenancy renewal', 'Your current term ends on 31 January. The new terms are below for you to review.', DAY, 'important', 'Your lease runs out on 31 January', { priority: 'high' }),
  mail('Priya Raman', 'priya@tidalstudio.example', 'Notes from this morning', 'Three things to decide before Friday, all of them small. I have put them in order.', 26 * HOUR, 'important', 'Three decisions needed before Friday'),
  mail('Northline Air', 'bookings@northline.example', 'Your flight to Lisbon, NL 482', 'You are booked on Friday, 07:15 from Terminal 2. Seat 14A. Check-in opens the day before.', 2 * DAY, 'important', 'You fly on Friday at 07:15', { folder: FLIGHTS }),
  mail('Kestrel Bank', 'statements@kestrel.example', 'Your December statement', 'Your statement is ready to view in the app.', 7 * HOUR, 'everyday', 'A monthly statement, nothing to do', { is_unread: true }),
  mail('Paperboat', 'orders@paperboat.example', 'Your order has shipped', 'Two books are on their way and should arrive on Wednesday.', 9 * HOUR, 'everyday', 'Arrives on Wednesday', { is_unread: true, folder: RECEIPTS }),
  mail('The Long Field', 'letters@longfield.example', 'Issue 91: What the tide left', 'On salt marshes, slow roads and a village that moved twice.', 30 * HOUR, 'everyday', 'A newsletter you usually read'),
  mail('Oakline Rail', 'receipts@oakline.example', 'Receipt for your journey', 'One adult return, £38.20, paid by card.', 3 * DAY, 'everyday', 'A receipt', { folder: RECEIPTS }),
  mail('Sunhouse', 'hello@sunhouse.example', '40% off everything, today only', 'The winter sale ends at midnight.', 3 * HOUR, 'promotion', 'An ad'),
  mail('Loom & Lane', 'news@loomlane.example', 'New in: heavy linen', 'Six colours, made slowly.', DAY, 'promotion', 'An ad'),
  mail('Northline Air', 'bookings@northline.example', 'Your flight home, NL 487', 'Lisbon to London on Tuesday, 18:40. Seat 9F.', 2 * DAY, 'important', 'Your return is on Tuesday at 18:40', { folder: FLIGHTS, place: 'archive' }),
  mail('Grant at Leadspark', 'grant@leadspark.example', 'Quick question about your pipeline', 'Would you have fifteen minutes this week?', 4 * DAY, 'everyday', 'Cold sales', { folder: COLD_SALES, place: 'archive' }),
  mail('You', 'you@sample.example', 'Re: Notes from this morning', 'Yes to the first two. Can we talk about the third?', 25 * HOUR, null, null, { place: 'sent' }),
  mail('Nadia Okafor', 'nadia@okafor.example', 'Photos from the lake', 'All two hundred of them. The one of you and the canoe is number 48.', 40 * MINUTE, 'important', 'Family photos, sent to you', { owner: CLOUD, is_unread: true }),
  mail('Elm Street School', 'office@elmstreet.example', 'Form for the museum trip', 'Please return the signed form by Friday so we can book the bus.', 4 * HOUR, 'important', 'Needs a signed form by Friday', { owner: CLOUD, is_unread: true }),
  mail('Jonas Weber', 'jonas@weber.example', 'Keys', 'Left them with the neighbour at number 12.', DAY, 'important', 'Tells you where your keys are', { owner: CLOUD }),
  mail('Fable & Co', 'till@fableco.example', 'Your receipt from Fable & Co', 'Two paperbacks and a card, £21.40.', 3 * DAY, 'everyday', 'A receipt', { owner: CLOUD, folder: 21 }),
  mail('Peak Cycles', 'service@peakcycles.example', 'Your bike is ready', 'New brake pads fitted. We are open until six.', 2 * DAY, 'important', 'Ready to collect', { owner: CLOUD, folder: BIKE }),
];

const ACCOUNT_IDS: Record<string, number> = { [SAMPLE]: 1, [CLOUD]: 2 };
const person = (email: string, provider: AccountInfo['provider'], display_name: string | null): AccountInfo => ({
  id: ACCOUNT_IDS[email] ?? 3,
  email,
  display_name,
  picture_url: null,
  initial_sync_done: true,
  is_active: false,
  provider,
  unread: 0,
  needs_sign_in: false,
});
/** A made-up face. */
const FACE = `data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'><rect width='40' height='40' fill='#f2b48a'/><circle cx='20' cy='16' r='7.5' fill='#5b3a29'/><circle cx='20' cy='17.5' r='6' fill='#ffe0c7'/><path d='M6 40c0-9 6-14 14-14s14 5 14 14' fill='#2f6f73'/></svg>")}`;
let accounts: AccountInfo[] = [{ ...person(SAMPLE, 'gmail', 'Sample Mail'), picture_url: FACE }, person(CLOUD, 'icloud', null)];
let active: string | null = SAMPLE;
// `?accounts=none` starts at the welcome screen, `?expired` with a sign-in that ran out.
const asked = new URLSearchParams(window.location.search);
if (asked.get('accounts') === 'none') [accounts, active] = [[], null];
if (asked.has('expired') && accounts[1]) accounts[1].needs_sign_in = true;

const shown = (a: AccountInfo): AccountInfo => ({
  ...a,
  is_active: a.email === active,
  unread: MAIL.filter((m) => m.owner === a.email && m.is_unread && inView(m, 'mail')).length,
});
const current = () => accounts.filter((a) => a.email === active).map(shown)[0] ?? null;
const open = (a: AccountInfo) => {
  accounts = [...accounts.filter((x) => x.email !== a.email), a];
  active = a.email;
  return shown(a);
};
/** The mail on screen: the account that's open, or every one. */
const mine = (all = false) => MAIL.filter((m) => (all ? accounts.some((a) => a.email === m.owner) : m.owner === active));

const ai: AiInfo = {
  source: 'keychain',
  antPath: null,
  antSignedIn: false,
  antProblem: null,
  hasKey: true,
  hasEnvKey: false,
  model: 'claude-haiku-5-5',
  models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  triagedRecently: 412,
};
/** Made-up use of Claude, the same on every load: busier on weekdays. */
function usage(days: number): UsageReport {
  if (asked.get('usage') === 'none') return { rows: [], since: null };
  const COUNTED = 48;
  const KINDS: [UsageFeature, number, number, number][] = [
    ['chat', 14, 21_000, 620],
    ['sorting', 9, 6_400, 1_900],
    ['folders', 5, 5_200, 1_100],
    ['subjects', 3, 3_100, 900],
  ];
  const rows: UsageRow[] = [];
  for (let ago = Math.min(days, COUNTED) - 1; ago >= 0; ago--) {
    const d = new Date();
    d.setDate(d.getDate() - ago);
    const busy = ([0, 6].includes(d.getDay()) ? 0.3 : 1) * (0.55 + ((ago * 37) % 19) / 20);
    for (const [feature, many, prompt, answer] of KINDS) {
      const requests = Math.round(many * busy);
      if (requests === 0) continue;
      const older = feature === 'chat' && ago > 25;
      const [read, write] = older ? [2, 10] : [0.1, 0.5];
      const [input, output] = [requests * prompt, requests * answer];
      const cached = Math.round(input * 0.6);
      const cost = ((input - cached) * read + cached * read * 0.1 + output * write) / 1e6;
      const model = older ? 'claude-sonnet-5-5' : 'claude-haiku-5-5';
      rows.push({ day: dayKey(d), feature, model, requests, input, cached, output, cost, unpriced: 0 });
    }
  }
  return { rows, since: Date.now() - (COUNTED - 1) * 86_400_000 };
}

let folders = [
  { id: BIKE, name: 'Bike', owner: CLOUD },
  { id: 21, name: 'Receipts', owner: CLOUD },
  { id: FLIGHTS, name: 'Flights', owner: SAMPLE },
  { id: 908, name: 'Flights/IndiGo', owner: SAMPLE },
  { id: 909, name: 'Flights/Air India', owner: SAMPLE },
  { id: RECEIPTS, name: 'Receipts', owner: SAMPLE },
  { id: 901, name: 'Receipts/Rapido', owner: SAMPLE },
  { id: 902, name: 'Receipts/Swiggy', owner: SAMPLE },
  { id: 903, name: 'Receipts/Uber', owner: SAMPLE },
  { id: 904, name: 'Travel', owner: SAMPLE },
  { id: 905, name: 'Travel/IndiGo', owner: SAMPLE },
  { id: 910, name: 'Invoices', owner: SAMPLE },
  { id: 911, name: 'Invoices/Apple', owner: SAMPLE },
  { id: 912, name: 'Invoices/Uber', owner: SAMPLE },
  { id: 920, name: 'Codes', owner: SAMPLE },
  { id: 930, name: 'Transactions', owner: SAMPLE },
  { id: 931, name: 'Transactions/Bank Transfers', owner: SAMPLE },
  { id: 932, name: 'Transactions/Credit Cards', owner: SAMPLE },
  { id: 933, name: 'Transactions/Debit Cards', owner: SAMPLE },
  { id: 934, name: 'Transactions/Others', owner: SAMPLE },
  { id: 935, name: 'Transactions/UPI', owner: SAMPLE },
  { id: COLD_SALES, name: 'Junk/Cold sales', owner: SAMPLE },
  { id: 906, name: 'Junk/Promotions', owner: SAMPLE },
  { id: 907, name: 'Junk/Newsletters', owner: SAMPLE },
];
let rules: SmartRule[] = [
  { id: 1, account: SAMPLE, folderId: FLIGHTS, name: 'Flights', gmailLabelId: 'f1', description: 'A flight booking, boarding pass or schedule change', isJunk: false },
  { id: 3, account: SAMPLE, folderId: 911, name: 'Invoices/Apple', gmailLabelId: 'f911', description: 'Invoices from Apple', isJunk: false },
  { id: 4, account: SAMPLE, folderId: 912, name: 'Invoices/Uber', gmailLabelId: 'f912', description: 'Invoices from Uber', isJunk: false },
  { id: 2, account: SAMPLE, folderId: COLD_SALES, name: 'Junk/Cold sales', gmailLabelId: 'f3', description: 'A sales pitch from someone you’ve never written to', isJunk: true },
];
const chats = new Map<string, SavedChat & { updatedAt: number }>();

/** An email by its id, with or without its account's in front. */
const find = (id: unknown) => MAIL.find((m) => m.gmail_message_id === String(id).replace(/^\d+:/, ''));
const fullId = (m: Mail) => `${accounts.find((a) => a.email === m.owner)?.id}:${m.gmail_message_id}`;
const row = (m: Mail): EmailRow => ({
  id: m.gmail_message_id,
  account: accounts.length > 1 ? m.owner : undefined,
  from_name: m.sender_name,
  from: m.sender_email,
  subject: m.subject ?? '',
  snippet: m.snippet ?? '',
  received_at: m.received_at,
  unread: m.is_unread,
  starred: m.is_starred,
  category: m.ai_category,
  reason: m.ai_reason,
});

function inView(m: Mail, view: View): boolean {
  if (typeof view !== 'string') {
    const name = folders.find((f) => f.id === view.folder)?.name;
    return m.folder !== null && folders.find((f) => f.id === m.folder)?.name === name && m.place !== 'trash';
  }
  switch (view) {
    case 'important': return m.priority === 'important' && m.place !== 'trash';
    case 'mail': return m.place === 'inbox' && m.ai_category !== 'promotion' && m.folder == null;
    case 'archive': return m.place === 'archive';
    case 'sent': return m.place === 'sent';
    case 'starred': return m.is_starred;
    case 'trash': return m.place === 'trash';
  }
}

// ------------------------------------------------------------ events

type Callback = (e: { event: string; id: number; payload: unknown }) => void;
const callbacks = new Map<number, Callback>();
const listeners = new Map<number, { event: string; handler: number }>();
let nextCallback = 1;

function emit(event: string, payload: unknown) {
  for (const [id, l] of listeners) if (l.event === event) callbacks.get(l.handler)?.({ event, id, payload });
}

const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

// ------------------------------------------------------------ the chat

const stopped = new Set<string>();

async function answer(run: string, messages: unknown[], decisions: Record<string, boolean>): Promise<ChatReply> {
  const say = (p: Omit<ChatProgress, 'run'>) => {
    if (stopped.has(run)) throw new Error('Stopped.');
    emit('chat-progress', { run, ...p });
  };
  const type = async (text: string) => {
    for (const word of text.split(/(?<=\s)/)) {
      say({ kind: 'text', text: word });
      await wait(18);
    }
  };
  const look = async (tool: string, input: unknown, result: unknown) => {
    say({ kind: 'tool', tool });
    say({ kind: 'tool', tool, input });
    await wait(700);
    say({ kind: 'tool_done', tool, result });
  };

  const answers = Object.entries(decisions);
  if (answers.length > 0) {
    const yes = answers.some(([, applied]) => applied);
    const flights = mine().filter((m) => /flight/i.test(m.subject ?? ''));
    if (yes) {
      flights.forEach((m) => (m.folder = FLIGHTS));
      emit('mail-changed', null);
    }
    const text = yes ? 'Done. New flight emails will be filed in **Flights** as they arrive.' : 'No problem, I’ve left everything where it was.';
    await wait(400);
    await type(text);
    return {
      messages: [
        ...messages,
        { role: 'user', content: answers.map(([id, applied]) => ({ type: 'tool_result', tool_use_id: id, content: applied ? '{"done":true}' : 'Declined by the user.' })) },
        { role: 'assistant', content: [{ type: 'text', text }] },
      ],
      pending: [],
    };
  }

  const last = JSON.stringify(messages[messages.length - 1]).toLowerCase();
  const tool = `tool-${crypto.randomUUID()}`;
  if (last.includes('folder')) {
    const emails = mine().filter((m) => /flight/i.test(m.subject ?? '')).map(row);
    const input = { about: 'flight bookings' };
    await look('find_emails', input, { emails, total: emails.length });
    const text = 'I found two flight bookings. I’ll put them in a folder and add new ones as they arrive.';
    await type(text);
    const change = `tool-${crypto.randomUUID()}`;
    const filing = `tool-${crypto.randomUUID()}`;
    return {
      messages: [
        ...messages,
        { role: 'assistant', content: [{ type: 'tool_use', id: tool, name: 'find_emails', input }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: JSON.stringify({ emails, total: emails.length }) }] },
        { role: 'assistant', content: [{ type: 'text', text }, { type: 'tool_use', id: change, name: 'create_smart_folder', input: { name: 'Flights', description: 'A flight booking, boarding pass or schedule change', junk: false } }, { type: 'tool_use', id: filing, name: 'file_emails', input: { ids: emails.map((e) => e.id), folder: 'Flights' } }] },
      ],
      pending: [
        { id: change, tool: 'create_smart_folder', title: 'Create the folder Flights', body: 'A flight booking, boarding pass or schedule change', emails: [] },
        { id: filing, tool: 'file_emails', title: `File ${emails.length} emails into Flights`, body: null, emails },
      ],
    };
  }

  // The chat looks in every account, whichever is on screen.
  const emails = MAIL.filter((m) => accounts.some((a) => a.email === m.owner) && inView(m, 'mail') && m.is_unread)
    .sort((a, b) => b.received_at - a.received_at)
    .map(row);
  const link = (from: string) => `email:${emails.find((e) => e.from_name === from)?.id}`;
  const input = { about: 'mail that needs you' };
  await look('find_emails', input, { emails, total: emails.length });
  const text = [
    `${accounts.length > 1 ? 'Four' : 'Three'} things are waiting on you:`,
    '',
    `1. **Maya Lindqvist** needs [the contract](${link('Maya Lindqvist')}) signed by Thursday.`,
    `2. **Dr. Osei’s clinic** wants you to confirm Monday at 9:40.`,
    `3. **Tomas Reyes** asked if you’re free for dinner on Saturday.`,
    ...(accounts.length > 1 ? [`4. **Elm Street School** needs [the museum trip form](${link('Elm Street School')}) by Friday. This one is in ${CLOUD}.`] : []),
    '',
    'Nothing else since yesterday needs a reply. Want me to draft answers to any of these?',
  ].join('\n');
  await type(text);
  return {
    messages: [
      ...messages,
      { role: 'assistant', content: [{ type: 'tool_use', id: tool, name: 'find_emails', input }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: JSON.stringify({ emails, total: emails.length }) }] },
      { role: 'assistant', content: [{ type: 'text', text }] },
    ],
    pending: [],
  };
}

// ------------------------------------------------------------ commands

let logoKey: string | null = null;

type Args = Record<string, any>;
const patch = (id: unknown, p: Partial<Mail>) => void Object.assign(find(id) ?? {}, p);
const unread = (view: View, all: boolean) => mine(all).filter((m) => m.is_unread && inView(m, view)).length;

/** A folder's name, and it with its subfolders in the same account. */
const treeOf = (id: number) => {
  const top = folders.find((f) => f.id === id);
  const name = top?.name ?? '';
  return { name, inside: folders.filter((f) => f.owner === top?.owner && (f.name === name || f.name.startsWith(`${name}/`))) };
};

const COMMANDS: Record<string, (a: Args) => unknown> = {
  'plugin:event|listen': ({ event, handler }) => {
    listeners.set(handler, { event, handler });
    return handler;
  },
  'plugin:opener|open_url': ({ url }) => void window.open(url, '_blank', 'noopener'),
  'plugin:event|unlisten': ({ eventId }) => void listeners.delete(eventId),

  current_account: current,
  list_accounts: () => accounts.map(shown),
  switch_account: ({ email }) => {
    active = email;
    return current();
  },
  connect_icloud: async ({ email, password }) => {
    await wait(900);
    if (password === 'wrong') throw new Error(`iCloud didn't accept the password for ${email}. It has to be an app-specific password, not your Apple Account password.`);
    return open(person(email, 'icloud', null));
  },
  connect_account: async () => {
    await wait(asked.has('slow') ? 60_000 : 2500);
    return open({ ...person(accounts.length ? 'studio@sample.example' : SAMPLE, 'gmail', 'Sample Mail'), picture_url: FACE });
  },
  cancel_connect: () => undefined,
  set_account_picture: ({ email, picture }) => void Object.assign(accounts.find((a) => a.email === email) ?? {}, { picture_url: picture }),
  disconnect_account: ({ email }) => {
    accounts = accounts.filter((a) => a.email !== email);
    if (active === email) active = accounts[0]?.email ?? null;
  },
  sync_now: async () => {
    await wait(900);
    return { messages_seen: 0, triaged: 0, promotions: 0, filed: 0, triage_error: null };
  },

  counts: ({ all }): Counts => ({
    inbox: mine(all).filter((m) => m.place === 'inbox').length,
    inbox_unread: unread('mail', all),
    spam: 0,
    trash: mine(all).filter((m) => m.place === 'trash').length,
    drafts: 0,
    starred: mine(all).filter((m) => m.is_starred).length,
    important_unread: unread('important', all),
    mail_unread: unread('mail', all),
    other_unread: 0,
    promotions_unread: 0,
  }),
  list_messages: ({ view, query, limit, offset, sort, all }) => {
    const q = (query ?? '').toLowerCase();
    const rank = (m: Mail) => ['important', 'high', null, 'low'].indexOf(m.priority === 'normal' ? null : m.priority);
    const by: Record<string, (a: Mail, b: Mail) => number> = {
      newest: (a, b) => b.received_at - a.received_at,
      oldest: (a, b) => a.received_at - b.received_at,
      priority: (a, b) => rank(a) - rank(b) || b.received_at - a.received_at,
      unread: (a, b) => Number(b.is_unread) - Number(a.is_unread) || b.received_at - a.received_at,
      sender: (a, b) => (a.sender_name ?? a.sender_email).localeCompare(b.sender_name ?? b.sender_email) || b.received_at - a.received_at,
    };
    return mine(all).filter((m) => inView(m, view) && `${m.sender_name} ${m.sender_email} ${m.subject} ${m.ai_subject ?? ''} ${m.snippet}`.toLowerCase().includes(q))
      .sort(by[sort ?? 'newest'] ?? by.newest)
      .slice(offset, offset + limit)
      .map((m) => ({ ...m, gmail_message_id: fullId(m), account: accounts.length > 1 ? m.owner : null }));
  },
  get_message_body: async ({ messageId }): Promise<MessageBody> => {
    await wait(250);
    return { html: null, text: find(messageId)?.body ?? '', attachments: [] };
  },
  list_folders: ({ all }): Folder[] => {
    const names = new Map<string, number[]>();
    for (const f of folders) {
      if (all ? accounts.some((a) => a.email === f.owner) : f.owner === active) names.set(f.name, [...(names.get(f.name) ?? []), f.id]);
    }
    return [...names].sort(([a], [b]) => a.localeCompare(b)).map(([name, ids]) => {
      const inside = MAIL.filter((m) => m.folder !== null && ids.includes(m.folder) && m.place !== 'trash');
      return { id: ids[0], ids, name, gmail_label_id: `f${ids[0]}`, message_count: inside.length, unread_count: inside.filter((m) => m.is_unread).length, sender_count: 1 };
    });
  },
  delete_folder: ({ folderId }) => void (folders = folders.filter((f) => f.id !== folderId)),
  folder_rename: ({ folderId, name }) => {
    const { name: from, inside } = treeOf(folderId);
    const to = [...from.split('/').slice(0, -1), name].join('/');
    if (folders.some((f) => f.name === to && f.owner === inside[0]?.owner)) throw new Error(`${to} already exists. To join the two, ask Claude to merge them.`);
    folders = folders.map((f) => (inside.includes(f) ? { ...f, name: to + f.name.slice(from.length) } : f));
  },
  folder_add: ({ folderId, name }) => {
    const parent = folders.find((f) => f.id === folderId);
    if (parent) folders = [...folders, { id: 2000 + folders.length, name: `${parent.name}/${name}`, owner: parent.owner }];
  },
  folder_describe: ({ folderId, description }) => {
    const f = folders.find((x) => x.id === folderId);
    if (!f) return;
    rules = [...rules.filter((r) => r.folderId !== folderId), { id: 100 + folderId, folderId, account: f.owner, name: f.name, gmailLabelId: `f${folderId}`, description, isJunk: f.name.startsWith('Junk/') }];
  },
  folder_mark_read: ({ folderId }) => {
    const { inside } = treeOf(folderId);
    const unread = MAIL.filter((m) => m.is_unread && inside.some((f) => f.id === m.folder));
    for (const m of unread) m.is_unread = false;
    return unread.length;
  },
  folder_remove: ({ folderId }) => {
    const { inside } = treeOf(folderId);
    folders = folders.filter((f) => !inside.includes(f));
    rules = rules.filter((r) => folders.some((f) => f.id === r.folderId));
  },
  archive_message: ({ messageId }) => patch(messageId, { place: 'archive' }),
  trash_message: ({ messageId }) => patch(messageId, { place: 'trash' }),
  set_read: ({ messageId, read }) => patch(messageId, { is_unread: !read }),
  set_starred: ({ messageId, starred }) => patch(messageId, { is_starred: starred }),
  set_priority: ({ messageId, level }) => patch(messageId, { priority: level === 'normal' ? null : level }),
  change_messages: ({ messageIds, change }) => {
    const to: Record<BulkChange, Partial<Mail>> = {
      archive: { place: 'archive' },
      trash: { place: 'trash' },
      read: { is_unread: false },
      unread: { is_unread: true },
      star: { is_starred: true },
      unstar: { is_starred: false },
    };
    for (const id of messageIds) patch(id, to[change as BulkChange]);
  },
  set_category: ({ messageId, category }) => {
    patch(messageId, { ai_category: category });
    return { sender: find(messageId)?.sender_email ?? '', times: 1 };
  },
  reply: () => wait(500),

  ai_status: () => ({ ...ai }),
  ai_save_key: () => void Object.assign(ai, { hasKey: true, source: 'keychain' }),
  ai_forget_key: () => void Object.assign(ai, { hasKey: false, source: null }),
  ai_test: () => 'Sample',
  set_ai_model: ({ model }) => void (ai.model = model),
  logo_key: () => logoKey,
  set_logo_key: ({ key }) => void (logoKey = key),
  ai_usage: ({ days }) => usage(days),
  triage_recent: () => ({ triaged: 0, promotions: 0 }),
  list_smart_rules: ({ all }) => rules.filter((r) => all || r.account === active),
  delete_smart_rule: ({ folderId }) => void (rules = rules.filter((r) => r.folderId !== folderId)),

  chat_ask: ({ run, messages, decisions }) => answer(run, messages, decisions),
  chat_email: ({ id }) => {
    const m = find(id);
    return m ? { ...row(m), id: fullId(m) } : null;
  },
  chat_stop: ({ run }) => void stopped.add(run),
  chat_list: ({ all }) => [...chats.values()].filter((c) => all || c.account === active).sort((a, b) => b.updatedAt - a.updatedAt).map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
  chat_load: ({ id }) => chats.get(id) ?? null,
  chat_save: ({ account, id, title, messages, pending }) => void chats.set(id, { id, account, title, messages, pending, updatedAt: Date.now() }),
  chat_delete: ({ id }) => void chats.delete(id),
  chat_rename: ({ id, title }) => {
    const c = chats.get(id);
    if (c) c.title = title;
  },
};

export function install() {
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      transformCallback: (callback: Callback) => {
        const id = nextCallback++;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      invoke: async (command: string, args: Args = {}) => {
        const run = COMMANDS[command];
        if (!run) throw new Error(`The browser preview has no ${command}.`);
        return run(args);
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (_event: string, id: number) => listeners.delete(id) },
  });
}
