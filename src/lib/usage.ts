import type { UsageRow } from './api';

export interface Total {
  requests: number;
  input: number;
  cached: number;
  output: number;
  cost: number;
  unpriced: number;
}

export function total(rows: UsageRow[]): Total {
  const t: Total = { requests: 0, input: 0, cached: 0, output: 0, cost: 0, unpriced: 0 };
  for (const r of rows) for (const k of Object.keys(t) as (keyof Total)[]) t[k] += r[k];
  return t;
}

/** The rows added up by one of their fields, the costliest first. */
export function totalsBy<K extends 'feature' | 'model'>(rows: UsageRow[], key: K): (Total & { key: UsageRow[K] })[] {
  return [...new Set(rows.map((r) => r[key]))]
    .map((k) => ({ key: k, ...total(rows.filter((r) => r[key] === k)) }))
    .sort((a, b) => b.cost - a.cost || b.requests - a.requests);
}

/** A local day as the app's database writes it: 2026-12-23. */
export const dayKey = (d: Date) =>
  [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');

/** The last `days` days, today last, each with what it used, if anything. */
export function byDay(rows: UsageRow[], days: number): (Total & { date: Date })[] {
  return Array.from({ length: days }, (_, i) => {
    const date = new Date();
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() - (days - 1 - i));
    const key = dayKey(date);
    return { date, ...total(rows.filter((r) => r.day === key)) };
  });
}

/** Dollars to the cent. Real money too small for that says so. */
export function dollars(n: number): string {
  if (n > 0 && n < 0.01) return '<$0.01';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/** Round steps up a chart's side, from zero to at least `max`. */
export function ticks(max: number): number[] {
  if (max <= 0) return [0, 0.01];
  const rough = max / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}

/** A step's label, with as many places as telling the steps apart takes. */
export function tickLabel(n: number, step: number): string {
  const places = step >= 1 ? 0 : Math.max(2, Math.ceil(-Math.log10(step) - 1e-9));
  return '$' + n.toFixed(places);
}
