import { backdropMode } from "@/lib/backdrop";

/**
 * What the glass refracts.
 *
 * On the vibrancy path this renders nothing at all: macOS is compositing the
 * user's desktop behind a transparent window, and any layer we paint here would
 * sit on top of it and cancel the effect we just asked for.
 *
 * Everywhere else it paints the substitute — three wide, slowly drifting colour
 * blobs over the base tone. The drift matters more than it looks like it should:
 * a static gradient behind a static panel makes the blur indistinguishable from
 * a flat fill, and it's the slow parallax of something moving underneath that
 * reads as depth. Grain on top keeps the wide gradients from banding on 8-bit
 * displays, which they otherwise do badly at this size.
 */
export function Backdrop() {
  if (backdropMode() === "vibrancy") return null;

  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
      style={{ background: "var(--backdrop-base)" }}
    >
      <div
        data-backdrop-blob
        className="absolute -top-[30%] -left-[15%] h-[80%] w-[70%] rounded-full blur-[110px]"
        style={{
          background: "var(--backdrop-1)",
          animation: "backdrop-drift 34s ease-in-out infinite",
        }}
      />
      <div
        data-backdrop-blob
        className="absolute top-[15%] -right-[20%] h-[85%] w-[65%] rounded-full blur-[120px]"
        style={{
          background: "var(--backdrop-2)",
          animation: "backdrop-drift 44s ease-in-out infinite reverse",
        }}
      />
      <div
        data-backdrop-blob
        className="absolute -bottom-[30%] left-[20%] h-[70%] w-[60%] rounded-full blur-[130px]"
        style={{
          background: "var(--backdrop-3)",
          animation: "backdrop-drift 52s ease-in-out infinite",
        }}
      />

      {/* Dither. Cheap, static, and the only thing that stops 100px-blur
          gradients from stepping visibly across a large window. */}
      <div
        className="absolute inset-0 opacity-[0.025] mix-blend-soft-light"
        style={{
          backgroundImage:
            "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3'/%3E%3C/filter%3E%3Crect width='120' height='120' filter='url(%23n)'/%3E%3C/svg%3E\")",
        }}
      />
    </div>
  );
}
