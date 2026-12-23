import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from './Icon';
import { MenuList, Popover } from './Popover';
import {
  addToSelection, ask, dropFromSelection, folderLabel, isAutoKey, selectionLabel, setAutoMode, setDraft, stop,
  takeReturned, toggleAutoMode, useAutoMode, useChat, type Selection,
} from '../lib/chat';
import { api, errorText, modelName, when, type AiInfo, type MessageSummary } from '../lib/api';
import { toastError } from '../lib/toasts';

const MAX_HEIGHT = 240;
/** How many emails the picker lists at a time. */
const PICK = 8;

/**
 * Where a message to Claude is written, with the two pickers under it: how
 * changes are applied, and which model answers.
 */
export function Composer({
  ai,
  onAiChanged,
  placeholder,
}: {
  ai: AiInfo | null;
  onAiChanged: () => Promise<void>;
  placeholder: string;
}) {
  const chat = useChat();
  const input = useRef<HTMLTextAreaElement>(null);
  const busy = chat.run !== null;
  const waiting = chat.pending.length > 0;
  const connected = ai?.source != null;
  const canSend = (!!chat.draft.trim() || !!chat.selection) && !busy && !waiting && connected;

  // ⇧Tab turns auto mode on and off.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!isAutoKey(e) || !(e.target === input.current || e.target === document.body)) return;
      e.preventDefault();
      toggleAutoMode();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // A question that didn't get an answer comes back to be asked again, and
  // words put in from elsewhere land here.
  useEffect(() => {
    if (chat.returned === null) return;
    const q = takeReturned();
    if (q) {
      setDraft(q);
      input.current?.focus({ preventScroll: true });
    }
  }, [chat.returned]);

  useEffect(() => {
    if (chat.selection) input.current?.focus({ preventScroll: true });
  }, [chat.selection]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [chat.draft]);

  const submit = () => {
    if (!canSend) return;
    const text = chat.draft;
    setDraft('');
    void ask(text);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onMouseDown={(e) => {
        // Anywhere in the box that isn't a control is the message.
        if (e.target instanceof Element && !e.target.closest('button, textarea')) {
          e.preventDefault();
          input.current?.focus();
        }
      }}
    >
      {chat.selection && (
        <div className="composer-attached">
          <SelectionChips selection={chat.selection} onRemove={dropFromSelection} />
        </div>
      )}
      <textarea
        ref={input}
        rows={1}
        value={chat.draft}
        aria-label="Send a message to Claude"
        placeholder={waiting ? 'Apply or decline the change first' : connected ? placeholder : 'Connect Claude in Settings to start'}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        disabled={(waiting && !busy) || !connected}
      />
      <div className="composer-row">
        <div className="composer-pickers">
          <ApplyPicker />
          {ai && connected && <ModelPicker ai={ai} onChanged={onAiChanged} />}
        </div>
        <div className="composer-actions">
          <EmailPicker disabled={!connected} />
          {busy ? (
            <button type="button" className="send is-ready" onClick={stop} aria-label="Stop" data-tip="Stop">
              <Icon name="square" size={10} strokeWidth={4} className="is-filled" />
            </button>
          ) : (
            <button type="submit" className={`send ${canSend ? 'is-ready' : ''}`} disabled={!canSend} aria-label="Send message" data-tip="Send message" data-tip-key="↵">
              <Icon name="arrow-up" size={14} strokeWidth={2.4} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

/** Whether Claude's changes wait for a yes or go straight through. */
function ApplyPicker() {
  const auto = useAutoMode();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={button}
        type="button"
        className={`picker ${open ? 'is-open' : ''}`}
        aria-expanded={open}
        aria-label={`Changes: ${auto ? 'applied automatically' : 'ask first'}`}
        data-tip={auto ? 'Changes apply without asking' : 'Nothing changes in your mail until you apply it'}
        data-tip-key="⇧Tab"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name={auto ? 'zap' : 'circle-dashed'} size={14} strokeWidth={2.2} />
        <span>{auto ? 'Apply changes' : 'Ask first'}</span>
        <Icon name="chevron-down" size={10} strokeWidth={3} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={button} width={230} label="How changes are applied">
        <MenuList
          onDone={() => setOpen(false)}
          entries={[
            { id: 'ask', label: 'Ask first', icon: 'circle-dashed', checked: !auto, run: () => setAutoMode(false) },
            { id: 'auto', label: 'Apply changes', icon: 'zap', checked: auto, run: () => setAutoMode(true) },
          ]}
        />
      </Popover>
    </>
  );
}

/** The model Claude answers with, which is also the one that sorts mail. */
function ModelPicker({ ai, onChanged }: { ai: AiInfo; onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const pick = async (model: string) => {
    try {
      await api.setAiModel(model);
      await onChanged();
    } catch (e) {
      toastError(errorText(e));
    }
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        className={`picker ${open ? 'is-open' : ''}`}
        aria-expanded={open}
        aria-label={`Model: ${modelName(ai.model)}`}
        data-tip="Answers you and sorts your mail"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="sparkles" size={14} strokeWidth={2.2} />
        <span>{modelName(ai.model)}</span>
        <Icon name="chevron-down" size={10} strokeWidth={3} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={button} width={223} label="Model">
        <MenuList
          search="Search models…"
          onDone={() => setOpen(false)}
          entries={ai.models.map((m) => ({ id: m, label: `Claude ${modelName(m)}`, checked: m === ai.model, run: () => void pick(m) }))}
        />
      </Popover>
    </>
  );
}

/** Puts an email in the message, found by searching for it. */
function EmailPicker({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<MessageSummary[] | null>(null);
  const button = useRef<HTMLButtonElement>(null);

  // ⌘⇧U, wherever the composer is.
  useEffect(() => {
    if (disabled) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'u') {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [disabled]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setFound(null);
      return;
    }
    let live = true;
    const t = window.setTimeout(async () => {
      try {
        const opts = { query: query.trim() || undefined, limit: PICK };
        const lists = await Promise.all((['important', 'archive'] as const).map((v) => api.listMessages(v, opts)));
        const unique = new Map(lists.flat().map((m) => [m.gmail_message_id, m]));
        if (live) setFound([...unique.values()].sort((a, b) => b.received_at - a.received_at).slice(0, PICK));
      } catch (e) {
        if (live) setFound([]);
        toastError(errorText(e));
      }
    }, query ? 180 : 0);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [open, query]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`round ${open ? 'is-open' : ''}`}
        disabled={disabled}
        aria-label="Add an email"
        aria-expanded={open}
        data-tip="Add an email"
        data-tip-key="⌘⇧U"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="plus" size={14} strokeWidth={2.2} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={button} side="top-start" width={360} label="Add an email">
        <MenuList
          search="Search your mail…"
          onSearch={setQuery}
          onDone={() => setOpen(false)}
          empty={found === null ? 'Looking…' : 'No emails found'}
          entries={(found ?? []).map((m) => ({
            id: m.gmail_message_id,
            icon: 'mail',
            label: `${m.sender_name || m.sender_email}: ${m.subject || '(no subject)'}`,
            detail: when(m.received_at),
            run: () =>
              addToSelection({
                emails: [{ id: m.gmail_message_id, from: m.sender_name || m.sender_email, subject: m.subject ?? '' }],
              }),
          }))}
        />
      </Popover>
    </>
  );
}

/** What a question is about: one chip for the emails, and one a folder. */
export function SelectionChips({
  selection,
  onRemove,
}: {
  selection: Selection;
  onRemove?: (what: 'emails' | { folder: string }) => void;
}) {
  const { emails, folders } = selection;
  return (
    <>
      {emails.length > 0 && (
        <Chip icon="mail" label={selectionLabel({ emails, folders: [] })} onRemove={onRemove && (() => onRemove('emails'))} />
      )}
      {folders.map((f) => (
        <Chip key={f} icon="folder" label={folderLabel(f)} onRemove={onRemove && (() => onRemove({ folder: f }))} />
      ))}
    </>
  );
}

function Chip({ icon, label, onRemove }: { icon: string; label: string; onRemove?: () => void }) {
  return (
    <span className="ask-file" title={label}>
      <Icon name={icon} size={13} />
      <span className="ask-file-name">{label}</span>
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={`Remove ${label}`}>
          <Icon name="x" size={12} strokeWidth={2.4} />
        </button>
      )}
    </span>
  );
}
