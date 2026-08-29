import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyBackdropMode } from "@/lib/backdrop";
import "./index.css";

/**
 * The app is dark, full stop — it no longer follows the system.
 *
 * This isn't a preference so much as a property of the material: the panes are
 * frosted glass, and glass only reads as glass when its fill is darker than
 * what's behind it. A light theme meant white fills, which brightened the
 * desktop showing through and left every pane looking like tracing paper. The
 * palette in index.css is dark on :root, so the class here exists only for the
 * handful of `dark:` variants the components still use.
 *
 * To restore system-following, put the light half of the palette back in :root,
 * move the dark half into a `.dark` block, and toggle this class off a
 * `prefers-color-scheme` media query.
 */
document.documentElement.classList.add("dark");

/* Decides vibrancy vs. in-app gradient, and stamps <html> so the stylesheet can
   stop painting the body on the vibrancy path. Must run before first paint. */
applyBackdropMode();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider delayDuration={250} skipDelayDuration={400}>
      <App />
    </TooltipProvider>
  </React.StrictMode>,
);
