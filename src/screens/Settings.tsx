import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from '../components/Icon';
import { Button, Confirm, Segmented, TextInput } from '../components/ui';
import { api, errorText, JUNK_PREFIX, modelName, PROVIDER_NAME, type AccountInfo, type AiInfo, type Provider, type SmartRule } from '../lib/api';
import { toast, toastError } from '../lib/toasts';

export type Section = 'claude' | 'folders' | 'account' | 'appearance';

const GROUPS: { title: string; sections: { value: Section; label: string; icon: string }[] }[] = [
  { title: 'Preferences', sections: [{ value: 'appearance', label: 'Appearance', icon: 'sun' }] },
  {
    title: 'Glacier Agent',
    sections: [
      { value: 'claude', label: 'Claude', icon: 'sparkles' },
      { value: 'folders', label: 'Smart folders', icon: 'folder' },
    ],
  },
  { title: 'Mail', sections: [{ value: 'account', label: 'Accounts', icon: 'user-round' }] },
];
const LABELS = Object.fromEntries(GROUPS.flatMap((g) => g.sections.map((s) => [s.value, s.label]))) as Record<Section, string>;

/** Everything Glacier can be set to, in a dialog over the screen it was opened from. */
export function Settings({
  section,
  onSection,
  ai,
  onAiChanged,
  accounts,
  onDisconnect,
  onAdd,
  onSignIn,
  theme,
  onTheme,
  onRulesChanged,
}: {
  /** The section showing, or null while it's closed. */
  section: Section | null;
  onSection: (s: Section | null) => void;
  ai: AiInfo | null;
  onAiChanged: () => Promise<void>;
  accounts: AccountInfo[];
  onDisconnect: (account: AccountInfo) => void;
  onAdd: (provider: Provider) => void;
  onSignIn: (account: AccountInfo) => void;
  theme: 'light' | 'dark';
  onTheme: (t: 'light' | 'dark') => void;
  onRulesChanged: () => void;
}) {
  const [query, setQuery] = useState('');
  const open = section !== null;

  useEffect(() => {
    if (!open) return setQuery('');
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onSection(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onSection]);

  const q = query.trim().toLowerCase();
  const groups = GROUPS.map((g) => ({ ...g, sections: g.sections.filter((s) => s.label.toLowerCase().includes(q)) })).filter(
    (g) => g.sections.length > 0,
  );

  return createPortal(
    <AnimatePresence>
      {section && (
        <motion.div
          className="modal-scrim"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.12 }}
          onMouseDown={(e) => e.target === e.currentTarget && onSection(null)}
        >
          <motion.div
            className="settings"
            role="dialog"
            aria-modal="true"
            aria-label="Settings"
            initial={{ scale: 0.98 }}
            animate={{ scale: 1 }}
            exit={{ scale: 0.98 }}
            transition={{ duration: 0.12 }}
          >
            <nav className="settings-nav" aria-label="Settings sections">
              <label className="settings-search">
                <Icon name="search" size={14} strokeWidth={2.2} />
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search…" aria-label="Search settings" />
              </label>
              {groups.map((g) => (
                <section key={g.title}>
                  <h2>{g.title}</h2>
                  {g.sections.map((s) => (
                    <button key={s.value} className={section === s.value ? 'is-active' : ''} onClick={() => onSection(s.value)}>
                      <Icon name={s.icon} size={16} strokeWidth={2} />
                      {s.label}
                    </button>
                  ))}
                </section>
              ))}
              {groups.length === 0 && <p className="menu-empty">No results</p>}
            </nav>
            <div className="settings-main" key={section}>
              <h1>{LABELS[section]}</h1>
              {section === 'claude' && <ClaudePanel ai={ai} onChanged={onAiChanged} />}
              {section === 'folders' && <FoldersPanel onChanged={onRulesChanged} />}
              {section === 'account' && (
                <AccountPanel accounts={accounts} onDisconnect={onDisconnect} onAdd={onAdd} onSignIn={onSignIn} />
              )}
              {section === 'appearance' && (
                <Group>
                  <Row
                    title="Theme"
                    action={
                      <Segmented
                        value={theme}
                        onChange={onTheme}
                        options={[
                          { value: 'light', label: 'Light', icon: 'sun' },
                          { value: 'dark', label: 'Dark', icon: 'moon' },
                        ]}
                      />
                    }
                  >
                    How Glacier looks on this Mac
                  </Row>
                </Group>
              )}
            </div>
            <button className="round is-md settings-close" onClick={() => onSection(null)} aria-label="Close settings">
              <Icon name="x" size={14} strokeWidth={2.2} />
            </button>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** A titled card of rows. */
function Group({ title, hint, children }: { title?: string; hint?: string; children: ReactNode }) {
  return (
    <fieldset className="settings-group">
      {title && (
        <legend>
          {title}
          {hint && <small>{hint}</small>}
        </legend>
      )}
      <div className="settings-card">{children}</div>
    </fieldset>
  );
}

function Row({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="data-row">
      <div>
        <strong>{title}</strong>
        {children && <p>{children}</p>}
      </div>
      {action}
    </div>
  );
}

function ClaudePanel({ ai, onChanged }: { ai: AiInfo | null; onChanged: () => Promise<void> }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'check' | 'save' | 'forget' | 'test' | 'sort' | null>(null);
  const [tested, setTested] = useState<string | null>(null);

  const run = async (what: typeof busy, f: () => Promise<void>) => {
    setBusy(what);
    try {
      await f();
    } catch (e) {
      toastError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const using =
    ai?.source === 'ant'
      ? 'your Anthropic sign-in'
      : ai?.source === 'keychain'
        ? 'the API key in your Keychain'
        : ai?.source === 'env'
          ? 'ANTHROPIC_API_KEY from the environment'
          : null;

  return (
    <>
      <Group title="Connection" hint={ai === null ? 'Checking…' : using ? `Using ${using}` : 'Not connected'}>
          <Row
            title={
              <>
                <span className={`ai-dot ${using ? 'is-on' : ''}`} />
                {using ? 'Claude is sorting your mail' : "Claude isn't connected"}
              </>
            }
            action={
              <div className="ai-settings-actions">
                <Button icon="refresh-cw" tone="ghost" onClick={() => run('check', onChanged)} disabled={busy !== null}>
                  {busy === 'check' ? 'Checking…' : 'Check again'}
                </Button>
                <Button
                  icon="shield-check"
                  onClick={() => run('test', async () => setTested(`Connected · ${await api.aiTest()}`))}
                  disabled={busy !== null || !using}
                >
                  {busy === 'test' ? 'Testing…' : 'Test'}
                </Button>
              </div>
            }
          >
            {tested ??
              (ai
                ? `Only senders, subjects and previews go to Claude for sorting; it reads a whole email only when you ask about it in the chat. ${ai.triagedRecently.toLocaleString()} emails sorted in the last 30 days. Usage is billed to the Anthropic Console account you connect.`
                : 'Looking for a sign-in or a key…')}
          </Row>
      </Group>

      <Group title="Model" hint="Sorting runs at low effort; the chat thinks harder.">
        {ai && (
          <Row
            title="Claude model"
            action={
              <Segmented
                value={ai.model}
                onChange={(m) =>
                  run('check', async () => {
                    await api.setAiModel(m);
                    await onChanged();
                  })
                }
                options={ai.models.map((m) => ({ value: m, label: modelName(m) }))}
              />
            }
          >
            Answers you in the chat and sorts new mail
          </Row>
        )}
          <Row
            title="Sort older mail"
            action={
              <Button
                icon="wand-2"
                disabled={busy !== null || !using}
                onClick={() =>
                  run('sort', async () => {
                    const r = await api.triageRecent(30);
                    toast(
                      r.triaged === 0
                        ? 'Everything from the last 30 days is already sorted'
                        : `Sorted ${r.triaged.toLocaleString()} emails, ${r.promotions.toLocaleString()} of them to Junk`,
                    );
                    await onChanged();
                  })
                }
              >
                {busy === 'sort' ? 'Sorting…' : 'Sort last 30 days'}
              </Button>
            }
          >
            New mail is sorted as it arrives. This sorts anything in the last 30 days Claude hasn't seen yet.
          </Row>
      </Group>

      <Group title="Sign in with Anthropic" hint="Recommended · no key stored in Glacier">
          <div className="data-row">
            <div>
              <strong>
                {ai?.antSignedIn
                  ? 'Signed in'
                  : ai?.antPath
                    ? 'The Anthropic CLI is installed, but not signed in'
                    : "The Anthropic CLI isn't installed"}
              </strong>
              <p>
                {ai?.antSignedIn
                  ? 'Glacier asks ant for a short-lived token each time. When the sign-in runs out, run ant auth login again.'
                  : ai?.antProblem ??
                    "Glacier can use the sign-in of Anthropic's own command-line tool, so you approve access in your browser instead of pasting a key."}
              </p>
              {!ai?.antSignedIn && (
                <ol className="ai-howto">
                  {!ai?.antPath && (
                    <li>
                      In Terminal: <code>brew install anthropics/tap/ant</code>
                    </li>
                  )}
                  <li>
                    Then: <code>ant auth login</code>, and approve in the browser tab that opens
                  </li>
                  <li>Come back here and choose Check again</li>
                </ol>
              )}
            </div>
          </div>
      </Group>

      <Group title="Or use an API key" hint="Kept in the macOS Keychain">
          {ai?.hasKey ? (
            <Row
              title="A key is saved"
              action={
                <Button
                  tone="danger"
                  icon="trash-2"
                  disabled={busy !== null}
                  onClick={() =>
                    run('forget', async () => {
                      await api.aiForgetKey();
                      toast('Key removed from the Keychain');
                      await onChanged();
                    })
                  }
                >
                  {busy === 'forget' ? 'Removing…' : 'Remove key'}
                </Button>
              }
            >
              {ai.antSignedIn ? 'Your sign-in is used first; the key is the fallback when it runs out.' : 'Glacier talks to Claude with this key.'}
            </Row>
          ) : (
            <div className="data-row ai-key-row">
              <div>
                <strong>Paste a key</strong>
                <p>Create one at platform.claude.com under API keys. It never leaves this Mac except to talk to Anthropic.</p>
              </div>
              <form
                className="ai-key-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (key.trim())
                    void run('save', async () => {
                      await api.aiSaveKey(key);
                      setKey('');
                      toast('Key saved to the Keychain');
                      await onChanged();
                    });
                }}
              >
                <TextInput
                  type="password"
                  value={key}
                  placeholder="sk-ant-…"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setKey(e.target.value)}
                />
                <Button tone="primary" icon="key-round" type="submit" disabled={busy !== null || !key.trim()}>
                  {busy === 'save' ? 'Saving…' : 'Save'}
                </Button>
              </form>
            </div>
          )}
      </Group>
    </>
  );
}

function FoldersPanel({ onChanged }: { onChanged: () => void }) {
  const [rules, setRules] = useState<SmartRule[] | null>(null);
  const load = () => api.listSmartRules().then(setRules).catch((e) => toastError(errorText(e)));
  useEffect(() => {
    void load();
  }, []);
  const stop = async (r: SmartRule) => {
    try {
      await api.deleteSmartRule(r.folderId);
      toast(`Claude won't file new mail into ${r.name} any more`);
      await load();
      onChanged();
    } catch (e) {
      toastError(errorText(e));
    }
  };
  const groups = [
    { title: 'Folders', hint: 'New mail that fits is filed here as it arrives.', rules: rules?.filter((r) => !r.isJunk) ?? [] },
    { title: 'Junk', hint: 'Mail that fits never reaches your inbox.', rules: rules?.filter((r) => r.isJunk) ?? [] },
  ];
  return (
    <>
      {groups.map((g) => (
        <Group key={g.title} title={g.title} hint={g.hint}>
            {rules !== null && g.rules.length === 0 && (
              <Row title="None yet">
                {g.title === 'Junk'
                  ? 'Open an email you never want to see again and choose Discard emails like this.'
                  : 'Ask Claude in the chat: “make a folder for all my flights”.'}
              </Row>
            )}
            {g.rules.map((r) => (
              <Row
                key={r.id}
                title={
                  <>
                    <Icon name={r.isJunk ? 'ban' : 'folder'} size={14} /> {r.isJunk ? r.name.slice(JUNK_PREFIX.length) : r.name}
                  </>
                }
                action={
                  <Button tone="ghost" onClick={() => stop(r)}>
                    Stop filing
                  </Button>
                }
              >
                {r.description}
              </Row>
            ))}
        </Group>
      ))}
    </>
  );
}

function AccountPanel({
  accounts,
  onDisconnect,
  onAdd,
  onSignIn,
}: {
  accounts: AccountInfo[];
  onDisconnect: (account: AccountInfo) => void;
  onAdd: (provider: Provider) => void;
  onSignIn: (account: AccountInfo) => void;
}) {
  const [leaving, setLeaving] = useState<AccountInfo | null>(null);
  return (
    <>
      <Group>
        {accounts.map((a) => (
          <Row
            key={a.email}
            title={
              <>
                <Icon name={a.provider === 'icloud' ? 'cloud' : 'mail'} size={14} /> {a.email}
              </>
            }
            action={
              <div className="ai-settings-actions">
                {a.needs_sign_in && (
                  <Button tone="primary" onClick={() => onSignIn(a)}>
                    Sign in
                  </Button>
                )}
                <Button tone="ghost" onClick={() => setLeaving(a)}>
                  Disconnect
                </Button>
              </div>
            }
          >
            {[PROVIDER_NAME[a.provider], a.display_name, a.needs_sign_in && 'Needs you to sign in again'].filter(Boolean).join(' · ')}
          </Row>
        ))}
      </Group>
      <div className="settings-add">
        <Button icon="plus" onClick={() => onAdd('gmail')}>
          Add Gmail
        </Button>
        <Button icon="plus" onClick={() => onAdd('icloud')}>
          Add iCloud
        </Button>
      </div>
      <Confirm
        open={leaving !== null}
        title={`Disconnect ${leaving?.email}?`}
        confirmLabel="Disconnect"
        icon="log-out"
        onCancel={() => setLeaving(null)}
        onConfirm={() => {
          if (leaving) onDisconnect(leaving);
          setLeaving(null);
        }}
      >
        Glacier forgets this account on this Mac, its saved chats included. Your mail in{' '}
        {leaving && PROVIDER_NAME[leaving.provider]} is left as it is.
      </Confirm>
    </>
  );
}
