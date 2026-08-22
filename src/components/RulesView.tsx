import { useState } from "react";
import {
  Archive,
  FolderInput,
  Globe,
  Inbox,
  MailOpen,
  ShieldBan,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  api,
  RuleEntry,
  SenderSummary,
  reasonLabel,
  relativeTime,
} from "@/lib/api";
import { SenderAvatar } from "@/components/SenderAvatar";
import { SenderDetail } from "@/components/SenderDetail";
import { PaneHeader } from "@/components/PaneHeader";
import { SectionCaption } from "@/components/SectionCaption";
import { SenderListSkeleton } from "@/components/ListSkeleton";
import { applyDecision } from "@/lib/decisions";
import { chooseFolder } from "@/components/FolderPicker";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

export type RuleSide = "allowed" | "blocked";

/**
 * The master column for a set of rules, in either direction.
 *
 * Allowed and Blocked are the same screen with the verdict flipped, so they
 * share one list. Only the actions in the detail pane differ.
 */
export function RuleList({
  side,
  entries,
  inferred = [],
  selected,
  selectedInferred,
  onSelect,
  onSelectInferred,
}: {
  side: RuleSide;
  /** Null while the first fetch for this screen is in flight. */
  entries: RuleEntry[] | null;
  /** Senders reaching the inbox with no rule of their own (Allowed only). */
  inferred?: SenderSummary[];
  selected: RuleEntry | null;
  selectedInferred?: string | null;
  onSelect: (e: RuleEntry) => void;
  onSelectInferred?: (s: SenderSummary) => void;
}) {
  const allowed = side === "allowed";

  if (entries === null) {
    return (
      <div className="flex h-full flex-col">
        <PaneHeader title={allowed ? "Allowed" : "Blocked"} />
        <SenderListSkeleton />
      </div>
    );
  }

  const total = entries.reduce((n, e) => n + e.message_count, 0);

  // Blocking and blocking-and-deleting are different promises about where
  // someone's mail ends up, so they are different sections rather than one list
  // you have to read a sub-line to tell apart.
  const held = allowed ? entries : entries.filter((e) => !e.auto_delete);
  const deleted = allowed ? [] : entries.filter((e) => e.auto_delete);

  return (
    <div className="flex h-full flex-col">
      <PaneHeader
        title={allowed ? "Allowed" : "Blocked"}
        subtitle={
          <>
            <span className="tnum">{entries.length.toLocaleString()}</span>{" "}
            {entries.length === 1 ? "rule" : "rules"} ·{" "}
            <span className="tnum">{total.toLocaleString()}</span>{" "}
            {allowed ? "messages let through" : "messages blocked"}
          </>
        }
      />

      {entries.length === 0 && inferred.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center">
          <h2 className="text-[15.5px] font-medium">
            {allowed ? "Nothing allowed yet" : "Nothing blocked"}
          </h2>
          <p className="text-muted-foreground max-w-[30ch] text-[12.5px] leading-relaxed">
            {allowed
              ? "Senders you allow from the queue appear here."
              : "Senders and domains you block will be listed here, along with their mail."}
          </p>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {/* Only worth a heading once there is something to tell apart: a
              Blocked screen with nothing deleted reads better as one list. */}
          {allowed && held.length > 0 && (
            <p className="caption px-5 pt-4 pb-1.5">Rules you've set</p>
          )}
          {!allowed && held.length > 0 && deleted.length > 0 && (
            <SectionCaption
              icon={Archive}
              label="Held for review"
              count={held.length}
            />
          )}
          {held.length > 0 && (
            <ul className="pb-4">
              {held.map((e) => (
                <RuleRow
                  key={`${e.kind}:${e.target}`}
                  entry={e}
                  allowed={allowed}
                  selected={
                    selected?.target === e.target && selected?.kind === e.kind
                  }
                  onSelect={onSelect}
                />
              ))}
            </ul>
          )}

          {deleted.length > 0 && (
            <>
              <SectionCaption
                icon={Trash2}
                label="Deleted on arrival"
                count={deleted.length}
              />
              <ul className="pb-4">
                {deleted.map((e) => (
                  <RuleRow
                    key={`${e.kind}:${e.target}`}
                    entry={e}
                    allowed={allowed}
                    selected={
                      selected?.target === e.target && selected?.kind === e.kind
                    }
                    onSelect={onSelect}
                  />
                ))}
              </ul>
            </>
          )}

          {/* The senders §4 rules 1 and 2 let through on their own. They appear
              on no rules screen, so without this the only way to act on one is
              to open a message and find the toolbar. */}
          {allowed && inferred.length > 0 && (
            <>
              <p className="caption px-5 pt-3 pb-1.5">
                Reaching your inbox without a rule
              </p>
              <ul className="pb-4">
                {inferred.map((s) => (
                  <li key={s.sender_email}>
                    <button
                      onClick={() => onSelectInferred?.(s)}
                      className={cn(
                        "relative flex w-full items-center gap-3 px-5 py-3 text-left transition-colors",
                        selectedInferred === s.sender_email
                          ? "bg-accent"
                          : "hover:bg-surface",
                      )}
                    >
                      {selectedInferred === s.sender_email && (
                        <span className="bg-primary absolute inset-y-1 left-0 w-[3px] rounded-r-full" />
                      )}
                      <SenderAvatar
                        name={s.sender_name}
                        email={s.sender_email}
                        domain={s.domain}
                        size="md"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13.5px] font-medium tracking-[-0.01em]">
                          {s.sender_name ?? s.sender_email}
                        </div>
                        {/* Address then reason, matching the rule rows above.
                            The reason used to carry the address inside the
                            sentence, which made these two lists disagree about
                            where to look for it. */}
                        <div className="text-muted-foreground truncate text-[12px]">
                          {s.sender_email}
                        </div>
                        <div className="text-subtle truncate text-[11px]">
                          {reasonLabel(s.reason)}
                        </div>
                      </div>
                      <div className="shrink-0 text-right">
                        <div className="tnum text-[12px] font-semibold">
                          {s.message_count.toLocaleString()}
                        </div>
                        <div className="text-subtle text-[10.5px] whitespace-nowrap">
                          {relativeTime(s.latest_received_at)}
                        </div>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One rule in the list.
 *
 * Extracted because the Blocked screen renders it under two headings — held and
 * deleted — and two copies of a row this size would drift the moment either
 * gained a detail.
 */
function RuleRow({
  entry: e,
  allowed,
  selected,
  onSelect,
}: {
  entry: RuleEntry;
  allowed: boolean;
  selected: boolean;
  onSelect: (e: RuleEntry) => void;
}) {
  return (
    <li>
      <button
        onClick={() => onSelect(e)}
        className={cn(
          "relative flex w-full items-center gap-3 px-5 py-3 text-left transition-colors",
          selected ? "bg-accent" : "hover:bg-surface",
        )}
      >
        {selected && (
          <span className="bg-primary absolute inset-y-1 left-0 w-[3px] rounded-r-full" />
        )}

        {e.kind === "domain" ? (
          <div className="bg-secondary text-muted-foreground grid size-9 shrink-0 place-items-center rounded-[9px]">
            <Globe className="size-4" strokeWidth={1.9} />
          </div>
        ) : (
          <SenderAvatar
            name={e.display_name}
            email={e.target}
            domain={e.domain}
            size="md"
          />
        )}

        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-medium tracking-[-0.01em]">
            {e.kind === "domain"
              ? `@${e.target}`
              : (e.display_name ?? e.target)}
          </div>
          <div className="text-muted-foreground truncate text-[12px]">
            {e.kind === "domain" ? "Everyone at this domain" : e.target}
          </div>
          {/* Where an allow sends their mail. Without it, a sender filed into a
              folder is indistinguishable from one landing in the inbox. The
              blocked side needs no equivalent: its heading already says which
              of the two things the rule does. */}
          {allowed && e.folder_name && (
            <div className="text-subtle mt-0.5 flex items-center gap-1 truncate text-[11px]">
              <FolderInput className="size-3 shrink-0" />
              {e.folder_name}
              {e.mark_read && " · read"}
            </div>
          )}
        </div>

        <div className="shrink-0 text-right">
          <div className="tnum text-[12px] font-semibold">
            {e.message_count.toLocaleString()}
          </div>
          <div className="text-subtle text-[10.5px] whitespace-nowrap">
            {relativeTime(e.decided_at)}
          </div>
        </div>
      </button>
    </li>
  );
}

/**
 * The detail column for a blocked rule.
 *
 * Blocked mail is archived rather than deleted (§5), so this is where it stays
 * reachable. Reading it here is the whole point — a block you can't inspect is
 * indistinguishable from a delete.
 */
export function BlockedDetail({
  entry,
  onChanged,
}: {
  entry: RuleEntry;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const isDomain = entry.kind === "domain";

  /** Turns auto-delete on for an existing block, or back off.
   *
   * Turning it on runs the full decision, so their archived mail goes to Trash
   * along with everything to come — a rule that only applied to future mail
   * would leave the pile it was set to get rid of exactly where it was.
   * Turning it off only changes the rule: mail already in the Trash stays
   * there, where Gmail and this app both offer it back. */
  async function setAutoDelete(on: boolean) {
    if (on) {
      setBusy(true);
      await applyDecision(
        {
          sender_email: isDomain ? `someone@${entry.target}` : entry.target,
          sender_name: entry.display_name,
          domain: entry.domain,
        },
        isDomain ? "blockDomainAndDelete" : "blockAndDelete",
        onChanged,
      );
      setBusy(false);
      return;
    }

    setBusy(true);
    try {
      if (isDomain) {
        await api.blockDomain(`someone@${entry.target}`, false, false);
      } else {
        await api.blockSender(entry.target, false, false);
      }
      toast("Still blocked, no longer deleted", {
        description:
          "New mail from them is held instead. What's in the Trash stays there.",
      });
      onChanged();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function lift(restore: boolean) {
    setBusy(true);
    try {
      const moved = await api.unblock(entry.target, isDomain, restore);
      toast(
        restore
          ? `Unblocked · ${moved.toLocaleString()} message${moved === 1 ? "" : "s"} back in your inbox`
          : "Unblocked · their mail stays archived",
      );
      onChanged();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SenderDetail
      name={entry.display_name}
      email={entry.target}
      domain={entry.domain}
      wholeDomain={isDomain}
      meta={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex items-center gap-1.5">
            <ShieldBan className="size-3.5" />
            Blocked {relativeTime(entry.decided_at)}
          </span>
          <span className="flex items-center gap-1.5">
            {entry.auto_delete ? (
              <>
                <Trash2 className="size-3.5" />
                New mail goes straight to Trash
              </>
            ) : (
              <>
                <Archive className="size-3.5" />
                New mail is held, not deleted
              </>
            )}
          </span>
        </span>
      }
      actions={
        <>
          <button
            disabled={busy}
            onClick={() => void setAutoDelete(!entry.auto_delete)}
            className="text-muted-foreground hover:text-foreground border-border-strong hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
          >
            {entry.auto_delete ? (
              <>
                <Archive className="size-3.5" strokeWidth={2.1} />
                Hold their mail instead
              </>
            ) : (
              <>
                <Trash2 className="size-3.5" strokeWidth={2.1} />
                Delete their mail too
              </>
            )}
          </button>
          <button
            disabled={busy}
            onClick={() => lift(true)}
            className="bg-primary text-primary-foreground inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Undo2 className="size-3.5" strokeWidth={2.4} />
            Unblock and restore
          </button>
          <button
            disabled={busy}
            onClick={() => lift(false)}
            className="text-muted-foreground hover:text-foreground border-border-strong hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
          >
            <ShieldOff className="size-3.5" strokeWidth={2.1} />
            Just unblock
          </button>
        </>
      }
      footnote={
        entry.auto_delete
          ? "Their mail is in the Trash, where Gmail keeps it for 30 days — unblock and restore before then and it comes back. Nothing is deleted permanently by a rule."
          : "Restoring puts their mail back in your inbox. Unblocking alone only drops the rule — what they've already sent stays archived."
      }
    />
  );
}

/** The detail column for an allow rule. */
export function AllowedDetail({
  entry,
  onChanged,
}: {
  entry: RuleEntry;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const isDomain = entry.kind === "domain";

  /** Re-points an existing rule, or sends it back to the inbox. */
  async function fileInto(folder: boolean) {
    if (folder) {
      const destination = await chooseFolder({
        who: entry.display_name ?? entry.target,
        folderId: entry.folder_id,
        markRead: entry.mark_read,
        confirmLabel: "File into",
      });
      if (!destination) return;
      setBusy(true);
      await applyDecision(
        {
          sender_email: entry.target,
          sender_name: entry.display_name,
          domain: entry.domain,
        },
        "allow",
        onChanged,
        "ask",
        destination,
      );
      setBusy(false);
      return;
    }

    setBusy(true);
    try {
      await api.allowSender(entry.target, null, false);
      toast("Back to your inbox", {
        description: "New mail from them lands in the inbox again.",
      });
      onChanged();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function stopTrusting() {
    setBusy(true);
    try {
      await api.clearRule(entry.target, isDomain);
      // Deliberately not "now blocked": the sender returns to undecided, and
      // inferred trust may well still let them through. Saying otherwise would
      // promise something the engine doesn't do.
      toast("Rule removed", {
        description: "They go back to being judged like anyone else.",
      });
      onChanged();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function block() {
    setBusy(true);
    await applyDecision(
      {
        sender_email: isDomain ? `someone@${entry.target}` : entry.target,
        sender_name: entry.display_name,
        domain: entry.domain,
      },
      isDomain ? "blockDomain" : "block",
      onChanged,
    );
    setBusy(false);
  }

  return (
    <SenderDetail
      name={entry.display_name}
      email={entry.target}
      domain={entry.domain}
      wholeDomain={isDomain}
      meta={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex items-center gap-1.5">
            <ShieldCheck className="size-3.5" />
            Allowed {relativeTime(entry.decided_at)}
          </span>
          {!isDomain && (
            <span className="flex items-center gap-1.5">
              {entry.folder_name ? (
                <>
                  <FolderInput className="size-3.5" />
                  Filed into {entry.folder_name}
                </>
              ) : (
                <>
                  <Inbox className="size-3.5" />
                  Lands in your inbox
                </>
              )}
              {entry.mark_read && (
                <>
                  <MailOpen className="size-3.5" />
                  marked read
                </>
              )}
            </span>
          )}
        </span>
      }
      actions={
        <>
          {/* Domain rules route nowhere — the destination is a sender-level
              choice, so offering it here would promise something the engine
              doesn't do. */}
          {!isDomain && (
            <button
              disabled={busy}
              onClick={() => void fileInto(true)}
              className="text-muted-foreground hover:text-foreground border-border-strong hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
            >
              <FolderInput className="size-3.5" strokeWidth={2.2} />
              {entry.folder_name ? "Change folder" : "File into a folder"}
            </button>
          )}
          {!isDomain && entry.folder_id !== null && (
            <button
              disabled={busy}
              onClick={() => void fileInto(false)}
              className="text-muted-foreground hover:text-foreground border-border-strong hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
            >
              <Inbox className="size-3.5" strokeWidth={2.2} />
              Send to inbox
            </button>
          )}
          <button
            disabled={busy}
            onClick={stopTrusting}
            className="text-muted-foreground hover:text-foreground border-border-strong hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
          >
            <ShieldOff className="size-3.5" strokeWidth={2.1} />
            Stop trusting
          </button>
          <button
            disabled={busy}
            onClick={block}
            className="text-muted-foreground hover:text-destructive hover:border-destructive/30 hover:bg-destructive/5 border-border-strong inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
          >
            <X className="size-3.5" strokeWidth={2.4} />
            Block instead
          </button>
        </>
      }
      footnote={
        isDomain
          ? "Removing the rule doesn't block them — it returns them to undecided, so past correspondence can still let them through."
          : "Where their mail lands applies to anything still waiting at the gate and everything that arrives from now on; mail already delivered stays where it is. Removing the rule doesn't block them — it returns them to undecided, so past correspondence can still let them through."
      }
    />
  );
}
