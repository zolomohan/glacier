import { Fragment, useRef, useState } from 'react';
import { Icon } from './Icon';
import { Popover } from './Popover';
import { Button } from './ui';
import type { Folder, SmartRule } from '../lib/api';

/**
 * Where a folder sits: "Invoices/Apple" as a folder icon, a quiet Invoices,
 * and Apple. With `onOpen`, the folders above it that exist can be opened.
 */
export function FolderPath({
  name,
  folders = [],
  onOpen,
  heading = false,
}: {
  name: string;
  folders?: Folder[];
  onOpen?: (folder: Folder) => void;
  /** Whether the folder's own name is the screen's title. */
  heading?: boolean;
}) {
  const parts = name.split('/');
  const leaf = parts[parts.length - 1];
  return (
    <span className="crumbs">
      <Icon name={parts[0] === 'Junk' ? 'ban' : 'folder'} size={14} strokeWidth={2.2} />
      {parts.slice(0, -1).map((part, i) => {
        const above = folders.find((f) => f.name === parts.slice(0, i + 1).join('/'));
        return (
          <Fragment key={i}>
            {above && onOpen ? (
              <button className="crumb" onClick={() => onOpen(above)}>
                {part}
              </button>
            ) : (
              <span className="crumb">{part}</span>
            )}
            <Icon name="chevron-right" size={11} strokeWidth={2.4} className="crumb-sep" />
          </Fragment>
        );
      })}
      {heading ? <h2>{leaf}</h2> : <span className="crumb-leaf">{leaf}</span>}
    </span>
  );
}

/** What Claude files into this folder, behind a button beside its name. */
export function RuleButton({ rules, onStop }: { rules: SmartRule[]; onStop: () => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // Accounts usually share a description, and then it's said once.
  const said = [...new Set(rules.map((r) => r.description))];
  return (
    <>
      <button
        ref={button}
        className={`round rule-button ${open ? 'is-open' : ''}`}
        aria-label="Smart folder filter"
        aria-expanded={open}
        data-tip={open ? undefined : said.join(' · ')}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="sparkles" size={13} strokeWidth={2.2} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={button} width={260} label="Smart folder filter">
        <div className="rule-card">
          <h3>Claude files here</h3>
          {said.map((d) => (
            <p key={d}>
              {d}
              {said.length > 1 && <small>{rules.filter((r) => r.description === d).map((r) => r.account).join(', ')}</small>}
            </p>
          ))}
          <Button
            size="sm"
            onClick={() => {
              setOpen(false);
              onStop();
            }}
          >
            Stop filing
          </Button>
        </div>
      </Popover>
    </>
  );
}
