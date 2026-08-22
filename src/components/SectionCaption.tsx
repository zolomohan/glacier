import { ReactNode } from "react";
import { Globe } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * A group heading, with how many rows sit under it.
 *
 * Shared because three lists now group: rules by what the block does, the queue
 * by domain, and a domain's mail by who sent it. Written once so the headings
 * can't disagree about size, spacing or where the count goes.
 */
export function SectionCaption({
  icon: Icon,
  label,
  count,
  actions,
  className,
}: {
  icon?: typeof Globe;
  label: ReactNode;
  count?: number;
  /** Trailing control, e.g. the verdicts for a whole domain. */
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn("flex items-center gap-1.5 px-5 pt-4 pb-1.5", className)}
    >
      {Icon && <Icon className="text-subtle size-3 shrink-0" strokeWidth={2} />}
      <span className="caption min-w-0 truncate">{label}</span>
      {count !== undefined && (
        // The caption is letter-spaced for small caps; a number isn't.
        <span className="caption tnum shrink-0 tracking-normal">{count}</span>
      )}
      {actions && <div className="ml-auto shrink-0">{actions}</div>}
    </div>
  );
}
