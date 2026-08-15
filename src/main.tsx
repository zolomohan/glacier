import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./index.css";

/**
 * Tailwind's `dark:` variant keys off a class, and nothing adds it on its own —
 * without this the app renders light even on a dark desktop. Applied before
 * React mounts so there's no flash of the wrong theme.
 */
function followSystemTheme() {
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () =>
    document.documentElement.classList.toggle("dark", query.matches);
  apply();
  query.addEventListener("change", apply);
}

followSystemTheme();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider delayDuration={250} skipDelayDuration={400}>
      <App />
    </TooltipProvider>
  </React.StrictMode>,
);
