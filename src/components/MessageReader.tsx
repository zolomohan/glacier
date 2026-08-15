import { Archive, ArchiveX, ShieldBan, Star, Trash2 } from "lucide-react";
import {
  MessageBody,
  MessageSummary,
  explainReason,
  relativeTime,
} from "@/lib/api";
import { EmailBody } from "@/components/EmailBody";
import { SenderAvatar } from "@/components/SenderAvatar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function MessageReader({
  message,
  body,
  chromeless,
  onArchive,
  onTrash,
  onSpam,
  onBlock,
  onStar,
}: {
  message: MessageSummary;
  body: MessageBody | null;
  /** Hides the action strip, for contexts that supply their own. */
  chromeless?: boolean;
  onArchive: () => void;
  onTrash: () => void;
  onSpam: () => void;
  onBlock: () => void;
  onStar: () => void;
}) {
  return (
    <div className="flex h-full flex-col">
      {/* Sits under the traffic lights, so it doubles as the window drag strip
          on the right-hand pane. */}
      <div
        data-tauri-drag-region
        className={cn(
          "drag flex h-11 shrink-0 items-center justify-end gap-0.5 px-3",
          chromeless && "hidden",
        )}
      >
        <Action
          icon={Star}
          label={message.is_starred ? "Unstar" : "Star"}
          onClick={onStar}
          className={cn(message.is_starred && "text-amber-500")}
        />
        <Action icon={Archive} label="Archive" onClick={onArchive} />
        <Action icon={ArchiveX} label="Mark as spam" onClick={onSpam} />
        <Action icon={ShieldBan} label="Block sender" onClick={onBlock} />
        <Action icon={Trash2} label="Delete" onClick={onTrash} destructive />
      </div>

      {/* The header is pinned and the body scrolls beneath it. HTML mail renders
          in an iframe, which cannot size itself inside an auto-height column —
          it needs a parent with a real height to fill. */}
      <div className="shrink-0 px-6 pt-1 pb-4">
        <h1 className="selectable text-[19px] leading-[1.25] font-semibold tracking-[-0.022em] text-balance">
          {message.subject ?? "(no subject)"}
        </h1>

        <div className="mt-4 flex items-center gap-3">
          <SenderAvatar
            name={message.sender_name}
            email={message.sender_email}
            domain={message.sender_domain}
            size="lg"
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13.5px] font-semibold tracking-[-0.01em]">
              {message.sender_name ?? message.sender_email}
            </div>
            <div className="text-muted-foreground selectable truncate text-[12px]">
              {message.sender_email}
            </div>
          </div>
          <span className="text-subtle shrink-0 text-[11.5px]">
            {relativeTime(message.received_at)}
          </span>
        </div>

        {/* §10: the answer to "why is this here?" belongs on the message, not
            buried in a settings screen. */}
        <p className="text-muted-foreground border-border mt-3 border-l-2 py-0.5 pl-3 text-[12px] leading-relaxed">
          {explainReason(message.reason, message.sender_email)}
        </p>
      </div>

      <div className="border-border min-h-0 flex-1 border-t">
        <EmailBody body={body} />
      </div>
    </div>
  );
}

function Action({
  icon: Icon,
  label,
  onClick,
  destructive,
  className,
}: {
  icon: typeof Archive;
  label: string;
  onClick: () => void;
  destructive?: boolean;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          onClick={onClick}
          className={cn(
            "no-drag text-muted-foreground hover:bg-secondary hover:text-foreground grid size-8 place-items-center rounded-lg transition-colors",
            destructive && "hover:text-destructive hover:bg-destructive/8",
            className,
          )}
        >
          <Icon className="size-[17px]" strokeWidth={1.9} />
          <span className="sr-only">{label}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent sideOffset={6}>{label}</TooltipContent>
    </Tooltip>
  );
}
