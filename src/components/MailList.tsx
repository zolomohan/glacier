import { Loader2 } from "lucide-react";

import { MessageSummary, relativeTime } from "@/lib/api";
import { MailListSkeleton } from "@/components/ListSkeleton";
import { SenderAvatar } from "@/components/SenderAvatar";
import { cn } from "@/lib/utils";
import { rowClass } from "@/lib/rows";

/**
 * The middle column: one flush row per message, divided by hairlines — the same
 * list idiom as the queue and the folders, so moving between screens doesn't
 * change what a list looks like. Cards gave every message a frame and a shadow
 * budget it hadn't earned.
 *
 * Sender and subject, and nothing else of the mail. A preview line is the
 * sender writing copy for your list; who wrote and what they called it is what
 * you actually choose on.
 *
 * Not the trust state either, though it is the one piece of metadata this
 * client has that Gmail doesn't. Why a message reached the inbox is a question
 * you ask about one message, and it was answering it forty times down a column
 * nobody was reading — "known sender" set under mail you already recognise is a
 * label on the obvious. The reading pane still says it, on the message it is
 * about; see MessageReader and MailDisplay.
 */
export function MailList({
  messages,
  selected,
  onSelect,
  loadingMore = false,
}: {
  /** Null while the first fetch for this screen is in flight. */
  messages: MessageSummary[] | null;
  selected: string | null;
  onSelect: (m: MessageSummary) => void;
  /** A further page is on its way in; see the scroll handler in App. */
  loadingMore?: boolean;
}) {
  if (messages === null) return <MailListSkeleton />;

  if (messages.length === 0) {
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center px-8 text-center text-[13px]">
        No messages here.
      </div>
    );
  }

  return (
    <ul className="space-y-0.5 px-2 py-1.5">
      {messages.map((m) => {
        const isSelected = selected === m.gmail_message_id;
        return (
          <li key={m.gmail_message_id} className="animate-row-in">
            <button
              onClick={() => onSelect(m)}
              className={rowClass(isSelected)}
            >
              <SenderAvatar
                name={m.sender_name}
                email={m.sender_email}
                domain={m.sender_domain}
                size="sm"
              />

              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="truncate text-[13.5px] leading-tight font-semibold">
                    {m.sender_name ?? m.sender_email}
                  </span>
                  {m.is_unread && (
                    <span className="bg-primary animate-pop-in size-2 shrink-0 self-center rounded-full" />
                  )}
                  <span
                    className={cn(
                      "ml-auto shrink-0 text-[11.5px] whitespace-nowrap",
                      isSelected ? "text-muted-foreground" : "text-subtle",
                    )}
                  >
                    {relativeTime(m.received_at)}
                  </span>
                </div>

                <div
                  className={cn(
                    "mt-1 truncate text-[12.5px] leading-snug",
                    m.is_unread ? "font-medium" : "text-muted-foreground",
                  )}
                >
                  {m.subject ?? "(no subject)"}
                </div>
                {/* Claude's one line on why this is here, once it has looked. */}
                {m.ai_reason && (
                  <div className="text-subtle mt-0.5 truncate text-[11.5px] leading-snug">
                    {m.ai_reason}
                  </div>
                )}
              </div>
            </button>
          </li>
        );
      })}
      {loadingMore && (
        <li className="text-subtle flex items-center justify-center gap-2 py-4 text-[12px]">
          <Loader2 className="size-3.5 animate-spin" />
          Loading more
        </li>
      )}
    </ul>
  );
}
