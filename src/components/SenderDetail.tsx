import { ReactNode, useEffect, useState } from "react";
import { ChevronLeft, Globe } from "lucide-react";
import {
  api,
  MessageBody,
  MessageSummary,
  explainReason,
  relativeTime,
} from "@/lib/api";
import { SenderAvatar } from "@/components/SenderAvatar";
import { MessageReader } from "@/components/MessageReader";
import { toast } from "sonner";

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
        <div
          data-tauri-drag-region
          className="drag flex h-11 shrink-0 items-center px-3"
        >
          <button
            onClick={() => setOpen(null)}
            className="no-drag text-muted-foreground hover:bg-secondary hover:text-foreground -ml-1 flex h-8 items-center gap-1 rounded-lg px-2 text-[12.5px] font-medium transition-colors"
          >
            <ChevronLeft className="size-4" />
            Back
          </button>
        </div>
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
      <div data-tauri-drag-region className="drag h-[38px] shrink-0" />

      <header className="shrink-0 px-6 pb-5">
        <div className="flex items-start gap-3.5">
          {wholeDomain ? (
            <div className="bg-secondary text-muted-foreground grid size-12 shrink-0 place-items-center rounded-xl">
              <Globe className="size-5" strokeWidth={1.9} />
            </div>
          ) : (
            <SenderAvatar name={name} email={email} domain={domain} size="xl" />
          )}

          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[17px] leading-tight font-semibold tracking-[-0.02em]">
              {wholeDomain ? `@${domain}` : (name ?? email)}
            </h1>
            {!wholeDomain && (
              <p className="text-muted-foreground selectable truncate text-[12.5px]">
                {email}
              </p>
            )}
            {meta && (
              <div className="text-subtle mt-1 text-[11.5px]">{meta}</div>
            )}
          </div>
        </div>

        {actions && (
          <div className="mt-4 flex flex-wrap items-center gap-1.5">
            {actions}
          </div>
        )}
        {footnote && <p className="text-subtle pt-2 text-[11px]">{footnote}</p>}
      </header>

      <div className="border-border min-h-0 flex-1 overflow-y-auto overscroll-contain border-t">
        {messages === null ? (
          <p className="text-subtle p-6 text-[12.5px]">Loading…</p>
        ) : messages.length === 0 ? (
          <p className="text-subtle p-6 text-[12.5px]">
            No messages from {wholeDomain ? "this domain" : "this sender"} are
            cached locally.
          </p>
        ) : (
          <ul className="pb-6">
            {messages.map((m) => (
              <li key={m.gmail_message_id}>
                <button
                  onClick={() => read(m)}
                  className="hover:bg-surface flex w-full flex-col gap-0.5 px-6 py-3 text-left transition-colors"
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-[13px] font-medium">
                      {m.subject ?? "(no subject)"}
                    </span>
                    <span className="text-subtle shrink-0 text-[11px] whitespace-nowrap">
                      {relativeTime(m.received_at)}
                    </span>
                  </div>
                  <span className="text-muted-foreground truncate text-[12px]">
                    {m.snippet}
                  </span>
                  {/* A domain gathers several senders, so name which one. */}
                  {wholeDomain && (
                    <span className="text-subtle truncate text-[11px]">
                      {m.sender_email}
                    </span>
                  )}
                  <span className="text-subtle truncate text-[11px]">
                    {explainReason(m.reason, m.sender_email)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
