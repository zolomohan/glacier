import { useEffect, useState } from "react";
import { Globe, User } from "lucide-react";
import { SenderSummary, explainReason, relativeTime } from "@/lib/api";
import { SenderDetail } from "@/components/SenderDetail";
import { SenderActions, SenderAction } from "@/components/SenderActions";
import { applyDecision } from "@/lib/decisions";
import { chooseFolder } from "@/components/FolderPicker";
import { cn } from "@/lib/utils";

type Scope = "sender" | "domain";

/** The right pane of the Gatekeeper screen: who's knocking, and what they sent. */
export function GatekeeperDetail({
  sender,
  onDecided,
}: {
  sender: SenderSummary;
  onDecided: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<Scope>("sender");

  // Only worth offering the domain view when it reaches further than this one
  // sender, else it is the same list wearing a bigger hat.
  const domainAddsMore = sender.domain_message_count > sender.message_count;

  // The scope belongs to the pane, not to whoever was last open in it. Without
  // this, picking a new sender would inherit the previous one's domain view.
  useEffect(() => setScope("sender"), [sender.sender_email]);

  async function act(action: SenderAction) {
    // Picking a folder happens before the pane goes busy, so the dialog isn't
    // sitting over half-greyed controls while the user names a new folder.
    let destination;
    if (action === "allowToFolder") {
      destination = await chooseFolder({
        who: sender.sender_name ?? sender.sender_email,
      });
      if (!destination) return;
    }

    setBusy(true);
    // The queue is where blocking means "get rid of them", delivered mail
    // included — so it sweeps rather than stopping to ask.
    await applyDecision(
      sender,
      action === "allowToFolder" ? "allow" : action,
      onDecided,
      "always",
      destination,
    );
    setBusy(false);
  }

  const wholeDomain = scope === "domain";

  return (
    <SenderDetail
      name={sender.sender_name}
      email={sender.sender_email}
      domain={sender.domain}
      wholeDomain={wholeDomain}
      meta={
        <div className="flex items-center justify-between gap-3">
          <span className="min-w-0 truncate">
            {wholeDomain ? (
              // "gated", not "waiting": the list below shows everything the
              // domain has ever sent, which is more than what is at the gate.
              <>
                {sender.domain_message_count.toLocaleString()} gated across @
                {sender.domain}
              </>
            ) : (
              <>
                {sender.message_count.toLocaleString()} waiting · last{" "}
                {relativeTime(sender.latest_received_at)}
                {" · "}
                {explainReason(sender.reason, sender.sender_email)}
              </>
            )}
          </span>
          {domainAddsMore && (
            <ScopeToggle
              scope={scope}
              domain={sender.domain}
              onChange={setScope}
            />
          )}
        </div>
      }
      actions={
        <SenderActions
          sender={sender}
          busy={busy}
          scope={scope}
          onAct={(a) => void act(a)}
        />
      }
      footnote={
        domainAddsMore && !wholeDomain
          ? `${sender.domain_message_count.toLocaleString()} gated messages across @${sender.domain}.`
          : undefined
      }
    />
  );
}

/**
 * Switches the pane between one sender and their whole domain.
 *
 * The queue offers "block everyone at @domain" as a way to clear forty senders
 * in one decision, but until this you had to take that on faith — there was no
 * way to see what the other thirty-nine had been sending before ruling on them.
 */
function ScopeToggle({
  scope,
  domain,
  onChange,
}: {
  scope: Scope;
  domain: string;
  onChange: (scope: Scope) => void;
}) {
  const options: { value: Scope; icon: typeof User; label: string }[] = [
    { value: "sender", icon: User, label: "This sender" },
    { value: "domain", icon: Globe, label: `@${domain}` },
  ];

  return (
    <div className="bg-secondary inline-flex shrink-0 items-center gap-0.5 rounded-md p-0.5">
      {options.map(({ value, icon: Icon, label }) => (
        <button
          key={value}
          onClick={() => onChange(value)}
          title={label}
          className={cn(
            "inline-flex h-6 max-w-[16ch] items-center gap-1.5 rounded-[5px] px-2 text-[11.5px] font-medium transition-colors",
            scope === value
              ? "border-glass-border bg-[var(--glass-bg-strong)] text-foreground shadow-soft"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Icon className="size-3 shrink-0" strokeWidth={2.2} />
          <span className="truncate">{label}</span>
        </button>
      ))}
    </div>
  );
}
