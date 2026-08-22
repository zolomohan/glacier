import { Skeleton } from "@/components/ui/skeleton";

/**
 * What a list shows while its first fetch is in flight.
 *
 * Not the empty state, which is what every screen used to show for the moment
 * between arriving and the data landing. "Nobody's knocking" over a queue of
 * 340 is not a slow answer, it is a wrong one — and the reader has no way to
 * tell which they are looking at. A skeleton says the shape is known and the
 * contents are not yet.
 *
 * The widths vary down the column on purpose: a stack of identical bars reads
 * as a loading graphic, while ragged ones read as the list that is coming.
 */
const WIDTHS = [
  "w-[42%]",
  "w-[58%]",
  "w-[35%]",
  "w-[64%]",
  "w-[48%]",
  "w-[55%]",
];

/** Avatar, two lines, a count — the row the queue, folders and rules all use. */
export function SenderListSkeleton({ rows = 7 }: { rows?: number }) {
  return (
    <ul aria-busy className="pb-4">
      {Array.from({ length: rows }, (_, i) => (
        <li
          key={i}
          className="border-border/70 flex items-center gap-3 border-b px-6 py-2.5"
        >
          <Skeleton className="size-9 shrink-0 rounded-[9px]" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={`h-3 ${WIDTHS[i % WIDTHS.length]}`} />
            <Skeleton className={`h-2.5 ${WIDTHS[(i + 3) % WIDTHS.length]}`} />
          </div>
          <Skeleton className="h-3 w-6 shrink-0" />
        </li>
      ))}
    </ul>
  );
}

/** Avatar, sender line, subject — the shape of a message row. */
export function MailListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <ul aria-busy>
      {Array.from({ length: rows }, (_, i) => (
        <li
          key={i}
          className="border-border/70 flex gap-3 border-b px-4 py-3.5"
        >
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className={`h-3 ${WIDTHS[i % WIDTHS.length]}`} />
            <Skeleton className={`h-2.5 ${WIDTHS[(i + 2) % WIDTHS.length]}`} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Subject and date, for a sender's or a folder's mail in the detail pane. */
export function MessageListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <ul aria-busy className="divide-border/70 divide-y">
      {Array.from({ length: rows }, (_, i) => (
        <li key={i} className="flex items-center gap-3 px-6 py-3.5">
          <Skeleton className={`h-3 flex-1 ${WIDTHS[i % WIDTHS.length]}`} />
          <Skeleton className="h-2.5 w-10 shrink-0" />
        </li>
      ))}
    </ul>
  );
}

/** The sidebar's folder list, which has the same "empty or not yet?" problem
    as the panes: "allow a sender to a folder" is bad advice to give someone
    who has nine. */
export function SidebarFolderSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-busy className="grid gap-1 px-2 py-2">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-8 items-center gap-2 px-2">
          <Skeleton className="size-4 shrink-0 rounded-[4px]" />
          <Skeleton className={`h-3 ${WIDTHS[(i + 1) % WIDTHS.length]}`} />
        </div>
      ))}
    </div>
  );
}
