import { useState } from "react";
import { FolderOpen, X } from "lucide-react";
import { Folder, SenderSummary, relativeTime } from "@/lib/api";
import { SenderAvatar } from "@/components/SenderAvatar";
import { SenderListSkeleton } from "@/components/ListSkeleton";
import { SenderDetail } from "@/components/SenderDetail";
import { PaneHeader } from "@/components/PaneHeader";
import { applyDecision } from "@/lib/decisions";
import { cn } from "@/lib/utils";

/**
 * A folder's contents, one row per sender rather than per message.
 *
 * Grouped for the same reason the Gatekeeper queue is: a folder exists because
 * a rule sends someone's mail there, so what fills it is a handful of
 * correspondents sending hundreds of near-identical messages. A flat list of
 * every receipt is a list you scroll past; a list of who is sending them is one
 * you can read.
 */
export function FolderSenderList({
  folder,
  senders,
  selected,
  onSelect,
}: {
  folder: Folder;
  /** Null while the first fetch for this folder is in flight. */
  senders: SenderSummary[] | null;
  selected: string | null;
  onSelect: (s: SenderSummary) => void;
}) {
  if (senders === null) {
    return (
      <div className="flex h-full flex-col">
        <PaneHeader title={folder.name} />
        <SenderListSkeleton />
      </div>
    );
  }

  const total = senders.reduce((n, s) => n + s.message_count, 0);
  const unread = senders.reduce((n, s) => n + s.unread_count, 0);

  return (
    <div className="flex h-full flex-col">
      <PaneHeader
        title={folder.name}
        subtitle={
          senders.length === 0 ? (
            "Empty"
          ) : (
            <>
              <span className="tnum">{senders.length}</span>{" "}
              {senders.length === 1 ? "sender" : "senders"} ·{" "}
              <span className="tnum">{total.toLocaleString()}</span>{" "}
              {total === 1 ? "message" : "messages"}
              {unread > 0 && (
                <>
                  {" · "}
                  <span className="tnum">{unread.toLocaleString()}</span> unread
                </>
              )}
            </>
          )
        }
      />

      {senders.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
          <div className="bg-accent grid size-12 place-items-center rounded-2xl">
            <FolderOpen className="text-primary size-5" strokeWidth={2.2} />
          </div>
          <div className="space-y-1">
            <h2 className="text-[16.5px] font-semibold">
              Nothing filed here yet
            </h2>
            <p className="text-muted-foreground max-w-[28ch] text-[13px] leading-relaxed">
              {folder.sender_count > 0
                ? "Mail from the senders pointed here will collect in this folder."
                : "Allow a sender to this folder from the Gatekeeper queue."}
            </p>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <ul className="pb-6">
            {senders.map((s) => (
              <li
                key={s.sender_email}
                onClick={() => onSelect(s)}
                className={cn(
                  "border-border/70 relative flex cursor-pointer gap-3.5 border-b px-6 py-4 transition-colors",
                  selected === s.sender_email
                    ? "bg-accent"
                    : "hover:bg-surface/70",
                )}
              >
                {selected === s.sender_email && (
                  <span className="bg-primary absolute inset-y-2 left-0 w-[3px] rounded-r-full" />
                )}
                <SenderAvatar
                  name={s.sender_name}
                  email={s.sender_email}
                  domain={s.domain}
                  size="xl"
                />

                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-[14px] leading-tight font-semibold tracking-[-0.01em]">
                        {s.sender_name ?? s.sender_email}
                      </div>
                      {s.sender_name && (
                        <div className="text-muted-foreground mt-0.5 truncate text-[12px]">
                          {s.sender_email}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5 pt-0.5">
                      {/* Unread first and in the accent colour: in a folder the
                          user has chosen to ignore, "anything new?" is the only
                          question the row has to answer at a glance. */}
                      {s.unread_count > 0 && (
                        <span className="bg-primary text-primary-foreground tnum rounded-full px-2 py-0.5 text-[11px] font-semibold">
                          {s.unread_count.toLocaleString()} new
                        </span>
                      )}
                      <span className="bg-secondary text-secondary-foreground tnum rounded-full px-2 py-0.5 text-[11px] font-semibold">
                        {s.message_count.toLocaleString()}
                      </span>
                      <span className="text-subtle text-[11.5px] whitespace-nowrap">
                        {relativeTime(s.latest_received_at)}
                      </span>
                    </div>
                  </div>

                  {s.latest_subject && (
                    <p className="mt-2 truncate text-[13px] leading-snug">
                      {s.latest_subject}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * One sender inside a folder, and their mail.
 *
 * Deliberately thin on actions. Blocking is here because it is the one decision
 * a folder prompts — you opened the sender to see what they've been sending and
 * decided you want none of it — and because a block correctly takes their mail
 * out of the folder with it. Changing where their mail lands lives on the
 * Allowed screen, next to the sentence explaining what that does to mail
 * already delivered.
 */
export function FolderDetail({
  folder,
  sender,
  onChanged,
}: {
  folder: Folder;
  sender: SenderSummary;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);

  async function block() {
    setBusy(true);
    // "ask", not "always": this is delivered mail the user has been living
    // with, not a stranger at the gate, so sweeping it is their call.
    await applyDecision(sender, "block", onChanged, "ask");
    setBusy(false);
  }

  return (
    <SenderDetail
      name={sender.sender_name}
      email={sender.sender_email}
      domain={sender.domain}
      meta={
        <>
          {sender.message_count.toLocaleString()} in {folder.name} · last{" "}
          {relativeTime(sender.latest_received_at)}
          {sender.unread_count > 0 &&
            ` · ${sender.unread_count.toLocaleString()} unread`}
        </>
      }
      actions={
        <button
          disabled={busy}
          onClick={() => void block()}
          className="text-muted-foreground hover:text-destructive hover:border-destructive/30 hover:bg-destructive/5 border-border-strong inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
        >
          <X className="size-3.5" strokeWidth={2.6} />
          Block
        </button>
      }
      footnote={`To send their mail somewhere else, or back to your inbox, open them on the Allowed screen.`}
    />
  );
}
