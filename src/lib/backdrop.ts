import { isTauri } from "@/lib/api";

export type BackdropMode = "vibrancy" | "gradient";

/**
 * Which of the two backdrop paths this machine gets.
 *
 * There is no API that reports "the NSVisualEffectView is actually painting",
 * so this is decided from what we know rather than observed: `windowEffects`
 * in tauri.conf.json only resolves to real vibrancy on macOS, and only when the
 * window is genuinely transparent (which is why `macOSPrivateApi` is on). In a
 * browser — `yarn dev` without Tauri — there is no window behind the page at
 * all, so the frost would have nothing to refract and we paint our own mesh.
 *
 * Windows gets mica/acrylic from the same config, but those composite against
 * the desktop far less predictably than macOS vibrancy does and can land on a
 * near-opaque grey; the gradient is the better-looking guarantee there.
 */
export function backdropMode(): BackdropMode {
  if (!isTauri()) return "gradient";
  const ua = navigator.userAgent;
  return /Macintosh|Mac OS X/.test(ua) ? "vibrancy" : "gradient";
}

/**
 * Stamped on <html> before React mounts. The stylesheet keys off it to hand the
 * window background back to the compositor on the vibrancy path — if <body>
 * keeps painting, it covers the very effect we asked macOS for.
 */
export function applyBackdropMode(): BackdropMode {
  const mode = backdropMode();
  document.documentElement.dataset.backdrop = mode;
  return mode;
}
