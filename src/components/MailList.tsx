import { MessageSummary, explainReason, relativeTime } from "@/lib/api";
import { SenderAvatar } from "@/components/SenderAvatar";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * The middle column, in the shadcn Mail idiom: each message is a bordered card
 * rather than a flush row, with a two-line clamped preview and a badge strip.
 *
 * The badges in the original are decorative tags on fixture data. Ours carry
 * the trust state instead, which is the one piece of metadata this client has
 * that Gmail doesn't.
 */
export function MailList({
  messages,
  selected,
  onSelect,
}: {
  messages: MessageSummary[];
  selected: string | null;
  onSelect: (m: MessageSummary) => void;
}) {
  if (messages.length === 0) {
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center px-8 text-center text-[13px]">
        No messages here.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 p-4 pt-0">
      {messages.map((m) => {
        const isSelected = selected === m.gmail_message_id;
        return (
          <button
            key={m.gmail_message_id}
            onClick={() => onSelect(m)}
            className={cn(
              "hover:bg-accent/60 flex flex-col items-start gap-2 rounded-lg border p-3 text-left text-sm transition-all",
              isSelected && "bg-accent border-border-strong",
            )}
          >
            <div className="flex w-full flex-col gap-1">
              <div className="flex items-center gap-2">
                <SenderAvatar
                  name={m.sender_name}
                  email={m.sender_email}
                  domain={m.sender_domain}
                  size="sm"
                />
                <div className="flex items-center gap-2">
                  <span className="line-clamp-1 font-semibold">
                    {m.sender_name ?? m.sender_email}
                  </span>
                  {m.is_unread && (
                    <span className="bg-primary flex size-2 shrink-0 rounded-full" />
                  )}
                </div>
                <span
                  className={cn(
                    "ml-auto shrink-0 text-xs",
                    isSelected ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {relativeTime(m.received_at)}
                </span>
              </div>
              <div className="line-clamp-1 text-xs font-medium">
                {m.subject ?? "(no subject)"}
              </div>
            </div>

            <div className="text-muted-foreground line-clamp-2 text-xs">
              {m.snippet}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <TrustBadge message={m} />
            </div>
          </button>
        );
      })}
    </div>
  );
}

/** §10, as a badge: why this message is where it is. */
function TrustBadge({ message }: { message: MessageSummary }) {
  const reason = message.reason;
  // Settled senders get a filled chip, undecided ones an outline. Without hue
  // to lean on, the distinction has to come from the shape of the badge.
  const trusted =
    reason === "user_sent_to" ||
    reason === "sender_rule" ||
    reason === "thread_accepted" ||
    (!!reason && typeof reason === "object" && "domain_rule" in reason);

  const label =
    reason === "user_sent_to"
      ? "you wrote first"
      : reason === "seen_before"
        ? "known sender"
        : reason === "thread_accepted"
          ? "your conversation"
          : reason === "first_contact"
            ? "first contact"
            : reason === "sender_rule"
              ? "allowed"
              : reason === "own_address"
                ? "from you"
                : reason &&
                    typeof reason === "object" &&
                    "domain_rule" in reason
                  ? `@${reason.domain_rule.domain}`
                  : null;

  if (!label) return null;

  return (
    <Badge
      variant={trusted ? "secondary" : "outline"}
      className={cn(
        "text-[10.5px] font-medium",
        !trusted && "text-muted-foreground border-dashed",
      )}
      title={explainReason(reason, message.sender_email) ?? undefined}
    >
      {label}
    </Badge>
  );
}
