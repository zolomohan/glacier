import { api } from "@/lib/api";
import { confirm } from "@/components/ConfirmDialog";
import { toast } from "sonner";

export type DecisionAction = "allow" | "block" | "allowDomain" | "blockDomain";

export interface DecisionTarget {
  sender_email: string;
  sender_name?: string | null;
  domain: string;
}

/**
 * Whether a block should also pull the sender's already-delivered mail out of
 * the inbox.
 *
 * `always` is for the queue, where blocking is the whole point of the screen and
 * a half-block — future mail gated, delivered mail left sitting there — is never
 * what the user meant. `ask` is for acting on a sender from elsewhere, where a
 * block can reach mail the user has been reading for months and emptying that
 * silently would be a shock. Undo restores either one.
 */
export type SweepPolicy = "always" | "ask";

/**
 * Applies a gatekeeper decision, with the confirmation and the undo.
 *
 * Shared by the queue rows and the sender detail pane so the two can't drift —
 * in particular so the "this also affects mail already in your inbox" prompt
 * can't end up on one path and not the other.
 */
export async function applyDecision(
  target: DecisionTarget,
  action: DecisionAction,
  onDone: () => void,
  sweepPolicy: SweepPolicy = "ask",
): Promise<boolean> {
  const wholeDomain = action.endsWith("Domain");
  const blocking = action === "block" || action === "blockDomain";

  try {
    let sweep = false;
    if (blocking && sweepPolicy === "always") {
      sweep = true;
    } else if (blocking) {
      // Blocking can reach into mail already delivered, so confirm that part
      // rather than silently emptying a chunk of the inbox.
      const preview = await api.previewBlock(target.sender_email, wholeDomain);
      if (preview.in_inbox > 0) {
        sweep = await confirm({
          title: `Also remove ${preview.in_inbox.toLocaleString()} message${
            preview.in_inbox === 1 ? "" : "s"
          } already in your inbox?`,
          description:
            "Blocking always stops future mail. These were delivered before " +
            "the block, so they stay unless you say otherwise.",
          confirmLabel: "Remove them",
          cancelLabel: "Leave them",
          destructive: true,
        });
      }
    }

    const moved = await {
      allow: () => api.allowSender(target.sender_email),
      block: () => api.blockSender(target.sender_email, sweep),
      allowDomain: () => api.allowDomain(target.sender_email),
      blockDomain: () => api.blockDomain(target.sender_email, sweep),
    }[action]();

    const who = target.sender_name ?? target.sender_email;
    const label = {
      allow: `Allowed ${who}`,
      block: `Blocked ${who}`,
      allowDomain: `Allowed everyone at ${target.domain}`,
      blockDomain: `Blocked everyone at ${target.domain}`,
    }[action];

    toast(label, {
      description: `${moved.toLocaleString()} message${moved === 1 ? "" : "s"} moved`,
      action: {
        label: "Undo",
        onClick: async () => {
          // Not `clearRule`: an unswept block only had to drop the rule to be
          // undone, but a sweep moved delivered mail out of the inbox, and
          // leaving that behind would make Undo a half-measure.
          try {
            const restored = await api.undoDecision(
              target.sender_email,
              wholeDomain,
            );
            toast(`Undid · ${who}`, {
              description: restored
                ? `${restored.toLocaleString()} message${
                    restored === 1 ? "" : "s"
                  } back where they were`
                : "Rule removed",
            });
          } catch (e) {
            toast.error(String(e));
          }
          onDone();
        },
      },
    });
    onDone();
    return true;
  } catch (e) {
    toast.error(String(e));
    return false;
  }
}
