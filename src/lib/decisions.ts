import { api } from "@/lib/api";
import { confirm } from "@/components/ConfirmDialog";
import { toast } from "glaceui";

export type DecisionAction =
  | "allow"
  | "block"
  | "allowDomain"
  | "blockDomain"
  /** Block, and send their mail to Trash rather than holding it. */
  | "blockAndDelete"
  | "blockDomainAndDelete";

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
 * Where an allow should send the sender's mail.
 *
 * Absent means the inbox, which is what "Allow to Inbox" does and what every
 * allow did before folders existed.
 */
export interface Destination {
  folderId: number;
  folderName: string;
  markRead: boolean;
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
  sweepPolicy: SweepPolicy = "ask",
  destination?: Destination,
): Promise<boolean> {
  const wholeDomain = action === "blockDomain" || action === "allowDomain" ||
    action === "blockDomainAndDelete";
  const deleting =
    action === "blockAndDelete" || action === "blockDomainAndDelete";
  const blocking = action === "block" || action === "blockDomain" || deleting;

  try {
    // Deleting is the one decision here that reaches for the bin, so it is the
    // one that always asks — including for the queue, which otherwise blocks
    // without a prompt because undo puts everything back. Undo puts this back
    // too, but "we binned 400 messages" is not a sentence to spring on someone.
    if (deleting) {
      const ok = await confirm({
        title: wholeDomain
          ? `Block everyone at ${target.domain} and delete their mail?`
          : `Block ${target.sender_name ?? target.sender_email} and delete their mail?`,
        description:
          "Everything they've sent moves to Trash, and so does everything they " +
          "send from now on.\n\nTrash is not permanent: Gmail keeps it for 30 " +
          "days, and Undo brings it straight back.",
        confirmLabel: "Block and delete",
        cancelLabel: "Cancel",
        destructive: true,
      });
      if (!ok) return false;
    }

    let sweep = false;
    if (blocking && (sweepPolicy === "always" || deleting)) {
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
      allow: () =>
        api.allowSender(
          target.sender_email,
          destination?.folderId ?? null,
          destination?.markRead ?? false,
        ),
      block: () => api.blockSender(target.sender_email, sweep),
      allowDomain: () => api.allowDomain(target.sender_email),
      blockDomain: () => api.blockDomain(target.sender_email, sweep),
      blockAndDelete: () => api.blockSender(target.sender_email, true, true),
      blockDomainAndDelete: () =>
        api.blockDomain(target.sender_email, true, true),
    }[action]();

    const who = target.sender_name ?? target.sender_email;
    const label = {
      allow: destination ? `${who} → ${destination.folderName}` : `Allowed ${who}`,
      block: `Blocked ${who}`,
      allowDomain: `Allowed everyone at ${target.domain}`,
      blockDomain: `Blocked everyone at ${target.domain}`,
      blockAndDelete: `Blocked and deleted · ${who}`,
      blockDomainAndDelete: `Blocked and deleted · ${target.domain}`,
    }[action];

    const count = (n: number, noun: string) =>
      `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;

    // Each says what the rule does from now on, not just what moved: a sender
    // with nothing waiting would otherwise report "0 messages moved" and look
    // like the rule failed to take.
    const description = deleting
      ? `${count(moved, "message")} in Trash · new mail goes there too`
      : action === "allow" && destination
        ? `${count(moved, "message")} filed · new mail goes there too${
            destination.markRead ? ", already read" : ""
          }`
        : `${count(moved, "message")} moved`;

    toast(label, {
      description,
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
