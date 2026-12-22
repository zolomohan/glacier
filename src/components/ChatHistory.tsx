import { useEffect, useState, type RefObject } from 'react';
import { Icon } from './Icon';
import { Popover } from './Popover';
import { Confirm } from './ui';
import { deleteChat, openChat, refreshChats, renameChat, useChat } from '../lib/chat';
import { when } from '../lib/api';

/**
 * Every saved chat, newest first: opened from the chat's title and from the
 * foot of the window. A chat can be renamed or deleted where it's listed.
 */
export function ChatHistory({
  open,
  onClose,
  anchor,
  side,
  onOpened,
}: {
  open: boolean;
  onClose: () => void;
  anchor: RefObject<HTMLElement | null>;
  side?: 'bottom-start' | 'top-end';
  /** A chat was picked: somewhere has to show it. */
  onOpened?: () => void;
}) {
  const chat = useChat();
  const busy = chat.run !== null;
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  useEffect(() => {
    if (open) void refreshChats();
    else setRenaming(null);
  }, [open]);

  const saveRename = async () => {
    const r = renaming;
    setRenaming(null);
    if (!r?.title.trim()) return;
    try {
      await renameChat(r.id, r.title);
    } catch {
      void refreshChats();
    }
  };

  return (
    <>
      <Popover open={open} onClose={onClose} anchor={anchor} side={side} width={320} label="Saved chats">
        {chat.chats.length === 0 ? (
          <p className="menu-empty">No saved chats</p>
        ) : (
          <ul className="menu history">
            {chat.chats.map((c) => (
              <li key={c.id} className={`menu-item ${c.id === chat.chatId ? 'is-current' : ''}`}>
                {renaming?.id === c.id ? (
                  <input
                    className="history-rename"
                    value={renaming.title}
                    maxLength={120}
                    autoFocus
                    aria-label="Chat name"
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) => setRenaming({ id: c.id, title: e.target.value })}
                    onKeyDown={(e) => e.key === 'Enter' && void saveRename()}
                    onBlur={() => void saveRename()}
                  />
                ) : (
                  <>
                    <button
                      className="history-open"
                      disabled={busy}
                      onClick={() => {
                        onClose();
                        void openChat(c.id);
                        onOpened?.();
                      }}
                    >
                      <span className="menu-label">{c.title}</span>
                      <span className="menu-detail">{when(c.updatedAt)}</span>
                    </button>
                    <span className="history-actions">
                      <button aria-label="Rename chat" data-tip="Rename" onClick={() => setRenaming({ id: c.id, title: c.title })}>
                        <Icon name="pencil" size={14} />
                      </button>
                      <button
                        aria-label="Delete chat"
                        data-tip="Delete"
                        disabled={busy && c.id === chat.chatId}
                        onClick={() => {
                          onClose();
                          setDeleting(c.id);
                        }}
                      >
                        <Icon name="trash-2" size={14} />
                      </button>
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Popover>
      <Confirm
        open={deleting !== null}
        title="Delete this chat?"
        onCancel={() => setDeleting(null)}
        onConfirm={async () => {
          const id = deleting;
          setDeleting(null);
          if (id) await deleteChat(id);
        }}
      >
        The conversation goes for good. Anything it changed in your mail stays as it is.
      </Confirm>
    </>
  );
}
