import { ChevronRight, Inbox, X } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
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
                  variant={link.variant}
                  size="icon"
                  onClick={() => onSelect(link.view)}
                  className={cn(
                    "size-9",
                    link.variant === "default" &&
                      "bg-primary text-primary-foreground hover:bg-primary/90",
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
              <button
                onClick={() =>
                  link.selectable === false && link.path
                    ? onToggle?.(link.path)
                    : onSelect(link.view)
                }
                // Indented by nesting rather than by a tree of boxes: the whole
                // sidebar is one column of rows, and a nested folder should read
                // as one of them sitting further in.
                style={
                  link.depth ? { paddingLeft: 8 + link.depth * 14 } : undefined
                }
                className={cn(
                  buttonVariants({ variant: link.variant, size: "sm" }),
                  link.variant === "default" &&
                    "bg-primary text-primary-foreground hover:bg-primary/90",
                  "w-full justify-start",
                )}
              >
                {/* Holds its width whether or not the row folds, so names down
                    a branch still line up under each other. */}
                <span
                  onClick={(e) => {
                    if (!link.expandable || !link.path) return;
                    e.stopPropagation();
                    onToggle?.(link.path);
                  }}
                  className={cn(
                    "-ml-1 mr-0.5 grid size-4 shrink-0 place-items-center rounded",
                    link.expandable && "hover:bg-foreground/10",
                  )}
                >
                  {link.expandable && (
                    <ChevronRight
                      className={cn(
                        "size-3 transition-transform",
                        link.expanded && "rotate-90",
                      )}
                    />
                  )}
                </span>
                <link.icon className="mr-2 size-4 shrink-0" />
                <span className="min-w-0 truncate">{link.title}</span>
                {link.label && (
                  <span
                    className={cn(
                      "tnum ml-auto",
                      // Hidden under the remove button rather than shuffled
                      // aside, so the row's contents don't move on hover.
                      onRemove && "group-hover/row:invisible",
                      link.variant === "default"
                        ? "text-primary-foreground/85"
                        : "text-muted-foreground",
                    )}
                  >
                    {link.label}
                  </span>
                )}
              </button>
              {onRemove && link.selectable !== false && (
                <button
                  onClick={() => onRemove(link.view)}
                  title={`Remove ${link.title}`}
                  className={cn(
                    "absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100",
                    link.variant === "default"
                      ? "text-primary-foreground/80 hover:bg-primary-foreground/15"
                      : "text-muted-foreground hover:text-foreground hover:bg-secondary",
                  )}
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
