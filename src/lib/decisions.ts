import { api } from "@/lib/api";
import { toast } from "sonner";

export type DecisionAction = "allow" | "block" | "allowDomain" | "blockDomain";

export interface DecisionTarget {
  sender_email: string;
  sender_name?: string | null;
  domain: string;
}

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
): Promise<boolean> {
  const wholeDomain = action.endsWith("Domain");

  try {
    // Blocking can reach into mail already delivered, so confirm that part
    // rather than silently emptying a chunk of the inbox.
    let sweep = false;
    if (action === "block" || action === "blockDomain") {
      const preview = await api.previewBlock(target.sender_email, wholeDomain);
      if (preview.in_inbox > 0) {
        sweep = window.confirm(
          `Blocking also affects ${preview.in_inbox} message${
            preview.in_inbox === 1 ? "" : "s"
          } already in your inbox.\n\n` +
            `OK — remove those too.\nCancel — leave them, block future mail only.`,
        );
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
          await api.clearRule(target.sender_email, wholeDomain);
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
