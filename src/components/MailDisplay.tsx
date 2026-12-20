import { useEffect, useState } from "react";
import {
  Archive,
  ArchiveX,
  MoreVertical,
  ShieldBan,
  Sparkles,
  Star,
  Trash2,
} from "lucide-react";
import {
  CATEGORY_LABEL,
  Category,
  MessageBody,
  MessageSummary,
  api,
  explainReason,
} from "@/lib/api";
import { EmailBody } from "@/components/EmailBody";
import { SenderAvatar } from "@/components/SenderAvatar";
import { PaneHeaderShell } from "@/components/PaneHeader";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "glaceui";
import { confirm } from "@/components/ConfirmDialog";
import { cn } from "@/lib/utils";

/** The right column: toolbar, header, body, reply box. */
export function MailDisplay({
  message,
  body,
  onChanged,
  onClose,
}: {
  message: MessageSummary | null;
  body: MessageBody | null;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [muted, setMuted] = useState(false);

  // A draft belongs to the message it was written under, not to the pane.
  useEffect(() => {
    setDraft("");
    setMuted(false);
  }, [message?.gmail_message_id]);

  async function run(fn: Promise<unknown>, said: string) {
    try {
      await fn;
      onClose();
      onChanged();
      toast(said);
    } catch (e) {
      toast.error(String(e));
    }
  }

  /** Moves the message to another of Claude's buckets, and offers to make it
      the rule for this sender once the user has done it twice. */
  async function move(category: Category) {
    if (!message) return;
    try {
      const r = await api.setCategory(message.gmail_message_id, category);
      onClose();
      onChanged();
      const email = message.sender_email;
      toast(`Moved to ${CATEGORY_LABEL[category]}`, {
        description: "Claude will learn from this.",
        action:
          r.times >= 2
            ? {
                label: `Always for ${email}`,
                onClick: () =>
                  void api
                    .setSenderCategory(email, category)
                    .then(() =>
                      toast(`Mail from ${email} will always go to ${CATEGORY_LABEL[category]}`),
                    )
                    .catch((e) => toast.error(String(e))),
              }
            : undefined,
      });
    } catch (e) {
      toast.error(String(e));
    }
  }

  async function send() {
    if (!message || !draft.trim()) return;
    setSending(true);
    try {
      await api.reply(message.gmail_message_id, draft);
      setDraft("");
      onChanged();
      // Worth saying out loud: replying is the one action that silently changes
      // who gets into the inbox from now on.
      toast("Reply sent", {
        description: `${message.sender_email} is now trusted`,
      });
    } catch (e) {
      toast.error(String(e));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex h-full flex-col">
      <PaneHeaderShell className="px-2">
        <div className="flex items-center gap-2">
          <ToolbarButton
            icon={Archive}
            label="Archive"
            disabled={!message}
            onClick={() =>
              message &&
              run(api.archiveMessage(message.gmail_message_id), "Archived")
            }
          />
          <ToolbarButton
            icon={ArchiveX}
            label="Move to junk"
            disabled={!message}
            onClick={() =>
              message &&
              run(api.markSpam(message.gmail_message_id), "Marked as spam")
            }
          />
          <ToolbarButton
            icon={Trash2}
            label="Move to trash"
            disabled={!message}
            onClick={() =>
              message &&
              run(api.trashMessage(message.gmail_message_id), "Moved to Trash")
            }
          />
          <Separator orientation="vertical" className="mx-1 !h-6" />
          <ToolbarButton
            icon={ShieldBan}
            label="Block sender"
            disabled={!message}
            onClick={async () => {
              if (!message) return;
              try {
                const preview = await api.previewBlock(
                  message.sender_email,
                  false,
                );
                let sweep = false;
                if (preview.in_inbox > 0) {
                  sweep = await confirm({
                    title: `Also remove ${preview.in_inbox.toLocaleString()} message${
                      preview.in_inbox === 1 ? "" : "s"
                    } already in your inbox?`,
                    description:
                      "Blocking always stops future mail. These were delivered " +
                      "before the block, so they stay unless you say otherwise.",
                    confirmLabel: "Remove them",
                    cancelLabel: "Leave them",
                    destructive: true,
                  });
                }
                await run(
                  api.blockSender(message.sender_email, sweep),
                  `Blocked ${message.sender_email}`,
                );
              } catch (e) {
                toast.error(String(e));
              }
            }}
          />
          <ToolbarButton
            icon={Star}
            label={message?.is_starred ? "Unstar" : "Star"}
            disabled={!message}
            className={cn(message?.is_starred && "text-amber-500")}
            onClick={async () => {
              if (!message) return;
              await api.setStarred(
                message.gmail_message_id,
                !message.is_starred,
              );
              onChanged();
            }}
          />
        </div>

        <div className="ml-auto">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" disabled={!message}>
                <MoreVertical className="size-4" />
                <span className="sr-only">More</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={!message}
                onClick={() =>
                  message &&
                  api.setRead(message.gmail_message_id, false).then(onChanged)
                }
              >
                Mark as unread
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!message}
                onClick={() =>
                  message &&
                  api.allowDomain(message.sender_email).then(onChanged)
                }
              >
                Trust everyone at @{message?.sender_domain}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </PaneHeaderShell>

      {message ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-start p-4">
            <div className="flex items-start gap-4 text-sm">
              <SenderAvatar
                name={message.sender_name}
                email={message.sender_email}
                domain={message.sender_domain}
                size="lg"
              />
              <div className="grid gap-1">
                <div className="font-semibold">
                  {message.sender_name ?? message.sender_email}
                </div>
                <div className="line-clamp-1 text-xs">
                  {message.subject ?? "(no subject)"}
                </div>
                <div className="line-clamp-1 text-xs">
                  <span className="font-medium">Reply-To:</span>{" "}
                  <span className="selectable">{message.sender_email}</span>
                </div>
                {/* §10 travels with the message rather than living in settings. */}
                <div className="text-muted-foreground line-clamp-1 text-xs">
                  {explainReason(message.reason, message.sender_email)}
                </div>
                <ClaudeLine message={message} onMove={move} />
              </div>
            </div>
            <div className="text-muted-foreground ml-auto shrink-0 text-xs">
              {new Date(message.received_at).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </div>
          </div>
          <Separator />

          {/* HTML mail scrolls inside its own frame, so this wrapper must not
              wrap it in a second scroll container. */}
          <div className="min-h-0 flex-1 overflow-hidden">
            <EmailBody body={body} />
          </div>

          <Separator className="mt-auto" />
          <div className="p-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <div className="grid gap-4">
                <Textarea
                  className="p-4"
                  placeholder={`Reply ${message.sender_name ?? message.sender_email}...`}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="flex items-center">
                  <label className="text-muted-foreground flex items-center gap-2 text-xs font-normal">
                    <Switch checked={muted} onCheckedChange={setMuted} />
                    Mute this thread
                  </label>
                  <Button
                    type="submit"
                    size="sm"
                    className="ml-auto"
                    disabled={sending || !draft.trim()}
                  >
                    {sending ? "Sending…" : "Send"}
                  </Button>
                </div>
              </div>
            </form>
          </div>
        </div>
      ) : (
        <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-sm">
          No message selected
        </div>
      )}
    </div>
  );
}

function ToolbarButton({
  icon: Icon,
  label,
  disabled,
  onClick,
  className,
}: {
  icon: typeof Archive;
  label: string;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          disabled={disabled}
          onClick={onClick}
          className={className}
        >
          <Icon className="size-4" />
          <span className="sr-only">{label}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Where Claude put this message and why, with the two other places it could
 * go. Moving it is how Claude learns.
 */
function ClaudeLine({
  message,
  onMove,
}: {
  message: MessageSummary;
  onMove: (c: Category) => void;
}) {
  const current: Category = message.ai_category ?? "important";
  const others = (["important", "everyday", "promotion"] as Category[]).filter(
    (c) => c !== current,
  );
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
      <span className="bg-primary/15 text-primary inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium">
        <Sparkles className="size-3" />
        {message.ai_category ? CATEGORY_LABEL[current] : "Not sorted yet"}
      </span>
      {message.ai_reason && (
        <span className="text-muted-foreground line-clamp-1">{message.ai_reason}</span>
      )}
      {others.map((c) => (
        <button
          key={c}
          onClick={() => onMove(c)}
          className="text-muted-foreground hover:text-foreground hover:bg-foreground/5 rounded-full px-2 py-0.5 transition-colors"
        >
          Move to {CATEGORY_LABEL[c]}
        </button>
      ))}
    </div>
  );
}
