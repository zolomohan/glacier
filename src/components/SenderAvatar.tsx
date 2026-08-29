import { useState } from "react";
import { cn } from "@/lib/utils";

/**
 * Eight fixed pairs rather than a generated hue.
 *
 * `hash % 360` produces muddy olives and electric cyans that fight the palette,
 * and every colour has to hold up as a background in both themes. Eight
 * hand-picked pairs cover a mailbox's worth of senders with none of them
 * looking like an error state.
 */
const PALETTE = [
  ["oklch(0.93 0.045 25)", "oklch(0.42 0.14 25)"],
  ["oklch(0.93 0.05 65)", "oklch(0.42 0.13 65)"],
  ["oklch(0.92 0.05 145)", "oklch(0.38 0.11 152)"],
  ["oklch(0.92 0.045 230)", "oklch(0.42 0.13 245)"],
  ["oklch(0.92 0.045 300)", "oklch(0.42 0.14 300)"],
  ["oklch(0.93 0.05 40)", "oklch(0.42 0.13 40)"],
  ["oklch(0.92 0.045 190)", "oklch(0.4 0.1 200)"],
  ["oklch(0.93 0.045 340)", "oklch(0.43 0.14 345)"],
];

/** Stable across sessions, so a sender keeps its colour forever. */
function hash(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = (h << 5) - h + input.charCodeAt(i);
    h |= 0;
  }
  return Math.abs(h);
}

/**
 * "John Smith" gives JS. "BookMyShow" gives B, not BMS — a single capital reads
 * better than an acronym invented out of one word. Falls back to the address,
 * which is the common case for the no-reply senders that fill a queue.
 */
export function initials(name: string | null, email: string): string {
  const source = name?.trim() || email.split("@")[0];
  const words = source.split(/[\s._+-]+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 1).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

const SIZES = {
  sm: "size-7 text-[10px] rounded-[7px]",
  md: "size-9 text-[11px] rounded-[9px]",
  lg: "size-10 text-xs rounded-[10px]",
  xl: "size-12 text-sm rounded-xl",
};

/**
 * Brand icon for a domain, via Google's favicon service.
 *
 * The privacy trade, stated plainly: this asks a Google endpoint for an icon per
 * sender domain. For a Gmail client that costs close to nothing — Google already
 * hosts the mailbox and knows every one of these domains — but it is still
 * outbound traffic naming who writes to you, which is why `brand` is a prop and
 * not a hardcoded truth.
 */
function faviconUrl(domain: string): string {
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;
}

export function SenderAvatar({
  name,
  email,
  domain,
  photo,
  size = "md",
  shape = "squircle",
  brand = true,
  className,
}: {
  name: string | null;
  email: string;
  domain?: string;
  /** A picture of this person — a Google profile photo. Beats the brand icon. */
  photo?: string | null;
  size?: keyof typeof SIZES;
  /** Circle for a person's own account, squircle for a sender in a list. */
  shape?: "squircle" | "circle";
  brand?: boolean;
  className?: string;
}) {
  // Tracked here rather than via Radix's Avatar so the initials render as the
  // real thing from the first frame — a fallback that appears after a failed
  // request makes every list flicker on load.
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const host = domain || email.split("@")[1] || "";
  const [bg, fg] = PALETTE[hash(email) % PALETTE.length];
  // A photo is of the person themselves, so it outranks their domain's logo.
  const showPhoto = !!photo && !failed;
  const showBrand = !showPhoto && brand && host && !failed;

  return (
    <div
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden font-semibold select-none",
        SIZES[size],
        shape === "circle" && "rounded-full",
        className,
      )}
      style={{ background: bg, color: fg }}
    >
      <span className={cn("transition-opacity", loaded && "opacity-0")}>
        {initials(name, email)}
      </span>

      {showPhoto && (
        <img
          src={photo}
          alt=""
          loading="lazy"
          // Google serves these from a public CDN; there is no reason to tell
          // it which app window is asking.
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className={cn(
            "absolute inset-0 size-full object-cover transition-opacity duration-200",
            loaded ? "opacity-100" : "opacity-0",
          )}
        />
      )}

      {showBrand && (
        <img
          src={faviconUrl(host)}
          alt=""
          loading="lazy"
          onLoad={(e) => {
            // Google returns a generic globe placeholder for domains it has
            // nothing for. It arrives as a 16px image however large a size we
            // ask for, so treat that as "no icon" and keep the initials.
            const img = e.currentTarget;
            if (img.naturalWidth <= 16) setFailed(true);
            else setLoaded(true);
          }}
          onError={() => setFailed(true)}
          className={cn(
            "absolute inset-0 size-full bg-white object-contain p-[3px] transition-opacity duration-200",
            loaded ? "opacity-100" : "opacity-0",
          )}
        />
      )}
    </div>
  );
}
