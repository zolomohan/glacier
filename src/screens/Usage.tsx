import { useEffect, useState } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Button, Segmented } from '../components/ui';
import { api, errorText, modelName, type UsageFeature, type UsageReport } from '../lib/api';
import { toastError } from '../lib/toasts';
import { byDay, dollars, tickLabel, ticks, total, totalsBy, type Total } from '../lib/usage';
import { Group, Row } from './Settings';

const CONSOLE = 'https://platform.claude.com/spending/billing';
const PERIODS = ['7', '30', '90'] as const;
type Period = (typeof PERIODS)[number];

const FEATURES: Record<UsageFeature, string> = {
  chat: 'Chat',
  sorting: 'Sorting new mail',
  folders: 'Filing into folders',
  subjects: 'Simplifying subjects',
};

const count = (n: number) => n.toLocaleString('en-US');
const compact = (n: number) => n.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const plural = (n: number, one: string) => `${count(n)} ${one}${n === 1 ? '' : 's'}`;
const shortDay = (d: Date) => d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
/** What a row or a day used, in words. */
const spent = (t: Total) => `${plural(t.requests, 'request')} · ${compact(t.input + t.output)} tokens`;

/** What pgeon has used of Claude, and about what it cost. */
export function UsagePanel() {
  const [period, setPeriod] = useState<Period>('30');
  // The period goes with the report, so the last one stays up while the next loads.
  const [shown, setShown] = useState<{ report: UsageReport; days: number } | null>(null);

  useEffect(() => {
    let gone = false;
    const days = Number(period);
    api
      .aiUsage(days)
      .then((report) => !gone && setShown({ report, days }))
      .catch((e) => !gone && toastError(errorText(e)));
    return () => {
      gone = true;
    };
  }, [period]);

  if (!shown) return null;
  const { report, days } = shown;
  if (report.since === null) {
    return (
      <Group>
        <Row title="Nothing counted yet">Each request pgeon makes to Claude will show up here, with about what it cost</Row>
      </Group>
    );
  }

  const all = total(report.rows);
  const features = totalsBy(report.rows, 'feature');
  const models = totalsBy(report.rows, 'model');
  return (
    <>
      <div className="usage-period">
        <Segmented value={period} onChange={setPeriod} options={PERIODS.map((p) => ({ value: p, label: `${p} days` }))} />
      </div>

      <div className="settings-card usage-summary">
        <Stat label="Estimated cost" value={dollars(all.cost)} />
        <Stat label="Requests" value={count(all.requests)} />
        <Stat label="Tokens read" value={compact(all.input)} note={all.input > 0 ? `${Math.round((all.cached / all.input) * 100)}% from cache` : undefined} />
        <Stat label="Tokens written" value={compact(all.output)} />
      </div>

      <Group title="Cost per day">
        <CostChart days={byDay(report.rows, days)} />
      </Group>

      {features.length > 0 && (
        <Group title="By task">
          {features.map((f) => (
            <Row key={f.key} title={FEATURES[f.key] ?? f.key} action={<span className="usage-cost">{dollars(f.cost)}</span>}>
              {spent(f)}
            </Row>
          ))}
        </Group>
      )}

      {models.length > 0 && (
        <Group title="By model">
          {models.map((m) => (
            <Row
              key={m.key}
              title={modelName(m.key)}
              action={<span className="usage-cost">{m.unpriced === m.requests ? 'Price unknown' : dollars(m.cost)}</span>}
            >
              {spent(m)}
            </Row>
          ))}
        </Group>
      )}

      <Group>
        <Row
          title="These costs are estimates"
          action={<Button onClick={() => void openUrl(CONSOLE).catch((e) => toastError(errorText(e)))}>Open Console</Button>}
        >
          Worked out from Anthropic's list prices, for requests pgeon made on this Mac since {shortDay(new Date(report.since))}. Your
          Anthropic Console has the exact bill.
          {all.unpriced > 0 && ` ${plural(all.unpriced, 'request')} had no known price and aren't in the cost.`}
        </Row>
      </Group>
    </>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{value}</strong>
      {note && <small>{note}</small>}
    </div>
  );
}

/** A column a day. Pointing at one, or tabbing to it, says what it holds. */
function CostChart({ days }: { days: (Total & { date: Date })[] }) {
  const [at, setAt] = useState<number | null>(null);
  const steps = ticks(Math.max(...days.map((d) => d.cost)));
  const top = steps[steps.length - 1];
  const seen = at === null ? null : days[at];
  const middle = Math.floor((days.length - 1) / 2);
  return (
    <div className="usage-chart">
      <div className="usage-plot" onPointerLeave={() => setAt(null)}>
        {steps.map((s) => (
          <div key={s} className="usage-line" style={{ bottom: `${(s / top) * 100}%` }}>
            <span>{tickLabel(s, steps[1])}</span>
          </div>
        ))}
        <div className="usage-bars">
          {days.map((d, i) => (
            <button
              key={d.date.getTime()}
              aria-label={`${shortDay(d.date)}: ${dollars(d.cost)}, ${spent(d)}`}
              onPointerEnter={() => setAt(i)}
              onFocus={() => setAt(i)}
              onBlur={() => setAt(null)}
            >
              <i style={{ height: `${(d.cost / top) * 100}%`, minHeight: d.cost > 0 ? 2 : 0 }} />
            </button>
          ))}
        </div>
        {seen && at !== null && (
          <div className="usage-tip" style={{ left: `clamp(80px, ${((at + 0.5) / days.length) * 100}%, calc(100% - 80px))` }}>
            <strong>{dollars(seen.cost)}</strong>
            <span>{seen.date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}</span>
            <span>{seen.requests > 0 ? spent(seen) : 'Not used'}</span>
          </div>
        )}
      </div>
      <div className="usage-days">
        <span>{shortDay(days[0].date)}</span>
        <span>{shortDay(days[middle].date)}</span>
        <span>Today</span>
      </div>
    </div>
  );
}
