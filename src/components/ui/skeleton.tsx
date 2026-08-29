import { cn } from "@/lib/utils";

/** A quiet placeholder block. Pulses so it reads as "coming", not "broken". */
export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn("bg-foreground/8 animate-pulse rounded-full", className)}
    />
  );
}
