import { ReactNode, useEffect, useState } from "react";
import { ChevronLeft, Globe } from "lucide-react";
import {
  api,
  MessageBody,
  MessageSummary,
  reasonKey,
  reasonLabel,
  relativeTime,
} from "@/lib/api";
import { rowClass } from "@/lib/rows";
import { SenderAvatar } from "@/components/SenderAvatar";
import { MessageReader } from "@/components/MessageReader";
import { PaneHeader, PaneHeaderShell } from "@/components/PaneHeader";
import { SectionCaption } from "@/components/SectionCaption";
import { MessageListSkeleton } from "@/components/ListSkeleton";
import { toast } from "glaceui";

/**
 * One correspondent, and everything they've sent.
 *
 * Used by both Gatekeeper and Blocked. The question is identical in each — who
 * is this, and what have they actually been sending me? — so the only thing
 * that differs is the actions on offer.
 */
export function SenderDetail({
  name,
  email,
  domain,
  wholeDomain = false,
  meta,
  actions,
  footnote,
}: {
  name: string | null;
  email: string;
  domain: string;
  /** Gathers every sender under the domain rather than this address alone. */
  wholeDomain?: boolean;
  meta?: ReactNode;
  actions?: ReactNode;
  footnote?: ReactNode;
}) {
  const [messages, setMessages] = useState<MessageSummary[] | null>(null);
  const [open, setOpen] = useState<MessageSummary | null>(null);
  const [body, setBody] = useState<MessageBody | null>(null);

  const target = wholeDomain ? domain : email;

  useEffect(() => {
    setMessages(null);
    setOpen(null);
    api
      .listMessagesFrom(target, wholeDomain)
      .then(setMessages)
      .catch((e) => toast.error(String(e)));
  }, [target, wholeDomain]);

  /**
   * A domain's mail, split by who sent it — busiest first, matching how the
   * queue orders senders. Null for a single sender, where there is one group
   * and a heading would only repeat the pane's own title.
   */
  const groups = (() => {
    if (!wholeDomain || !messages) return null;
    const by = new Map<string, MessageSummary[]>();
    for (const m of messages) {
      const list = by.get(m.sender_email);
      if (list) list.push(m);
      else by.set(m.sender_email, [m]);
    }
    return [...by.entries()].sort((a, b) => b[1].length - a[1].length);
  })();

  async function read(m: MessageSummary) {
    setOpen(m);
    setBody(null);
    try {
      setBody(await api.getMessageBody(m.gmail_message_id));
    } catch (e) {
      setBody({ html: null, text: String(e) });
    }
  }

  if (open) {
    return (
      <div className="flex h-full flex-col">
        <PaneHeaderShell className="px-3">
          <button
            onClick={() => setOpen(null)}
            className="text-muted-foreground hover:bg-secondary hover:text-foreground flex h-8 items-center gap-1 rounded-lg px-2 text-[12.5px] font-medium transition-colors"
          >
            <ChevronLeft className="size-4" />
            Back
          </button>
        </PaneHeaderShell>
        <div className="min-h-0 flex-1">
          <MessageReader
            message={open}
            body={body}
            chromeless
            onArchive={() => {}}
            onTrash={() => {}}
            onSpam={() => {}}
            onBlock={() => {}}
            onStar={() => {}}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Identity in the header, everything else under it. The actions differ
          per screen — four buttons on the queue, two on a rule — and while they
          lived in the header the detail pane's divider sat at a different height
          on every screen, and never on the same line as the other two panes. */}
      <PaneHeader
        leading={
          wholeDomain ? (
            <div className="bg-secondary text-muted-foreground grid size-8 place-items-center rounded-lg">
              <Globe className="size-4" strokeWidth={1.9} />
            </div>
          ) : (
            <SenderAvatar name={name} email={email} domain={domain} size="md" />
          )
        }
        title={wholeDomain ? `@${domain}` : (name ?? email)}
        // Only when it adds something: a sender with no display name is already
        // titled by their address, and printing it twice says nothing.
        subtitle={
          wholeDomain ? (
            "Everyone at this domain"
          ) : name ? (
            <span className="selectable">{email}</span>
          ) : undefined
        }
      />

      {(meta || actions || footnote) && (
        <header className="shrink-0 px-6 pt-3 pb-4">
          {meta && <div className="text-subtle text-[11.5px]">{meta}</div>}
          {actions && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {actions}
            </div>
          )}
          {footnote && (
            <p className="text-subtle pt-2 text-[11px]">{footnote}</p>
          )}
        </header>
      )}

      <div className="border-border min-h-0 flex-1 overflow-y-auto overscroll-contain border-t">
        {messages === null ? (
          <MessageListSkeleton />
        ) : messages.length === 0 ? (
          <p className="text-subtle p-6 text-[12.5px]">
            No messages from {wholeDomain ? "this domain" : "this sender"} are
            cached locally.
          </p>
        ) : groups ? (
          groups.map(([sender, theirs]) => (
            <div key={sender}>
              {/* A domain gathers several senders, and which one sent a message
                  is the thing you came here to find out. It was repeated under
                  every row; as a heading it is said once and sorts the list. */}
              <SectionCaption label={sender} count={theirs.length} />
              <MessageRows messages={theirs} onOpen={read} />
            </div>
          ))
        ) : (
          <MessageRows messages={messages} onOpen={read} />
        )}
      </div>
    </div>
  );
}

/** The message rows themselves, shared by the flat list and the grouped one. */
function MessageRows({
  messages,
  onOpen,
}: {
  messages: MessageSummary[];
  onOpen: (m: MessageSummary) => void;
}) {
  return (
    <ul className="space-y-0.5 px-2 py-1.5">
      {messages.map((m, i) => {
        // The reason belongs to the sender far more often than to the message,
        // so a run of forty messages repeated one sentence forty times. Printed
        // only where it changes, it marks the boundary that actually means
        // something — the mail from before you made a rule and the mail after.
        const changed =
          i === 0 || reasonKey(m.reason) !== reasonKey(messages[i - 1].reason);

        return (
          <li key={m.gmail_message_id} className="animate-row-in">
            <button
              onClick={() => onOpen(m)}
              // Stacked rather than in a line: this row is a subject over its
              // reason, with no avatar to sit beside.
              className={rowClass(false, "flex-col items-stretch gap-0.5")}
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="truncate text-[13px] font-medium">
                  {m.subject ?? "(no subject)"}
                </span>
                <span className="text-subtle shrink-0 text-[11px] whitespace-nowrap">
                  {relativeTime(m.received_at)}
                </span>
              </div>
              {changed && (
                <span className="text-subtle truncate text-[11px]">
                  {reasonLabel(m.reason)}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
