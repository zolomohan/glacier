import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { GlassButton } from "glaceui";

import { cn } from "@/lib/utils";

/*
 * Glacé's <GlassButton> is the button. It brings the real thing — a refraction
 * map generated at the element's own size, the specular sheen, and the springy
 * press — none of which is reproducible in plain CSS.
 *
 * What it does *not* bring is this app's API: it offers two tones and three
 * sizes, against the six variants, eight sizes and Slot composition that six
 * files here rely on. So the surface stays exactly as it was and GlassButton
 * supplies the material underneath. Sizing and colour come from the variants
 * below, which sit in Tailwind's `utilities` layer and therefore outrank
 * `.glace-gbtn--md`'s own padding (see the layer order at the top of
 * index.css — without it, this file would silently lose).
 *
 * Border and shadow are deliberately absent from the surfaced variants: those
 * are Glacé's to draw, and overriding them would be reimplementing the very
 * thing we switched to the library for.
 */
const buttonVariants = cva(
  "relative inline-flex shrink-0 items-center justify-center gap-2 rounded-full text-sm font-medium whitespace-nowrap outline-none transition-[transform,background-color,border-color] duration-150 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-45 aria-invalid:border-destructive aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary/80 text-primary-foreground hover:bg-primary/90",
        destructive:
          "bg-destructive/80 text-destructive-foreground hover:bg-destructive/90 focus-visible:ring-destructive/30",
        outline: "bg-glass text-foreground hover:bg-glass-border/40",
        secondary:
          "bg-secondary text-secondary-foreground hover:brightness-110",
        /* No surface, so no glass: these render a plain button. A frosted
           element with no fill has no edge to refract and no rim to light. */
        ghost:
          "text-foreground hover:bg-accent hover:text-accent-foreground active:scale-[0.97]",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 px-4 py-2 has-[svg]:px-3",
        xs: "h-6 gap-1 rounded-full px-2 text-xs has-[svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-full px-3 has-[svg]:px-2.5",
        lg: "h-10 rounded-full px-6 has-[svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-full [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10 rounded-full",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

/** Variants that paint a surface, and so have an edge worth refracting. */
const SURFACED = new Set(["default", "destructive", "outline", "secondary"]);

/** Our eight sizes onto Glacé's three. Only the padding these carry differs,
    and ours overrides it — this just keeps the emitted class honest. */
const GLACE_SIZE: Record<string, "sm" | "md" | "lg"> = {
  xs: "sm",
  sm: "sm",
  default: "md",
  lg: "lg",
  icon: "md",
  "icon-xs": "sm",
  "icon-sm": "sm",
  "icon-lg": "lg",
};

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const classes = cn(buttonVariants({ variant, size, className }));

  /*
   * `asChild` and GlassButton are mutually exclusive, and it isn't a shortcut:
   * Slot merges props onto an element the *caller* provides, while GlassButton
   * insists on rendering its own <button> plus two internal spans. Composition
   * wins where it's asked for — the caller's element still gets the pill and
   * the colours, just without the refraction.
   */
  if (asChild) {
    return (
      <Slot.Root
        data-slot="button"
        data-variant={variant}
        data-size={size}
        className={classes}
        {...props}
      />
    );
  }

  if (!SURFACED.has(variant ?? "default")) {
    return (
      <button
        data-slot="button"
        data-variant={variant}
        data-size={size}
        className={classes}
        {...props}
      />
    );
  }

  return (
    <GlassButton
      data-slot="button"
      data-variant={variant}
      data-size={size}
      tone="dark"
      size={GLACE_SIZE[size ?? "default"] ?? "md"}
      /* Glacé's own default is 180%, which amplifies whatever colour is behind
         the window — the same boost removed from the pane frost. */
      saturation={100}
      className={classes}
      {...props}
    />
  );
}

export { Button, buttonVariants };
