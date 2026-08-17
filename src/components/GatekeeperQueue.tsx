import { useState } from "react";
import { Check, ChevronDown, Loader2, ShieldCheck, SlidersHorizontal, X } from "lucide-react";
import {
  GatekeeperMode,
  SenderSummary,
  explainReason,
  relativeTime,
} from "@/lib/api";
import { applyDecision } from "@/lib/decisions";
import { SenderAvatar } from "@/components/SenderAvatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PaneHeader } from "@/components/PaneHeader";
import { cn } from "@/lib/utils";

type Action = "allow" | "block" | "allowDomain" | "blockDomain";

/**
 * The product's signature screen.
 *
 * One row per *sender*, not per message. A real mailbox produced 3,621 gated
 * messages from 383 senders — one bank alert address sent 571 of them — so a
 * per-message queue would be thousands of near-identical cards. Grouped, twenty
 * decisions clear half a queue that size.
 */
export function GatekeeperQueue({
  senders,
  selected,
  mode,
  onSelect,
  onModeChange,
  onDecided,
}: {
  senders: SenderSummary[];
  selected: string | null;
  mode: GatekeeperMode;
  onSelect: (s: SenderSummary) => void;
  onModeChange: (mode: GatekeeperMode) => void;
  onDecided: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  // Decided rows animate out and stay gone until the next refresh. Removing
  // them on the spot makes the list jump under the cursor mid-triage.
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  async function act(sender: SenderSummary, action: Action) {
    setBusy(sender.sender_email);
    const ok = await applyDecision(
      sender,
      action,
      () => {
        setDismissed((d) => {
          const next = new Set(d);
          next.delete(sender.sender_email);
          return next;
        });
        onDecided();
      },
      // Blocking from the queue takes their delivered mail with it. Undo puts
      // every message back where it was, which is what buys the lack of a prompt.
      "always",
    );
    if (ok) setDismissed((d) => new Set(d).add(sender.sender_email));
    setBusy(null);
  }

  const visible = senders.filter((s) => !dismissed.has(s.sender_email));

  if (visible.length === 0) {
    return (
      <div className="flex h-full flex-col">
        <PaneHeader
          title="Gatekeeper"
          subtitle="Nobody waiting"
          actions={<ModePicker mode={mode} onChange={onModeChange} />}
        />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
          <div className="bg-accent grid size-12 place-items-center rounded-2xl">
            <ShieldCheck className="text-primary size-5" strokeWidth={2.2} />
          </div>
          <div className="space-y-1">
            <h2 className="text-[15px] font-semibold tracking-tight">
              {senders.length ? "Queue cleared" : "Nobody's knocking"}
            </h2>
            <p className="text-muted-foreground max-w-[26ch] text-[13px] leading-relaxed">
              New senders will wait here until you decide.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const total = visible.reduce((n, s) => n + s.message_count, 0);

  return (
    <div className="flex h-full flex-col">
      <PaneHeader
        title="Gatekeeper"
        subtitle={
          <>
            <span className="tnum">{visible.length}</span>{" "}
            {visible.length === 1 ? "sender" : "senders"} waiting ·{" "}
            <span className="tnum">{total.toLocaleString()}</span> messages
          </>
        }
        actions={<ModePicker mode={mode} onChange={onModeChange} />}
      />

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <ul className="pb-6">
          {visible.map((s) => {
            const isBusy = busy === s.sender_email;
            // Only offer the domain sweep when it reaches further than this one
            // sender, else it is the same action wearing a bigger hat.
            const domainAddsMore = s.domain_message_count > s.message_count;

            return (
              <li
                key={s.sender_email}
                onClick={() => onSelect(s)}
                className={cn(
                  "group border-border/70 relative flex cursor-pointer gap-3.5 border-b px-6 py-4 transition-colors",
                  selected === s.sender_email
                    ? "bg-accent"
                    : "hover:bg-surface/70",
                  isBusy && "opacity-60",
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
                      <div className="text-muted-foreground mt-0.5 truncate text-[12px]">
                        {s.sender_email}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5 pt-0.5">
                      <span className="bg-secondary text-secondary-foreground tnum rounded-full px-2 py-0.5 text-[11px] font-semibold">
                        {s.message_count.toLocaleString()}
                      </span>
                      <span className="text-subtle text-[11.5px] whitespace-nowrap">
                        {relativeTime(s.latest_received_at)}
                      </span>
                    </div>
                  </div>

                  {s.latest_subject && (
                    <p
                      className="mt-2 truncate text-[13px] leading-snug"
                      title={s.latest_snippet ?? undefined}
                    >
                      {s.latest_subject}
                    </p>
                  )}
                  {s.latest_snippet && (
                    <p className="text-muted-foreground mt-0.5 truncate text-[12.5px]">
                      {s.latest_snippet}
                    </p>
                  )}

                  <p className="text-subtle mt-1.5 truncate text-[11.5px]">
                    {explainReason(s.reason, s.sender_email)}
                  </p>

                  <div
                    className="mt-3 flex flex-wrap items-center gap-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      disabled={isBusy}
                      onClick={() => act(s, "allow")}
                      className="bg-primary text-primary-foreground inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      {isBusy ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Check className="size-3.5" strokeWidth={2.6} />
                      )}
                      Allow
                    </button>

                    <button
                      disabled={isBusy}
                      onClick={() => act(s, "block")}
                      className="text-muted-foreground hover:text-destructive hover:border-destructive/30 hover:bg-destructive/5 border-border-strong inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
                    >
                      <X className="size-3.5" strokeWidth={2.6} />
                      Block
                    </button>

                    {domainAddsMore && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            disabled={isBusy}
                            className="text-subtle hover:text-foreground hover:bg-secondary inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[12.5px] font-medium transition-colors disabled:opacity-50"
                          >
                            @{s.domain}
                            <ChevronDown className="size-3.5" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="w-64">
                          <DropdownMenuLabel className="text-subtle text-[11px] font-normal">
                            {s.domain_message_count.toLocaleString()} gated
                            messages across this domain
                          </DropdownMenuLabel>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            onClick={() => act(s, "allowDomain")}
                          >
                            <Check className="size-4" />
                            Allow everyone at @{s.domain}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => act(s, "blockDomain")}
                            variant="destructive"
                          >
                            <X className="size-4" />
                            Block everyone at @{s.domain}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

const MODES: { value: GatekeeperMode; label: string; blurb: string }[] = [
  {
    value: "strict",
    label: "Strict",
    blurb: "Only senders you've allowed or written to reach the inbox.",
  },
  {
    value: "balanced",
    label: "Balanced",
    blurb: "First-time senders knock; anyone already known behaves normally.",
  },
  { value: "off", label: "Off", blurb: "Everything reaches the inbox. Blocks still apply." },
];

/** §14's modes, set per account. */
function ModePicker({
  mode,
  onChange,
}: {
  mode: GatekeeperMode;
  onChange: (m: GatekeeperMode) => void;
}) {
  const current = MODES.find((m) => m.value === mode) ?? MODES[1];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="text-muted-foreground hover:text-foreground hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12.5px] font-medium transition-colors">
          <SlidersHorizontal className="size-3.5" />
          {current.label}
          <ChevronDown className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel className="text-subtle text-[11px] font-normal">
          How strict, for this account
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {MODES.map((m) => (
          <DropdownMenuItem
            key={m.value}
            onClick={() => onChange(m.value)}
            className="flex-col items-start gap-0.5"
          >
            <span className="flex w-full items-center gap-2 font-medium">
              {m.label}
              {m.value === mode && <Check className="ml-auto size-4" />}
            </span>
            <span className="text-muted-foreground text-[11.5px] leading-snug">
              {m.blurb}
            </span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {/* Worth stating plainly: a mode change is not retroactive. */}
        <p className="text-subtle px-2 py-1.5 text-[11px] leading-snug">
          Applies to mail that arrives from now on. Decisions already made stay
          as they are.
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
