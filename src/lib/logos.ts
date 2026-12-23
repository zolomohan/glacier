import { useSyncExternalStore } from 'react';
import { api } from './api';

/**
 * Company logos from Logo.dev, by the sender's domain. Off until the user
 * adds their own publishable key; then the domain, never the address, is all
 * Logo.dev is told. The webview caches the pictures.
 */

let key: string | null = null;
let asked = false;
const watchers = new Set<() => void>();
/** Addresses with no logo, so a row that scrolls back doesn't ask again. */
const missing = new Set<string>();

function keep(next: string | null) {
  key = next;
  missing.clear();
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

const address = (domain: string, token: string) =>
  `https://img.logo.dev/${domain}?token=${encodeURIComponent(token)}&size=64&retina=true&format=png&fallback=404`;

/** Where a sender's logo is, or null when they're shown by their initial. */
export function logoFor(email: string | undefined, token: string | null): string | null {
  const domain = token && email ? brandDomain(email) : null;
  const url = domain && address(domain, token!);
  return url && !missing.has(url) ? url : null;
}

export const noLogo = (url: string) => void missing.add(url);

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
  keep(token);
}

export async function forgetLogoKey() {
  await api.setLogoKey(null);
  keep(null);
}
