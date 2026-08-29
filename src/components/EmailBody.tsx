import { useMemo, useState } from "react";
import { ImageOff } from "lucide-react";
import { MessageBody } from "@/lib/api";

/**
 * Renders a message body.
 *
 * HTML mail goes into a sandboxed iframe rather than through
 * `dangerouslySetInnerHTML`. Email HTML is hostile by default — arbitrary
 * scripts, absolutely-positioned layouts, and stylesheets that would happily
 * restyle the whole app if given the chance. `sandbox=""` with no allowances
 * denies scripts, forms, plugins and same-origin access outright, so nothing in
 * a message can reach the app around it.
 */
export function EmailBody({ body }: { body: MessageBody | null }) {
  const [showImages, setShowImages] = useState(false);

  const html = body?.html;
  const text = body?.text;

  const srcDoc = useMemo(() => {
    if (!html) return null;

    // A second CSP *inside* the frame, which is what actually blocks remote
    // images: declaring `img-src data:` stops tracking pixels from firing
    // without rewriting a single tag of the sender's markup.
    const imgSrc = showImages ? "https: data: cid:" : "data:";
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:;">
<base target="_blank">
<style>
  /* Mail is authored against a white page. Inverting it for dark mode wrecks
     more designs than it rescues, so the frame stays light — which is what
     every desktop mail client does. */
  html { background: #fff; color: #1a1a1a; }
  body {
    margin: 0; padding: 16px;
    font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    word-break: break-word;
  }
  img { max-width: 100% !important; height: auto; }
  table { max-width: 100% !important; }
  a { color: #0b57d0; }
  pre { white-space: pre-wrap; }
</style>
</head>
<body>${html}</body>
</html>`;
  }, [html, showImages]);

  if (!body)
    return (
      <div className="h-full overflow-hidden">
        <Skeleton />
      </div>
    );

  if (srcDoc) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {!showImages && (
          <div className="bg-secondary text-muted-foreground flex shrink-0 items-center gap-2 px-4 py-2 text-[12px]">
            <ImageOff className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              Remote images are blocked. They can tell the sender you opened
              this.
            </span>
            <button
              onClick={() => setShowImages(true)}
              className="text-foreground hover:bg-foreground/10 shrink-0 rounded-md px-2 py-1 font-medium transition-colors"
            >
              Show images
            </button>
          </div>
        )}
        <iframe
          // Keyed on the content so switching messages remounts the frame
          // rather than leaving the previous mail on screen while it reloads.
          key={srcDoc.length + (showImages ? "-img" : "")}
          title="Message"
          sandbox=""
          srcDoc={srcDoc}
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto overscroll-contain">
      <div className="selectable mx-auto max-w-[68ch] p-5 text-[14px] leading-[1.7] whitespace-pre-wrap [overflow-wrap:anywhere]">
        {text}
      </div>
    </div>
  );
}

export function Skeleton() {
  // Widths taper the way a paragraph does, so loading reads as text arriving
  // rather than as three grey bars.
  const widths = ["100%", "96%", "88%", "100%", "72%", "0", "94%", "83%"];
  return (
    <div className="space-y-2.5 p-4">
      {widths.map((w, i) =>
        w === "0" ? (
          <div key={i} className="h-3" />
        ) : (
          <div
            key={i}
            className="bg-muted h-3 animate-pulse rounded"
            style={{ width: w, animationDelay: `${i * 70}ms` }}
          />
        ),
      )}
    </div>
  );
}
