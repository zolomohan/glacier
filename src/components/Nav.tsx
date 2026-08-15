import { Inbox } from "lucide-react";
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
}: {
  links: NavLink[];
  isCollapsed: boolean;
  onSelect: (view: string) => void;
}) {
  return (
    <div
      data-collapsed={isCollapsed}
      className="group flex flex-col gap-4 py-2 data-[collapsed=true]:py-2"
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
            <button
              key={index}
              onClick={() => onSelect(link.view)}
              className={cn(
                buttonVariants({ variant: link.variant, size: "sm" }),
                link.variant === "default" &&
                  "bg-primary text-primary-foreground hover:bg-primary/90",
                "justify-start",
              )}
            >
              <link.icon className="mr-2 size-4" />
              {link.title}
              {link.label && (
                <span
                  className={cn(
                    "tnum ml-auto",
                    link.variant === "default"
                      ? "text-primary-foreground/85"
                      : "text-muted-foreground",
                  )}
                >
                  {link.label}
                </span>
              )}
            </button>
          ),
        )}
      </nav>
    </div>
  );
}
