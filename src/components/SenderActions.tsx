import { Check, FolderInput, Loader2, Trash2, X } from "lucide-react";
import { SenderSummary } from "@/lib/api";
import { DecisionAction } from "@/lib/decisions";
import { cn } from "@/lib/utils";

/** Everything the actions row can ask for, including the one that needs a dialog. */
export type SenderAction = DecisionAction | "allowToFolder";

/** Every verdict is one click. Blocking and deleting is a button, not a menu
    item behind a caret — it is a decision people make often enough that hiding
    it cost more than the extra click bought. The confirmation is what keeps it
    from being an accident. */
const BASE =
  "inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50";
const PRIMARY =
  "bg-primary text-primary-foreground inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50";
const QUIET =
  "text-muted-foreground hover:text-foreground hover:bg-secondary border-border-strong border";
const DANGER =
  "text-muted-foreground hover:text-destructive hover:border-destructive/30 hover:bg-destructive/5 border-border-strong border";

/**
 * The verdicts you can pass on a sender who is waiting.
 *
 * One component rather than one per screen: the detail pane and the queue drew
 * their own once and drifted — the pane offered "Block @domain" but had no way
 * to block *and delete* a whole domain, which the queue had. A verdict added
 * here cannot be missing over there.
 */
export function SenderActions({
  sender,
  busy,
  spinner,
  scope = "sender",
  onAct,
}: {
  sender: SenderSummary;
  busy: boolean;
  /** Shows a spinner in the primary button while busy, for dense rows. */
  spinner?: boolean;
  /** Whose mail the verdict is about: this address, or everyone at its domain. */
  scope?: "sender" | "domain";
  onAct: (action: SenderAction) => void;
}) {
  // Ruling on the whole domain is the same verdicts one step wider. There is no
  // "allow to folder": routing is written against a sender, so offering it here
  // would promise something the engine doesn't do.
  if (scope === "domain") {
    return (
      <>
        <button
          disabled={busy}
          onClick={() => onAct("allowDomain")}
          className={PRIMARY}
        >
          <Check className="size-3.5" strokeWidth={2.6} />
          Allow everyone
        </button>
        <button
          disabled={busy}
          onClick={() => onAct("blockDomain")}
          className={cn(BASE, DANGER)}
        >
          <X className="size-3.5" strokeWidth={2.6} />
          Block everyone
        </button>
        <button
          disabled={busy}
          onClick={() => onAct("blockDomainAndDelete")}
          title={`Mail from @${sender.domain} goes to Trash instead of being held — this and everything to come.`}
          className={cn(BASE, DANGER)}
        >
          <Trash2 className="size-3.5" strokeWidth={2.2} />
          Block and delete everyone
        </button>
      </>
    );
  }

  return (
    <>
      <button disabled={busy} onClick={() => onAct("allow")} className={PRIMARY}>
        {spinner && busy ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <Check className="size-3.5" strokeWidth={2.6} />
        )}
        Allow to Inbox
      </button>

      {/* The middle answer, and the one a queue full of receipts and
          newsletters actually wants: let them through, but not into the inbox. */}
      <button
        disabled={busy}
        onClick={() => onAct("allowToFolder")}
        className={cn(BASE, QUIET)}
      >
        <FolderInput className="size-3.5" strokeWidth={2.2} />
        Allow to folder
      </button>

      <button
        disabled={busy}
        onClick={() => onAct("block")}
        className={cn(BASE, DANGER)}
      >
        <X className="size-3.5" strokeWidth={2.6} />
        Block
      </button>

      <button
        disabled={busy}
        onClick={() => onAct("blockAndDelete")}
        title="Their mail goes to Trash instead of being held — this and everything to come."
        className={cn(BASE, DANGER)}
      >
        <Trash2 className="size-3.5" strokeWidth={2.2} />
        Block and delete
      </button>
    </>
  );
}
