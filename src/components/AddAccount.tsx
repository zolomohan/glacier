import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { AccountPicture } from './Avatar';
import { Icon } from './Icon';
import { Mark } from './Mark';
import { Button, TextInput } from './ui';
import { api, errorText, PROVIDER_NAME, type AccountInfo, type Provider } from '../lib/api';

const APPLE = 'https://account.apple.com/account/manage';

/** Which account is being added: any, or one here that must sign in again. */
export type Adding = { again?: AccountInfo };

type Step =
  | { at: 'choose' }
  | { at: 'google' }
  | { at: 'address' }
  | { at: 'password' }
  | { at: 'done'; account: AccountInfo };

/**
 * Adding an account, over the whole window: choose where the mail is, sign
 * in, and see it arrive. It is also the first thing a new user meets.
 */
export function AddAccount({
  adding,
  first,
  onClose,
  onConnected,
}: {
  adding: Adding | null;
  /** There's no account yet, so there is nothing to go back to. */
  first: boolean;
  onClose: () => void;
  onConnected: (account: AccountInfo) => void;
}) {
  return createPortal(
    <AnimatePresence>
      {adding && (
        <motion.div
          className="onboard"
          role="dialog"
          aria-modal="true"
          aria-label="Add an account"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
        >
          <Flow again={adding.again} first={first} onClose={onClose} onConnected={onConnected} />
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

function Flow({
  again,
  first,
  onClose,
  onConnected,
}: {
  again?: AccountInfo;
  first: boolean;
  onClose: () => void;
  onConnected: (account: AccountInfo) => void;
}) {
  const still = useReducedMotion();
  // Whether it began with no account; the one just added doesn't change that.
  const [welcome] = useState(first);
  const [step, setStep] = useState<Step>(
    !again ? { at: 'choose' } : again.provider === 'icloud' ? { at: 'password' } : { at: 'google' },
  );
  /** Which way the next screen comes in from. */
  const [forward, setForward] = useState(true);
  const [email, setEmail] = useState(again?.provider === 'icloud' ? again.email : '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = (to: Step, ahead = true) => {
    setForward(ahead);
    setError(null);
    setStep(to);
  };

  const done = (account: AccountInfo) => {
    setBusy(false);
    onConnected(account);
    go({ at: 'done', account });
  };

  /** The Google sign-in being waited on; an older one's answer is ignored. */
  const attempt = useRef(0);
  const google = async () => {
    const mine = ++attempt.current;
    go({ at: 'google' });
    try {
      const account = await api.connectAccount();
      // Finished in the browser just as it was called off: it is connected
      // all the same, so it's shown.
      if (mine === attempt.current) done(account);
      else onConnected(account);
    } catch (e) {
      if (mine === attempt.current) setError(errorText(e));
    }
  };
  const stopGoogle = () => {
    attempt.current++;
    void api.cancelConnect().catch(() => {});
  };

  // Signing in again to Gmail starts straight away, once.
  const started = useRef(false);
  useEffect(() => {
    if (again?.provider !== 'gmail' || started.current) return;
    started.current = true;
    void google();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const icloud = async () => {
    setBusy(true);
    setError(null);
    try {
      done(await api.connectIcloud(email, password));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const back =
    busy || step.at === 'choose' || step.at === 'done' || again
      ? null
      : () => {
          if (step.at === 'google') stopGoogle();
          go({ at: step.at === 'password' ? 'address' : 'choose' }, false);
        };
  const canClose = !busy && (step.at === 'done' || !first);
  const close = () => {
    if (step.at === 'google') stopGoogle();
    onClose();
  };

  useEffect(() => {
    // Captured, so Escape goes back here and doesn't reach what's underneath.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (back) back();
      else if (canClose) close();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  });

  const screen = () => {
    switch (step.at) {
      case 'choose':
        return (
          <>
            <Mark size={52} className="onboard-mark" />
            <h1>{welcome ? 'Welcome to pgeon' : 'Add an account'}</h1>
            <p>Where is your mail?</p>
            <div className="onboard-providers">
              <Choice provider="gmail" autoFocus onClick={() => void google()} />
              <Choice provider="icloud" onClick={() => go({ at: 'address' })} />
            </div>
          </>
        );
      case 'google':
        return (
          <>
            <Link provider="gmail" active={!error} />
            <h1>{error ? "That didn't work" : 'Continue in your browser'}</h1>
            {error ? <Problem text={error} /> : <p>Sign in with Google there. pgeon comes back when you're done.</p>}
            {error && (
              <Button tone="primary" size="lg" onClick={() => void google()}>
                Try again
              </Button>
            )}
          </>
        );
      case 'address':
        return (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (email.trim()) go({ at: 'password' });
            }}
          >
            <Logo provider="icloud" size={56} />
            <h1>What's your iCloud address?</h1>
            <TextInput
              type="email"
              value={email}
              placeholder="name@icloud.com"
              aria-label="iCloud address"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setEmail(e.target.value)}
            />
            <Button type="submit" tone="primary" size="lg" block disabled={!email.trim()}>
              Continue
            </Button>
          </form>
        );
      case 'password':
        return (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (password.trim() && !busy) void icloud();
            }}
          >
            <Link provider="icloud" active={busy} />
            <h1>{again ? 'Sign in to iCloud again' : 'Make a password for pgeon'}</h1>
            <p>Apple gives each mail app a password of its own.</p>
            <ol className="onboard-steps">
              <li>
                <span>
                  <button type="button" onClick={() => void openUrl(APPLE).catch((e) => setError(errorText(e)))}>
                    Open your Apple Account
                    <Icon name="arrow-right" size={13} strokeWidth={2.4} />
                  </button>
                </span>
              </li>
              <li>
                <span>
                  Sign-In and Security <Icon name="chevron-right" size={12} strokeWidth={2.4} /> App-Specific Passwords
                </span>
              </li>
              <li>
                <span>Make one and paste it here</span>
              </li>
            </ol>
            <TextInput
              type="password"
              value={password}
              placeholder="xxxx-xxxx-xxxx-xxxx"
              aria-label={`App-specific password for ${email}`}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              onChange={(e) => setPassword(e.target.value)}
            />
            {error && <Problem text={error} />}
            <Button type="submit" tone="primary" size="lg" block disabled={busy || !password.trim()}>
              {busy ? 'Signing in…' : 'Sign in'}
            </Button>
            <small>
              <Icon name="shield-check" size={12} strokeWidth={2.2} />
              Kept in your Mac's Keychain
            </small>
          </form>
        );
      case 'done': {
        const { account } = step;
        return (
          <>
            <div className="onboard-done">
              <AccountPicture
                account={account}
                size={88}
                onChanged={(picture_url) => {
                  const next = { ...account, picture_url };
                  setStep({ at: 'done', account: next });
                }}
              />
              <motion.i
                initial={still ? false : { scale: 0 }}
                animate={{ scale: 1 }}
                transition={{ type: 'spring', stiffness: 420, damping: 18, delay: 0.2 }}
              >
                <Icon name="check" size={16} strokeWidth={3} />
              </motion.i>
            </div>
            <h1>{again ? "You're back" : "You're in"}</h1>
            <p>{account.email}</p>
            <Button tone="primary" size="lg" autoFocus onClick={onClose}>
              Open your inbox
            </Button>
          </>
        );
      }
    }
  };

  const shift = still ? 0 : forward ? 36 : -36;
  return (
    <>
      <Sky />
      <div className="titlebar-drag" data-tauri-drag-region />
      {back && (
        <button className="round is-md onboard-back" onClick={back} aria-label="Back">
          <Icon name="chevron-left" size={16} strokeWidth={2.2} />
        </button>
      )}
      {canClose && step.at !== 'done' && (
        <button className="round is-md onboard-close" onClick={close} aria-label="Close">
          <Icon name="x" size={14} strokeWidth={2.2} />
        </button>
      )}
      <AnimatePresence mode="wait" initial={false}>
        <motion.section
          key={step.at}
          className="onboard-step"
          initial={{ opacity: 0, x: shift }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: -shift, transition: { duration: 0.12 } }}
          transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
        >
          {screen()}
        </motion.section>
      </AnimatePresence>
    </>
  );
}

function Problem({ text }: { text: string }) {
  return (
    <p className="onboard-problem" role="alert">
      {text}
    </p>
  );
}

function Choice({ provider, autoFocus, onClick }: { provider: Provider; autoFocus?: boolean; onClick: () => void }) {
  return (
    <button className="onboard-choice" onClick={onClick} autoFocus={autoFocus}>
      <Logo provider={provider} size={56} />
      {PROVIDER_NAME[provider]}
    </button>
  );
}

/** pgeon and the mailbox, with something passing between them while it waits. */
function Link({ provider, active }: { provider: Provider; active: boolean }) {
  return (
    <div className={`onboard-link ${active ? 'is-active' : ''}`} aria-hidden>
      <span className="onboard-logo" style={{ width: 56, height: 56 }}>
        <Mark size={32} />
      </span>
      <i />
      <i />
      <i />
      <i />
      <Logo provider={provider} size={56} />
    </div>
  );
}

function Logo({ provider, size }: { provider: Provider; size: number }) {
  return (
    <span className="onboard-logo" style={{ width: size, height: size }} aria-hidden>
      {provider === 'gmail' ? (
        <svg width={size * 0.56} viewBox="52 42 88 66">
          <path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6" />
          <path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15" />
          <path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2" />
          <path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92" />
          <path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2" />
        </svg>
      ) : (
        <svg width={size * 0.64} viewBox="0 0 64 40">
          <defs>
            <linearGradient id="icloud-sky" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#3e9bff" />
              <stop offset="1" stopColor="#7cd0ff" />
            </linearGradient>
          </defs>
          <path
            fill="url(#icloud-sky)"
            d="M51.6 16.3C50.9 7.200 43.600 0 34.500 0 27.500 0 21.500 4.200 18.800 10.300A9.600 9.600 0 0 0 9.300 18.600 11.200 11.200 0 0 0 11.200 40H51.500A11.900 11.900 0 0 0 51.600 16.300Z"
          />
        </svg>
      )}
    </span>
  );
}

/** The ground it all stands on: the sidebar card's circles, drawn large. */
function Sky() {
  return (
    <svg className="onboard-sky" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice" fill="none" stroke="currentColor" aria-hidden>
      <path d="M0 160H1200M0 640H1200M120 0V800M360 0V800M600 0V800M840 0V800M1080 0V800" />
      <circle cx="600" cy="400" r="240" />
      <circle cx="600" cy="400" r="380" />
      <ellipse cx="240" cy="400" rx="120" ry="240" />
      <ellipse cx="960" cy="400" rx="120" ry="240" />
    </svg>
  );
}
