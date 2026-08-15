import { useState } from "react";
import { Globe, ShieldBan, ShieldCheck, ShieldOff, Undo2, X } from "lucide-react";
import { api, RuleEntry, SenderSummary, explainReason, relativeTime } from "@/lib/api";
import { SenderAvatar } from "@/components/SenderAvatar";
import { SenderDetail } from "@/components/SenderDetail";
import { PaneHeader } from "@/components/PaneHeader";
import { applyDecision } from "@/lib/decisions";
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
  entries: RuleEntry[];
  /** Senders reaching the inbox with no rule of their own (Allowed only). */
  inferred?: SenderSummary[];
  selected: RuleEntry | null;
  selectedInferred?: string | null;
  onSelect: (e: RuleEntry) => void;
  onSelectInferred?: (s: SenderSummary) => void;
}) {
  const total = entries.reduce((n, e) => n + e.message_count, 0);
  const allowed = side === "allowed";

  return (
    <div className="flex h-full flex-col">
      <PaneHeader
        title={allowed ? "Allowed" : "Blocked"}
        subtitle={
          <>
            <span className="tnum">{entries.length.toLocaleString()}</span>{" "}
            {entries.length === 1 ? "rule" : "rules"} ·{" "}
            <span className="tnum">{total.toLocaleString()}</span>{" "}
            {allowed ? "messages let through" : "messages held back"}
          </>
        }
      />

      {entries.length === 0 && inferred.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center">
          <h2 className="text-[14px] font-medium">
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
          {allowed && entries.length > 0 && (
            <p className="caption px-5 pt-4 pb-1.5">Rules you've set</p>
          )}
          <ul className="pb-4">
            {entries.map((e) => {
              const isSelected =
                selected?.target === e.target && selected?.kind === e.kind;
              return (
                <li key={`${e.kind}:${e.target}`}>
                  <button
                    onClick={() => onSelect(e)}
                    className={cn(
                      "relative flex w-full items-center gap-3 px-5 py-3 text-left transition-colors",
                      isSelected ? "bg-accent" : "hover:bg-surface",
                    )}
                  >
                    {isSelected && (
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
            })}
          </ul>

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
                        <div className="text-muted-foreground truncate text-[12px]">
                          {explainReason(s.reason, s.sender_email)}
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
        <span className="flex items-center gap-1.5">
          <ShieldBan className="size-3.5" />
          Blocked {relativeTime(entry.decided_at)}
          {isDomain && " · applies to every sender at this domain"}
        </span>
      }
      actions={
        <>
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
      footnote="Restoring puts their mail back in your inbox. Unblocking alone only drops the rule — what they've already sent stays archived."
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
        <span className="flex items-center gap-1.5">
          <ShieldCheck className="size-3.5" />
          Allowed {relativeTime(entry.decided_at)}
          {isDomain && " · applies to every sender at this domain"}
        </span>
      }
      actions={
        <>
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
      footnote="Removing the rule doesn't block them — it returns them to undecided, so past correspondence can still let them through."
    />
  );
}
