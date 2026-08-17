import { useState } from "react";
import { Check, Globe, X } from "lucide-react";
import { SenderSummary, explainReason, relativeTime } from "@/lib/api";
import { SenderDetail } from "@/components/SenderDetail";
import { applyDecision, DecisionAction } from "@/lib/decisions";

/** The right pane of the Gatekeeper screen: who's knocking, and what they sent. */
export function GatekeeperDetail({
  sender,
  onDecided,
}: {
  sender: SenderSummary;
  onDecided: () => void;
}) {
  const [busy, setBusy] = useState(false);

  async function act(action: DecisionAction) {
    setBusy(true);
    // The queue is where blocking means "get rid of them", delivered mail
    // included — so it sweeps rather than stopping to ask.
    await applyDecision(sender, action, onDecided, "always");
    setBusy(false);
  }

  // Only worth offering the domain sweep when it reaches further than this one
  // sender, else it is the same action wearing a bigger hat.
  const domainAddsMore = sender.domain_message_count > sender.message_count;

  return (
    <SenderDetail
      name={sender.sender_name}
      email={sender.sender_email}
      domain={sender.domain}
      meta={
        <>
          {sender.message_count.toLocaleString()} waiting · last{" "}
          {relativeTime(sender.latest_received_at)}
          {" · "}
          {explainReason(sender.reason, sender.sender_email)}
        </>
      }
      actions={
        <>
          <button
            disabled={busy}
            onClick={() => act("allow")}
            className="bg-primary text-primary-foreground inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Check className="size-3.5" strokeWidth={2.6} />
            Allow
          </button>
          <button
            disabled={busy}
            onClick={() => act("block")}
            className="text-muted-foreground hover:text-destructive hover:border-destructive/30 hover:bg-destructive/5 border-border-strong inline-flex h-7 items-center gap-1.5 rounded-md border px-3 text-[12.5px] font-medium transition-colors disabled:opacity-50"
          >
            <X className="size-3.5" strokeWidth={2.6} />
            Block
          </button>
          {domainAddsMore && (
            <>
              <button
                disabled={busy}
                onClick={() => act("allowDomain")}
                className="text-subtle hover:text-foreground hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12.5px] font-medium transition-colors disabled:opacity-50"
              >
                <Globe className="size-3.5" />
                Allow @{sender.domain}
              </button>
              <button
                disabled={busy}
                onClick={() => act("blockDomain")}
                className="text-subtle hover:text-foreground hover:bg-secondary inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12.5px] font-medium transition-colors disabled:opacity-50"
              >
                <X className="size-3.5" />
                Block @{sender.domain}
              </button>
            </>
          )}
        </>
      }
      footnote={
        domainAddsMore
          ? `${sender.domain_message_count.toLocaleString()} gated messages across @${sender.domain}.`
          : undefined
      }
    />
  );
}
