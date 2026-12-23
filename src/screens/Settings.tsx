import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { AccountPicture } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { FolderPath } from '../components/FolderPath';
import { Button, Confirm, Segmented, TextInput } from '../components/ui';
import { openUrl } from '@tauri-apps/plugin-opener';
import { api, errorText, modelName, PROVIDER_NAME, type AccountInfo, type AiInfo, type SmartRule } from '../lib/api';
import { forgetLogoKey, saveLogoKey, useLogoKey } from '../lib/logos';
import { toast, toastError } from '../lib/toasts';
import { UsagePanel } from './Usage';

export type Section = 'claude' | 'usage' | 'folders' | 'account' | 'appearance';

const GROUPS: { title: string; sections: { value: Section; label: string; icon: string }[] }[] = [
  { title: 'Preferences', sections: [{ value: 'appearance', label: 'Appearance', icon: 'sun' }] },
  {
    title: 'pgeon Agent',
    sections: [
      { value: 'claude', label: 'Claude', icon: 'sparkles' },
      { value: 'usage', label: 'Usage', icon: 'chart-column' },
      { value: 'folders', label: 'Smart folders', icon: 'folder' },
    ],
  },
  { title: 'Mail', sections: [{ value: 'account', label: 'Accounts', icon: 'user-round' }] },
];
const LABELS = Object.fromEntries(GROUPS.flatMap((g) => g.sections.map((s) => [s.value, s.label]))) as Record<Section, string>;

/** Everything pgeon can be set to, in a dialog over the screen it was opened from. */
export function Settings({
  section,
  onSection,
  ai,
  onAiChanged,
  accounts,
  onDisconnect,
  onAdd,
  onSignIn,
  onPicture,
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
  onAdd: () => void;
  onSignIn: (account: AccountInfo) => void;
  /** An account was given a new picture. */
  onPicture: () => void;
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
              {section === 'usage' && <UsagePanel />}
              {section === 'folders' && <FoldersPanel several={accounts.length > 1} onChanged={onRulesChanged} />}
              {section === 'account' && (
                <AccountPanel accounts={accounts} onDisconnect={onDisconnect} onAdd={onAdd} onSignIn={onSignIn} onPicture={onPicture} />
              )}
              {section === 'appearance' && (
                <>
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
                    />
                  </Group>
                  <LogosGroup />
                </>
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
export function Group({ title, hint, children }: { title?: string; hint?: string; children: ReactNode }) {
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

export function Row({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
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
                ? 'Only senders, subjects and previews are sent for sorting'
                : 'Looking for a sign-in or a key…')}
          </Row>
      </Group>

      <Group title="Model">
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
          />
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
          />
      </Group>

      <Group title="Sign in with Anthropic" hint="Recommended. Usage is billed to your Anthropic account">
          <div className="data-row">
            <div>
              <strong>
                {ai?.antSignedIn
                  ? 'Signed in'
                  : ai?.antPath
                    ? 'Not signed in'
                    : "The Anthropic CLI isn't installed"}
              </strong>
              {!ai?.antSignedIn && ai?.antProblem && <p>{ai.antProblem}</p>}
              {!ai?.antSignedIn && (
                <ol className="ai-howto">
                  {!ai?.antPath && (
                    <li>
                      In Terminal: <code>brew install anthropics/tap/ant</code>
                    </li>
                  )}
                  <li>
                    Then: <code>ant auth login</code>, and approve in your browser
                  </li>
                  <li>Choose Check again above</li>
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
              {ai.antSignedIn ? 'Used if your sign-in runs out' : null}
            </Row>
          ) : (
            <div className="data-row ai-key-row">
              <div>
                <strong>Paste a key</strong>
                <p>Make one at platform.claude.com</p>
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

const LOGO_KEYS = 'https://www.logo.dev/dashboard/api-keys';

/** Company logos beside senders, which need the user's own Logo.dev key. */
function LogosGroup() {
  const saved = useLogoKey();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (f: () => Promise<void>, done: string) => {
    setBusy(true);
    try {
      await f();
      setKey('');
      toast(done);
    } catch (e) {
      toastError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group title="Sender logos" hint="Logos provided by Logo.dev">
      {saved ? (
        <Row
          title="Logos are on"
          action={
            <Button tone="danger" icon="trash-2" disabled={busy} onClick={() => void run(forgetLogoKey, 'Logos turned off')}>
              Remove key
            </Button>
          }
        >
          Logo.dev is sent the domains your mail comes from, never addresses or emails
        </Row>
      ) : (
        <>
          <Row
            title="Get a free key"
            action={
              <Button onClick={() => void openUrl(LOGO_KEYS).catch((e) => toastError(errorText(e)))}>Open Logo.dev</Button>
            }
          >
            Logo.dev is sent the domains your mail comes from, never addresses or emails
          </Row>
          <div className="data-row ai-key-row">
            <div>
              <strong>Paste the publishable key</strong>
            </div>
            <form
              className="ai-key-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (key.trim()) void run(() => saveLogoKey(key), 'Logos turned on');
              }}
            >
              <TextInput value={key} placeholder="pk_…" aria-label="Logo.dev publishable key" autoComplete="off" spellCheck={false} onChange={(e) => setKey(e.target.value)} />
              <Button tone="primary" icon="key-round" type="submit" disabled={busy || !key.trim()}>
                {busy ? 'Checking…' : 'Save'}
              </Button>
            </form>
          </div>
        </>
      )}
    </Group>
  );
}

function FoldersPanel({ several, onChanged }: { several: boolean; onChanged: () => void }) {
  const [rules, setRules] = useState<SmartRule[] | null>(null);
  const load = () => api.listSmartRules(true).then(setRules).catch((e) => toastError(errorText(e)));
  useEffect(() => {
    void load();
  }, []);
  const stop = async (r: SmartRule) => {
    try {
      await api.deleteSmartRule(r.folderId);
      toast(`Claude won't file new mail into ${r.name.slice(r.name.lastIndexOf('/') + 1)}${several ? ` in ${r.account}` : ''} any more`);
      await load();
      onChanged();
    } catch (e) {
      toastError(errorText(e));
    }
  };
  const groups = [
    { title: 'Folders', hint: 'Filled as mail arrives', rules: rules?.filter((r) => !r.isJunk) ?? [] },
    { title: 'Junk', hint: 'Skips your inbox', rules: rules?.filter((r) => r.isJunk) ?? [] },
  ];
  return (
    <>
      {groups.map((g) => (
        <Group key={g.title} title={g.title} hint={g.hint}>
            {rules !== null && g.rules.length === 0 && (
              <Row title="None yet">
                {g.title === 'Junk'
                  ? 'Open an email and choose Discard emails like this'
                  : 'Ask Claude: “make a folder for my flights”'}
              </Row>
            )}
            {g.rules.map((r) => (
              <Row
                key={r.id}
                title={<FolderPath name={r.name} />}
                action={
                  <Button tone="ghost" onClick={() => stop(r)}>
                    Stop filing
                  </Button>
                }
              >
                {r.description}
                {several && <small className="rule-account">{r.account}</small>}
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
  onPicture,
}: {
  accounts: AccountInfo[];
  onDisconnect: (account: AccountInfo) => void;
  onAdd: () => void;
  onSignIn: (account: AccountInfo) => void;
  onPicture: () => void;
}) {
  const [leaving, setLeaving] = useState<AccountInfo | null>(null);
  return (
    <>
      <Group>
        {accounts.map((a) => (
          <div className="data-row" key={a.email}>
            <div className="account-row">
              <AccountPicture account={a} size={32} onChanged={onPicture} />
              <div>
                <strong>{a.email}</strong>
                <p>{a.needs_sign_in ? 'Signed out' : PROVIDER_NAME[a.provider]}</p>
              </div>
            </div>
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
          </div>
        ))}
      </Group>
      <div className="settings-add">
        <Button icon="plus" onClick={onAdd}>
          Add account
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
        This removes the account and its saved chats from this Mac. Your mail in {leaving && PROVIDER_NAME[leaving.provider]} stays.
      </Confirm>
    </>
  );
}
