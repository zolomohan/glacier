import { useState, type FormEvent } from 'react';
import { MenuAt, MenuList, type MenuEntry } from './Popover';
import { Button, Confirm, Field, TextArea, TextInput } from './ui';
import { api, errorText, isBuiltIn, type Folder, type SmartRule } from '../lib/api';
import { folderLabel } from '../lib/folders';
import { toast, toastError } from '../lib/toasts';

/** A right click on a folder: where it was, and on which. */
export interface FolderPress {
  x: number;
  y: number;
  folder: Folder;
}

type Step = 'menu' | 'rename' | 'add' | 'describe' | 'remove' | 'read';

const leafOf = (name: string) => name.slice(name.lastIndexOf('/') + 1);

/**
 * What can be done to a folder in the sidebar. A folder that's in several
 * accounts is changed in each of them.
 */
export function FolderMenu({
  press: { x, y, folder },
  folders,
  rules,
  onClose,
  onOpen,
  onAsk,
  onChanged,
  onRemoved,
}: {
  press: FolderPress;
  folders: Folder[];
  rules: SmartRule[];
  onClose: () => void;
  onOpen: () => void;
  onAsk: () => void;
  /** Something about the folder or its mail is different now. */
  onChanged: () => void;
  /** These folders are gone from the sidebar. */
  onRemoved: (gone: Folder[]) => void;
}) {
  const [step, setStep] = useState<Step>('menu');
  const leaf = leafOf(folder.name);
  const mine = rules.filter((r) => folder.ids.includes(r.folderId));
  const fixed = isBuiltIn(folder.name);
  const tree = folders.filter((f) => f.name === folder.name || f.name.startsWith(`${folder.name}/`));

  // A folder's own count leaves its subfolders out, and marking it doesn't.
  const unread = tree.reduce((n, f) => n + f.unread_count, 0);
  const unreadBelow = unread > folder.unread_count;
  const markRead = () => run(api.markFolderRead, folder.ids, `Marked ${leaf} read`);

  /** Runs one change in every account the folder is in, then shows what's
   *  true now, even if some of them refused. */
  const run = async (what: (id: number) => Promise<unknown>, ids: number[], done: string) => {
    onClose();
    const failed: string[] = [];
    for (const id of ids) await what(id).catch((e) => failed.push(errorText(e)));
    onChanged();
    if (failed.length === 0) toast(done);
    else toastError(ids.length > 1 ? `Failed in ${failed.length} of ${ids.length} accounts: ${failed[0]}` : failed[0]);
    return failed.length === 0;
  };

  if (step === 'read') {
    return (
      <Confirm
        open
        title={`Mark everything in ${folderLabel(folder.name)} as read?`}
        confirmLabel="Mark as read"
        icon="mail-open"
        tone="primary"
        onCancel={onClose}
        onConfirm={() => void markRead()}
      >
        This includes the unread emails in its subfolders.
      </Confirm>
    );
  }

  if (step === 'remove') {
    return (
      <Confirm
        open
        title={`Remove ${folderLabel(folder.name)}?`}
        confirmLabel="Remove"
        onCancel={onClose}
        onConfirm={async () => {
          if (await run(api.removeFolder, folder.ids, `Removed ${leaf} from the sidebar`)) onRemoved(tree);
        }}
      >
        {tree.length > 1 ? 'It leaves the sidebar with its subfolders' : 'It leaves the sidebar'}, and Claude stops filing mail into it. Your mailbox keeps the
        folder and its emails.
      </Confirm>
    );
  }

  if (step === 'rename' || step === 'add') {
    const renaming = step === 'rename';
    return (
      <MenuAt x={x} y={y} width={260} label={renaming ? 'Rename folder' : 'New subfolder'} onClose={onClose}>
        <NameForm
          label={renaming ? 'Rename folder' : `New folder in ${leaf}`}
          value={renaming ? leaf : ''}
          action={renaming ? 'Rename' : 'Create'}
          onSave={(name) => {
            if (renaming && name === leaf) return onClose();
            void run(
              (id) => (renaming ? api.renameFolder(id, name) : api.addSubfolder(id, name)),
              folder.ids,
              renaming ? `Renamed ${leaf} to ${name}` : `Created ${name} in ${leaf}`,
            );
          }}
        />
      </MenuAt>
    );
  }

  if (step === 'describe') {
    return (
      <MenuAt x={x} y={y} width={300} label="What goes in this folder" onClose={onClose}>
        <DescribeForm
          rules={mine}
          onSave={(texts) =>
            void run(
              (id) => api.describeFolder(id, texts.length > 1 ? texts[mine.findIndex((r) => r.folderId === id)] : texts[0]),
              mine.length > 0 ? mine.map((r) => r.folderId) : folder.ids,
              `Claude will file new mail into ${leaf}`,
            )
          }
        />
      </MenuAt>
    );
  }

  const entries: (MenuEntry | false)[] = [
    { id: 'open', label: 'Open', icon: 'folder-open', run: onOpen },
    { id: 'ask', label: 'Ask Claude', icon: 'sparkles', run: onAsk },
    unread > 0 && {
      id: 'read',
      label: unreadBelow ? 'Mark all as read…' : 'Mark all as read',
      icon: 'mail-open',
      run: () => (unreadBelow ? setStep('read') : void markRead()),
    },
    !fixed && { id: 'rename', label: 'Rename…', icon: 'pencil', separated: true, run: () => setStep('rename') },
    !fixed && { id: 'add', label: 'New subfolder…', icon: 'folder-plus', run: () => setStep('add') },
    !fixed && {
      id: 'describe',
      label: mine.length > 0 ? 'Edit what goes here…' : 'Make it a smart folder…',
      icon: 'wand-2',
      separated: true,
      run: () => setStep('describe'),
    },
    mine.length > 0 && {
      id: 'stop',
      label: 'Stop filing here',
      icon: 'ban',
      separated: fixed,
      run: () => void run(api.deleteSmartRule, mine.map((r) => r.folderId), `Claude won't file new mail into ${leaf} any more`),
    },
    !fixed && { id: 'remove', label: 'Remove…', icon: 'trash-2', danger: true, separated: true, run: () => setStep('remove') },
  ];

  return (
    <MenuAt x={x} y={y} width={236} label={`${leaf} actions`} onClose={onClose}>
      <MenuList
        entries={entries.filter((e) => e !== false)}
        // Choosing a row that asks for more leaves this open on its next step.
        onDone={() => {}}
        onChoose={(e) => {
          if (!['rename', 'add', 'describe', 'remove'].includes(e.id) && !(e.id === 'read' && unreadBelow)) onClose();
          e.run();
        }}
      />
    </MenuAt>
  );
}

function NameForm({ label, value, action, onSave }: { label: string; value: string; action: string; onSave: (name: string) => void }) {
  const [name, setName] = useState(value);
  const clean = name.trim().replace(/\s+/g, ' ');
  const problem = clean.includes('/') ? "A name can't have a slash in it" : null;
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (clean && !problem) onSave(clean);
  };
  return (
    <form className="folder-form" onSubmit={save}>
      <Field label={label} error={problem}>
        <TextInput autoFocus value={name} onFocus={(e) => e.target.select()} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" tone="primary" disabled={!clean || !!problem}>
        {action}
      </Button>
    </form>
  );
}

/** What Claude files here: said once, or once for each account when they
 *  don't say the same. */
function DescribeForm({ rules, onSave }: { rules: SmartRule[]; onSave: (texts: string[]) => void }) {
  const [texts, setTexts] = useState(() => {
    const said = rules.map((r) => r.description);
    return new Set(said).size > 1 ? said : [said[0] ?? ''];
  });
  const ready = texts.every((t) => t.trim());
  return (
    <form
      className="folder-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSave(texts.map((t) => t.trim()));
      }}
    >
      {texts.map((text, i) => (
        <Field key={i} label={texts.length > 1 ? `What goes here from ${rules[i].account}` : 'What should Claude file here?'}>
          <TextArea
            autoFocus={i === 0}
            value={text}
            placeholder="Flight bookings and boarding passes"
            onChange={(e) => setTexts(texts.map((t, j) => (j === i ? e.target.value : t)))}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }}
          />
        </Field>
      ))}
      <Button type="submit" size="sm" tone="primary" disabled={!ready}>
        Save
      </Button>
    </form>
  );
}
