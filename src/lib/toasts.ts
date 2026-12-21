import { useSyncExternalStore } from 'react';

/** A line at the foot of the window: something done, or something wrong. */
export interface Toast {
  id: number;
  tone: 'ok' | 'error' | 'busy';
  message: string;
  action?: { label: string; run: () => void };
}

let toasts: Toast[] = [];
let next = 1;
const subscribers = new Set<() => void>();
const emit = () => subscribers.forEach((f) => f());

export function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function toast(message: string, opts: { tone?: Toast['tone']; action?: Toast['action']; ms?: number } = {}) {
  const id = next++;
  toasts = [...toasts.slice(-3), { id, tone: opts.tone ?? 'ok', message, action: opts.action }];
  emit();
  if (opts.tone !== 'busy') window.setTimeout(() => dismissToast(id), opts.ms ?? (opts.action ? 6000 : 3600));
  return id;
}

export const toastError = (message: string) => toast(message, { tone: 'error', ms: 6000 });

export function useToasts(): Toast[] {
  return useSyncExternalStore(
    (f) => {
      subscribers.add(f);
      return () => subscribers.delete(f);
    },
    () => toasts,
  );
}
