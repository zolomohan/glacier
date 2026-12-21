import { useEffect, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from '../components/Icon';
import { Button, Card, CardHead, Confirm, Segmented, TextInput } from '../components/ui';
import { spring } from '../lib/motion';
import { api, errorText, JUNK_PREFIX, type AccountInfo, type AiInfo, type SmartRule } from '../lib/api';
import { toast, toastError } from '../lib/toasts';

type Section = 'claude' | 'folders' | 'account' | 'appearance';

const SECTIONS: { value: Section; label: string; icon: string; tint: string; blurb: string }[] = [
  { value: 'claude', label: 'Claude', icon: 'sparkles', tint: '#d97757', blurb: 'How Glacier talks to Claude, and which model sorts your mail.' },
  { value: 'folders', label: 'Smart folders', icon: 'folder', tint: '#4f7cff', blurb: 'Folders and Junk sections Claude keeps filling as mail arrives.' },
  { value: 'account', label: 'Account', icon: 'user-round', tint: '#3aa776', blurb: 'The Gmail account Glacier works in.' },
  { value: 'appearance', label: 'Appearance', icon: 'sun', tint: '#8e6bf2', blurb: 'Light or dark.' },
];

const MODEL_NAMES: Record<string, string> = {
  'claude-opus-5-5': 'Opus 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-haiku-5-5': 'Haiku 5.5',
};

export function Settings({
  ai,
  onAiChanged,
  account,
  onDisconnect,
  theme,
  onTheme,
  onRulesChanged,
}: {
  ai: AiInfo | null;
  onAiChanged: () => Promise<void>;
  account: AccountInfo | null;
  onDisconnect: () => void;
  theme: 'light' | 'dark';
  onTheme: (t: 'light' | 'dark') => void;
  onRulesChanged: () => void;
}) {
  const [tab, setTab] = useState<Section>('claude');
  const here = SECTIONS.find((s) => s.value === tab)!;
  return (
    <div className="screen settings-screen">
      <header className="screen-head">
        <div>
          <h1>Settings</h1>
          <p>Everything Glacier can be set to, in one place.</p>
        </div>
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          <div className="settings-nav-group">
            {SECTIONS.map((s) => (
              <button
                key={s.value}
                type="button"
                className={`settings-nav-item ${tab === s.value ? 'is-active' : ''}`}
                onClick={() => setTab(s.value)}
              >
                {tab === s.value && <motion.span layoutId="settings-nav-pill" className="settings-nav-pill" transition={spring} />}
                <span className="settings-tile" style={{ background: s.tint }}>
                  <Icon name={s.icon} size={14} strokeWidth={2.2} />
                </span>
                <span className="settings-nav-label">{s.label}</span>
              </button>
            ))}
          </div>
        </nav>
        <div className="settings-main">
          <div className="settings-main-head">
            <h2>{here.label}</h2>
            <p>{here.blurb}</p>
          </div>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={tab}
              className="settings-panel"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.16 }}
            >
              {tab === 'claude' && <ClaudePanel ai={ai} onChanged={onAiChanged} />}
              {tab === 'folders' && <FoldersPanel onChanged={onRulesChanged} />}
              {tab === 'account' && <AccountPanel account={account} onDisconnect={onDisconnect} />}
              {tab === 'appearance' && (
                <Card>
                  <CardHead title="Theme" />
                  <Segmented
                    value={theme}
                    onChange={onTheme}
                    options={[
                      { value: 'light', label: 'Light', icon: 'sun' },
                      { value: 'dark', label: 'Dark', icon: 'moon' },
                    ]}
                  />
                </Card>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </div>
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
      <Card>
        <CardHead title="Connection" hint={ai === null ? 'Checking…' : using ? `Using ${using}` : 'Not connected'} />
        <div className="data-actions">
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
        </div>
      </Card>

      <Card>
        <CardHead title="Model" hint="Sorting runs at low effort; the chat thinks harder." />
        <Segmented
          value={ai?.model ?? 'claude-opus-5-5'}
          onChange={(m) => run('check', async () => {
            await api.setAiModel(m);
            await onChanged();
          })}
          options={(ai?.models ?? Object.keys(MODEL_NAMES)).map((m) => ({ value: m, label: MODEL_NAMES[m] ?? m }))}
        />
        <div className="data-actions">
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
                        : `Sorted ${r.triaged.toLocaleString()} emails, ${r.promotions.toLocaleString()} of them promotions`,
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
        </div>
      </Card>

      <Card>
        <CardHead title="Sign in with Anthropic" hint="Recommended · no key stored in Glacier" />
        <div className="data-actions">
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
        </div>
      </Card>

      <Card>
        <CardHead title="Or use an API key" hint="Kept in the macOS Keychain" />
        <div className="data-actions">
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
        </div>
      </Card>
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
        <Card key={g.title}>
          <CardHead title={g.title} hint={g.hint} />
          <div className="data-actions">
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
          </div>
        </Card>
      ))}
    </>
  );
}

function AccountPanel({ account, onDisconnect }: { account: AccountInfo | null; onDisconnect: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <Card>
      <CardHead title="Gmail" />
      <div className="data-actions">
        <Row
          title={account?.display_name ?? account?.email ?? 'Not connected'}
          action={
            account && (
              <Button tone="danger" icon="log-out" onClick={() => setConfirm(true)}>
                Disconnect
              </Button>
            )
          }
        >
          {account?.email}
        </Row>
      </div>
      <Confirm
        open={confirm}
        title="Disconnect this account?"
        confirmLabel="Disconnect"
        icon="log-out"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          onDisconnect();
        }}
      >
        Glacier forgets this account on this Mac. Your mail in Gmail is left as it is.
      </Confirm>
    </Card>
  );
}
