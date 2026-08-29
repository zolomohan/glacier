import { ChevronRight, Inbox, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface NavLink {
  title: string;
  label?: string;
  icon: typeof Inbox;
  view: string;
  variant: "default" | "ghost";
  /** Nesting level, indented one step each. Folders only. */
  depth?: number;
  /** Carries a fold arrow. */
  expandable?: boolean;
  expanded?: boolean;
  /**
   * False for a row that is a heading rather than a destination — a nested
   * folder whose parent has no label of its own. Clicking folds it instead.
   */
  selectable?: boolean;
  /** Identity for folding, which is the folder path rather than the view. */
  path?: string;
}

/**
 * The selected row: a flat wash of transparent white, no fill of its own.
 *
 * The accent fill this used to carry made every sidebar row a coloured slab
 * competing with the mail beside it. Selection only has to say "you are here",
 * and over a dark window a little of the foreground colour says it — the same
 * `bg-foreground/N` the message lists use for their own selected rows.
 */
const SELECTED = "bg-foreground/10 text-foreground hover:bg-foreground/[0.14]";
const UNSELECTED = "hover:bg-foreground/5 hover:text-foreground";

/**
 * These rows are `<Button>`s, and a button is a pill here. A row is not: it
 * takes the same twelve pixels every list in the app takes, so the sidebar and
 * the lists beside it agree on what a selected thing looks like. See
 * `@/lib/rows`.
 */
const ROW_SHAPE = "rounded-xl";

/**
 * The left column, which collapses to an icon rail when its panel is dragged
 * narrow — the behaviour that makes the shadcn Mail layout feel like a real
 * client rather than three static columns.
 */
export function Nav({
  links,
  isCollapsed,
  onSelect,
  onRemove,
  onToggle,
}: {
  links: NavLink[];
  isCollapsed: boolean;
  onSelect: (view: string) => void;
  /** When given, each row carries a remove button revealed on hover. Only the
      user's own folders can be removed; the built-in screens cannot. */
  onRemove?: (view: string) => void;
  /** Folds a nested folder. Given the row's `path`. */
  onToggle?: (path: string) => void;
}) {
  return (
    <div
      data-collapsed={isCollapsed}
      // `shrink-0` because the folder list below is the flex child that gives:
      // without it a short window squeezes the fixed screens instead.
      className="group flex shrink-0 flex-col gap-4 py-2 data-[collapsed=true]:py-2"
    >
      <nav className="grid gap-1 px-2 group-[[data-collapsed=true]]:justify-center group-[[data-collapsed=true]]:px-2">
        {links.map((link, index) =>
          isCollapsed ? (
            <Tooltip key={index} delayDuration={0}>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onSelect(link.view)}
                  className={cn(
                    "size-9",
                    ROW_SHAPE,
                    link.variant === "default" ? SELECTED : UNSELECTED,
                  )}
                >
                  <link.icon className="size-4" />
                  <span className="sr-only">{link.title}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right" className="flex items-center gap-4">
                {link.title}
                {link.label && (
                  <span className="text-muted-foreground ml-auto">
                    {link.label}
                  </span>
                )}
              </TooltipContent>
            </Tooltip>
          ) : (
            <div key={index} className="group/row relative">
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  link.selectable === false && link.path
                    ? onToggle?.(link.path)
                    : onSelect(link.view)
                }
                // Indented by nesting rather than by a tree of boxes: the whole
                // sidebar is one column of rows, and a nested folder should read
                // as one of them sitting further in.
                //
                // Inline, and set at every depth including none, because the
                // base of 8 is load-bearing: it is what puts a top-level icon
                // exactly under the left edge of the account avatar above. The
                // button's own `has-[svg]:px-2.5` would otherwise win it back.
                style={{ paddingLeft: 8 + (link.depth ?? 0) * 14 }}
                className={cn(
                  "w-full justify-start gap-2",
                  ROW_SHAPE,
                  link.variant === "default" ? SELECTED : UNSELECTED,
                )}
              >
                {/* One glyph slot at the row's left edge, so every icon lines
                    up with the account avatar above it. A foldable folder
                    spends that slot on its arrow instead of its folder icon:
                    the arrow is the more useful of the two, and giving it a
                    column of its own pushed every row in the sidebar right by
                    its width. */}
                {link.expandable ? (
                  <span
                    onClick={(e) => {
                      if (!link.path) return;
                      e.stopPropagation();
                      onToggle?.(link.path);
                    }}
                    className="hover:bg-foreground/10 grid size-4 shrink-0 place-items-center rounded"
                  >
                    <ChevronRight
                      className={cn(
                        "size-3.5 transition-transform",
                        link.expanded && "rotate-90",
                      )}
                    />
                  </span>
                ) : (
                  <link.icon className="size-4 shrink-0" />
                )}
                <span className="min-w-0 truncate">{link.title}</span>
                {link.label && (
                  <span
                    className={cn(
                      "tnum ml-auto",
                      // Hidden under the remove button rather than shuffled
                      // aside, so the row's contents don't move on hover.
                      onRemove && "group-hover/row:invisible",
                      link.variant === "default"
                        ? "text-foreground/70"
                        : "text-muted-foreground",
                    )}
                  >
                    {link.label}
                  </span>
                )}
              </Button>
              {onRemove && link.selectable !== false && (
                <button
                  onClick={() => onRemove(link.view)}
                  title={`Remove ${link.title}`}
                  className="text-muted-foreground hover:text-foreground hover:bg-foreground/10 absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
          ),
        )}
      </nav>
    </div>
  );
}
