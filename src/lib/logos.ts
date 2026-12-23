import { useSyncExternalStore } from 'react';
import { api } from './api';

/**
 * Company logos from Logo.dev, by the sender's domain. Off until the user
 * adds their own publishable key; then the domain, never the address, is all
 * Logo.dev is told.
 *
 * The webview keeps each picture for the day Logo.dev's servers allow. Its
 * terms don't let an app save lasting copies of them, so nothing here does.
 */

let key: string | null = null;
let asked = false;
const watchers = new Set<() => void>();

/**
 * Domains whose logo didn't load, kept across restarts so they aren't asked
 * for each time. A picture doesn't say why it failed, and a first look at a
 * full list can meet the rate limit, so one failure waits minutes and only a
 * second in a row waits a week.
 */
const MISSING_KEY = 'pgeon.logos.missing';
const FIRST_WAIT = 10 * 60_000;
const LONG_WAIT = 7 * 24 * 60 * 60_000;
type Miss = { times: number; until: number };
const missing = new Map<string, Miss>(readMissing());

function readMissing(): [string, Miss][] {
  try {
    return Object.entries(JSON.parse(localStorage.getItem(MISSING_KEY) ?? '{}') as Record<string, Miss>);
  } catch {
    return [];
  }
}

function saveMissing() {
  try {
    localStorage.setItem(MISSING_KEY, JSON.stringify(Object.fromEntries(missing)));
  } catch {
    /* this visit only */
  }
}

function keep(next: string | null) {
  key = next;
  watchers.forEach((w) => w());
}

function watch(changed: () => void) {
  watchers.add(changed);
  if (!asked) {
    asked = true;
    api.logoKey().then(keep, () => (asked = false));
  }
  return () => void watchers.delete(changed);
}

/** The Logo.dev key in use, or null while there's none. */
export const useLogoKey = () => useSyncExternalStore(watch, () => key);

function watchTheme(changed: () => void) {
  const seen = new MutationObserver(changed);
  seen.observe(document.documentElement, { attributeFilter: ['data-theme'] });
  return () => seen.disconnect();
}

/** Whether the app is in its dark theme, for logos drawn to suit it. */
export const useDark = () => useSyncExternalStore(watchTheme, () => document.documentElement.dataset.theme === 'dark');

/** Mail providers, where the domain says nothing about who is writing. */
const MAILBOXES =
  /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|rocketmail|icloud|me|mac|aol|proton|protonmail|pm|gmx|zoho|zohomail|fastmail|hey|rediffmail|yandex|mail|tutanota|tuta|qq|163|126)\.(com?|net|org|me|fm|in|de|fr|ru|uk|ca|es|it|at|ch|eu|io|co\.[a-z]{2}|com\.[a-z]{2})$/;
/** Second levels that belong to a country's registry: co.uk, bank.in. */
const REGISTRY = /^(co|com|net|org|gov|ac|edu|bank|fin|ltd|plc|nic|res|gen|firm)$/;

/** The company's own domain: `mail.uber.com` is uber.com. Null for a personal mailbox. */
export function brandDomain(email: string): string | null {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase().trim();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return null;
  const parts = domain.split('.');
  const country = parts.length > 2 && parts[parts.length - 1].length === 2 && REGISTRY.test(parts[parts.length - 2]);
  const brand = parts.slice(country ? -3 : -2).join('.');
  return MAILBOXES.test(brand) ? null : brand;
}

/** For dark, Logo.dev lightens a see-through logo that would be lost on it. */
const address = (domain: string, token: string, dark = false) =>
  `https://img.logo.dev/${domain}?token=${encodeURIComponent(token)}&size=64&retina=true&format=png&fallback=404${dark ? '&theme=dark' : ''}`;

export const isDarkLogo = (url: string) => new URL(url).searchParams.get('theme') === 'dark';

const waiting = (id: string) => (missing.get(id)?.until ?? 0) > Date.now();
const darkId = (domain: string) => `${domain} dark`;

/**
 * Where a sender's logo is, or null when they're shown by their initial. A
 * logo that won't load for dark is shown as it is in light.
 */
export function logoFor(email: string | undefined, token: string | null, dark: boolean): string | null {
  const domain = token && email ? brandDomain(email) : null;
  if (!domain || waiting(domain)) return null;
  return address(domain, token!, dark && !waiting(darkId(domain)));
}

/** A logo loaded, or didn't. */
export function logoSettled(url: string, loaded: boolean) {
  const domain = new URL(url).pathname.slice(1);
  const id = isDarkLogo(url) ? darkId(domain) : domain;
  if (loaded) {
    if (missing.delete(id)) saveMissing();
    return;
  }
  // Offline says nothing about the logo.
  if (!navigator.onLine) return;
  const times = (missing.get(id)?.times ?? 0) + 1;
  missing.set(id, { times, until: Date.now() + (times > 1 ? LONG_WAIT : FIRST_WAIT) });
  saveMissing();
}

/** Tries a key on a logo that is sure to exist, then keeps it. */
export async function saveLogoKey(given: string) {
  const token = given.trim();
  if (!token.startsWith('pk_')) throw new Error("That doesn't look like a Logo.dev publishable key. They start with pk_.");
  const img = new Image();
  img.referrerPolicy = 'no-referrer';
  img.src = address('logo.dev', token);
  await img.decode().catch(() => {
    throw new Error("Logo.dev didn't answer to that key. Check it has no domain restrictions, and that you're online.");
  });
  await api.setLogoKey(token);
  // What failed before may have been the old key's doing.
  missing.clear();
  saveMissing();
  keep(token);
}

export async function forgetLogoKey() {
  await api.setLogoKey(null);
  keep(null);
}
