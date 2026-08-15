import { ReactNode } from "react";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";

/**
 * The header every list pane wears.
 *
 * Inbox, Gatekeeper and Blocked were each drawing their own — different type
 * sizes, different padding, different vertical rhythm — so switching views
 * shifted the title a few pixels every time. One component means they can't
 * drift apart again.
 *
 * It also supplies the window drag strip, since the pane header is what sits
 * under the traffic lights.
 */
export function PaneHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  /** Trailing controls, e.g. the All mail / Unread tabs. */
  actions?: ReactNode;
}) {
  return (
    <>
      <div data-tauri-drag-region className="drag h-[38px] shrink-0" />
      <div className="flex shrink-0 items-center gap-3 px-4 pb-2">
        <h1 className="shrink-0 text-xl leading-tight font-bold tracking-[-0.02em]">
          {title}
        </h1>
        {/* The count sits on the right rather than under the title: it keeps the
            header one line tall, and the eye finds the title in the same place
            in every view instead of the title shifting with the subtitle. */}
        {subtitle && (
          <p className="text-muted-foreground ml-auto truncate text-xs">
            {subtitle}
          </p>
        )}
        {actions && (
          <div className={cn("no-drag shrink-0", !subtitle && "ml-auto")}>
            {actions}
          </div>
        )}
      </div>
      <Separator />
    </>
  );
}
