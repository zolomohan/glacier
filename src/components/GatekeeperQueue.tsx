import { useState } from "react";
import {
  Check,
  ChevronDown,
  Globe,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { GatekeeperMode, SenderSummary, relativeTime } from "@/lib/api";
import { applyDecision, DecisionAction } from "@/lib/decisions";
import { SenderAvatar } from "@/components/SenderAvatar";
import { SenderListSkeleton } from "@/components/ListSkeleton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PaneHeader } from "@/components/PaneHeader";
import { SectionCaption } from "@/components/SectionCaption";
import { cn } from "@/lib/utils";

/**
 * The product's signature screen.
 *
 * One row per *sender*, not per message. A real mailbox produced 3,621 gated
 * messages from 383 senders — one bank alert address sent 571 of them — so a
 * per-message queue would be thousands of near-identical cards.
 *
 * The rows carry a name and an address and nothing else. Judging a sender needs
 * a look at what they actually sent, and that is the detail pane's job; putting
 * four buttons and a preview on every row made a list of 340 strangers scroll
 * like a wall and asked for the decision before showing the evidence. What is
 * left is a directory: scan it, pick someone, decide there. The one verdict
 * still on this side is the domain heading's, because it is about the group
 * rather than any row in it.
 */
export function GatekeeperQueue({
  senders,
  selected,
  mode,
  onSelect,
  onModeChange,
  onDecided,
}: {
  /** Null while the first fetch for this screen is in flight. */
  senders: SenderSummary[] | null;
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

  /**
   * Rules on a whole domain from its heading.
   *
   * Every sender in the group goes at once, so the group empties rather than
   * losing the one row the verdict happened to be issued through.
   */
  async function ruleOnDomain(group: SenderSummary[], action: DecisionAction) {
    const emails = group.map((s) => s.sender_email);
    setBusy(emails[0]);
    const ok = await applyDecision(
      group[0],
      action,
      () => {
        setDismissed((d) => {
          const next = new Set(d);
          emails.forEach((e) => next.delete(e));
          return next;
        });
        onDecided();
      },
      // Blocking from the queue takes their delivered mail with it. Undo puts
      // every message back where it was, which is what buys the lack of a prompt.
      "always",
    );
    if (ok) setDismissed((d) => new Set([...d, ...emails]));
    setBusy(null);
  }

  if (senders === null) {
    return (
      <div className="flex h-full flex-col">
        <PaneHeader
          title="Gatekeeper"
          actions={<ModePicker mode={mode} onChange={onModeChange} />}
        />
        <SenderListSkeleton />
      </div>
    );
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
            <h2 className="text-[16.5px] font-semibold">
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

  // Senders grouped under the domain they write from, busiest domain first.
  // One brand routinely fields several addresses — three from a bank, six from
  // Apple — and judging them side by side is a different job from meeting them
  // one at a time, forty rows apart.
  const byDomain = new Map<string, SenderSummary[]>();
  for (const s of visible) {
    const group = byDomain.get(s.domain);
    if (group) group.push(s);
    else byDomain.set(s.domain, [s]);
  }
  const domains = [...byDomain.entries()]
    .map(([domain, group]) => ({
      domain,
      group,
      messages: group.reduce((n, s) => n + s.message_count, 0),
    }))
    .sort((a, b) => b.messages - a.messages);

  // Only domains that actually gather anyone get a heading. Most senders are
  // the only person writing from their domain, and giving each of those a
  // heading of its own produced three hundred headings over three hundred
  // rows — twice the furniture and none of the grouping.
  const gathered = domains.filter((d) => d.group.length > 1);
  const alone = domains
    .filter((d) => d.group.length === 1)
    .map((d) => d.group[0]);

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
        {gathered.map(({ domain, group, messages }) => (
          <section key={domain}>
            <SectionCaption
              icon={Globe}
              label={`@${domain}`}
              className="bg-background/80 sticky top-0 z-10 backdrop-blur"
              actions={
                <span className="text-subtle flex items-center gap-2 text-[10.5px]">
                  <span className="tnum">{messages.toLocaleString()}</span>
                  <DomainMenu
                    domain={domain}
                    senders={group.length}
                    messages={messages}
                    busy={busy !== null}
                    onAct={(action) => void ruleOnDomain(group, action)}
                  />
                </span>
              }
            />
            <ul className="pb-2">
              {group.map((s) => (
                <SenderRow
                  key={s.sender_email}
                  sender={s}
                  selected={selected === s.sender_email}
                  busy={busy === s.sender_email}
                  onSelect={onSelect}
                />
              ))}
            </ul>
          </section>
        ))}

        {/* Everyone who is the only person writing from their domain. No
            heading each — there is nothing to gather them with. */}
        {alone.length > 0 && (
          <section>
            {gathered.length > 0 && (
              <SectionCaption
                label="One sender each"
                count={alone.length}
                className="bg-background/80 sticky top-0 z-10 backdrop-blur"
              />
            )}
            <ul>
              {alone.map((s) => (
                <SenderRow
                  key={s.sender_email}
                  sender={s}
                  selected={selected === s.sender_email}
                  busy={busy === s.sender_email}
                  onSelect={onSelect}
                />
              ))}
            </ul>
          </section>
        )}
        <div className="h-6" />
      </div>
    </div>
  );
}

/** One waiting sender: who they are, how much is piled up, and nothing else. */
function SenderRow({
  sender: s,
  selected,
  busy,
  onSelect,
}: {
  sender: SenderSummary;
  selected: boolean;
  busy: boolean;
  onSelect: (s: SenderSummary) => void;
}) {
  return (
    <li
      onClick={() => onSelect(s)}
      className={cn(
        "border-border/70 relative flex cursor-pointer items-center gap-3 border-b px-6 py-2.5 transition-colors",
        selected ? "bg-accent" : "hover:bg-surface/70",
        busy && "opacity-60",
      )}
    >
      {selected && (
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
        {/* Only when it adds something: plenty of senders have no display name,
            and their address on both lines is the same repetition in miniature. */}
        {s.sender_name && (
          <div className="text-muted-foreground truncate text-[12px]">
            {s.sender_email}
          </div>
        )}
      </div>

      <div className="shrink-0 text-right">
        <div className="tnum text-[12px] font-semibold">
          {s.message_count.toLocaleString()}
        </div>
        <div className="text-subtle text-[10.5px] whitespace-nowrap">
          {relativeTime(s.latest_received_at)}
        </div>
      </div>
    </li>
  );
}

/**
 * The three verdicts that apply to a whole domain, on the group heading.
 *
 * They used to hang off every row in the group, which repeated the same menu
 * once per sender and asked you to rule on forty senders from a card about one
 * of them. On the heading there is exactly one, next to the count it governs.
 */
function DomainMenu({
  domain,
  senders,
  messages,
  busy,
  onAct,
}: {
  domain: string;
  senders: number;
  messages: number;
  busy: boolean;
  onAct: (action: DecisionAction) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          disabled={busy}
          aria-label={`Rule on everyone at ${domain}`}
          className="text-subtle hover:text-foreground hover:bg-secondary -my-1 inline-flex h-6 items-center gap-0.5 rounded px-1.5 text-[10.5px] font-semibold tracking-normal transition-colors disabled:opacity-50"
        >
          {senders} senders
          <ChevronDown className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel className="text-subtle text-[11px] font-normal">
          {senders} senders · {messages.toLocaleString()} gated messages at @
          {domain}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => onAct("allowDomain")}>
          <Check className="size-4" />
          Allow everyone at @{domain}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => onAct("blockDomain")}
          variant="destructive"
        >
          <X className="size-4" />
          Block everyone at @{domain}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => onAct("blockDomainAndDelete")}
          variant="destructive"
        >
          <Trash2 className="size-4" />
          Block and delete everyone at @{domain}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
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
  {
    value: "off",
    label: "Off",
    blurb: "Everything reaches the inbox. Blocks still apply.",
  },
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
