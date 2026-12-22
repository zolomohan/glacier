import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Icon } from './Icon';
import { Button, TextInput } from './ui';
import { api, errorText, type AccountInfo } from '../lib/api';

const APPLE = 'https://account.apple.com/account/manage';

/**
 * Signs in to iCloud Mail. Apple gives other mail apps no sign-in page, so
 * this takes the address and an app-specific password, which the user makes
 * on Apple's site. It goes to the Keychain and is never shown again.
 */
export function ConnectIcloud({
  open,
  email: known,
  onClose,
  onConnected,
}: {
  open: boolean;
  /** Set when signing in again to an account that's already here. */
  email?: string;
  onClose: () => void;
  onConnected: (account: AccountInfo) => void;
}) {
  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className="modal-scrim is-over"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.12 }}
        >
          <SignIn known={known} onClose={onClose} onConnected={onConnected} />
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

function SignIn({ known, onClose, onConnected }: { known?: string; onClose: () => void; onConnected: (a: AccountInfo) => void }) {
  const [email, setEmail] = useState(known ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Captured, so Escape closes this and not the settings under it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy) return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      onConnected(await api.connectIcloud(email, password));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <motion.form
      className="connect"
      role="dialog"
      aria-modal="true"
      aria-label={known ? 'Sign in to iCloud again' : 'Add an iCloud account'}
      initial={{ scale: 0.98 }}
      animate={{ scale: 1 }}
      exit={{ scale: 0.98 }}
      transition={{ duration: 0.12 }}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h2>{known ? 'Sign in to iCloud again' : 'Add an iCloud account'}</h2>
      <p>
        Apple has other mail apps sign in with an app-specific password. Glacier only uses it for mail, and you can turn it
        off at any time.
      </p>
      <ol>
        <li>
          <button type="button" className="connect-link" onClick={() => void openUrl(APPLE).catch((e) => setError(errorText(e)))}>
            Open your Apple Account
          </button>{' '}
          and sign in
        </li>
        <li>Under Sign-In and Security, choose App-Specific Passwords</li>
        <li>Make one called Glacier, and paste it here</li>
      </ol>
      <label>
        iCloud address
        <TextInput
          type="email"
          value={email}
          placeholder="name@icloud.com"
          autoFocus={!known}
          readOnly={!!known}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <label>
        App-specific password
        <TextInput
          type="password"
          value={password}
          placeholder="xxxx-xxxx-xxxx-xxxx"
          autoFocus={!!known}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {error && (
        <p className="connect-error" role="alert">
          <Icon name="alert-circle" size={14} />
          {error}
        </p>
      )}
      <footer>
        <small>Kept in the macOS Keychain</small>
        <Button type="button" tone="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" tone="primary" disabled={busy || !email.trim() || !password.trim()}>
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
      </footer>
    </motion.form>
  );
}
