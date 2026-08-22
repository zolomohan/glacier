import { ReactNode } from "react";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";

/**
 * The strip the traffic lights sit over. The OS title bar is hidden, so every
 * pane has to leave this much clear at the top whether or not it is the pane
 * under the buttons — otherwise the three columns start at different heights.
 */
export const HEADER_TOP = "h-[38px]";

/** The header row itself, below the drag strip. Fixed, not content-sized. */
export const HEADER_ROW = "h-[52px]";

/**
 * The header every pane wears.
 *
 * Inbox, Gatekeeper and Blocked were each drawing their own — different type
 * sizes, different padding, different vertical rhythm — so switching views
 * shifted the title a few pixels every time. One component means they can't
 * drift apart again.
 *
 * The row is a *fixed* height rather than sized to its contents, because the
 * three columns sit side by side: a header that grew with an extra button or a
 * two-line title would break the rule across the window into three steps. Give
 * this the identity of the pane and put everything else below the divider.
 *
 * It also supplies the window drag strip, since the pane header is what sits
 * under the traffic lights.
 */
export function PaneHeader({
  leading,
  title,
  subtitle,
  actions,
}: {
  /** Sits before the title, e.g. a sender's avatar. */
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  /** Trailing controls, e.g. the All mail / Unread tabs. */
  actions?: ReactNode;
}) {
  return (
    <>
      <div data-tauri-drag-region className={cn(HEADER_TOP, "shrink-0")} />
      {/* Centred in the row, like the account switcher in the sidebar and the
          toolbar in the detail pane, so all three read as one band. */}
      <div className={cn(HEADER_ROW, "flex shrink-0 items-center gap-3 px-4")}>
        {leading && <div className="shrink-0">{leading}</div>}
        {/* The title is the pane's identity, so it is the last thing that
            should be cut: it doesn't shrink with the row, and only ellipsises
            once it would take more than half the header — which happens with a
            sender's name, never with "Gatekeeper". The subtitle absorbs the
            rest. */}
        <h1 className="max-w-[55%] shrink-0 truncate text-[22px] leading-tight font-semibold">
          {title}
        </h1>
        {/* The count sits on the right rather than under the title: it keeps the
            header one line tall, and the eye finds the title in the same place
            in every view instead of the title shifting with the subtitle. */}
        {subtitle && (
          <p className="text-muted-foreground ml-auto min-w-0 truncate text-xs">
            {subtitle}
          </p>
        )}
        {actions && (
          <div className={cn("shrink-0", !subtitle && "ml-auto")}>
            {actions}
          </div>
        )}
      </div>
      <Separator />
    </>
  );
}

/**
 * The same shell without a title, for panes whose header is a toolbar or is
 * empty. Keeps the divider on the shared line without imposing a layout.
 */
export function PaneHeaderShell({
  children,
  className,
}: {
  children?: ReactNode;
  className?: string;
}) {
  return (
    <>
      <div data-tauri-drag-region className={cn(HEADER_TOP, "shrink-0")} />
      <div
        data-tauri-drag-region
        className={cn(HEADER_ROW, "flex shrink-0 items-center", className)}
      >
        {children}
      </div>
      <Separator />
    </>
  );
}
