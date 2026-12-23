import { useMemo, useState } from 'react';
import { Icon } from './Icon';
import type { MessageBody } from '../lib/api';

/**
 * A message body. HTML mail goes into a sandboxed iframe with no scripts,
 * forms or same-origin access, so nothing in a message can reach the app
 * around it. It may only ask for a new window, which is what a pressed link
 * does; the app answers by opening the link in the browser (lib.rs). A second CSP inside the frame blocks remote
 * images, which are how senders learn you opened something, until asked.
 */
/** The message with every link asking for a new window, whatever it says
 *  itself: one that didn't would load its page in place of the email. Pointing
 *  at a link shows where it really goes. */
function withLinksOut(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const base of doc.querySelectorAll('base')) base.removeAttribute('target');
  for (const a of doc.querySelectorAll('a[href], area[href]')) {
    a.setAttribute('target', '_blank');
    a.setAttribute('title', a.getAttribute('href') ?? '');
  }
  return doc.documentElement.outerHTML;
}

export function EmailBody({ body }: { body: MessageBody | null }) {
  const [showImages, setShowImages] = useState(false);
  const html = body?.html;

  const srcDoc = useMemo(() => {
    if (!html) return null;
    const imgSrc = showImages ? 'https: data: cid:' : 'data:';
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:;">
<base target="_blank">
<style>
  html { background: #fff; color: #1a1a1a; }
  body { margin: 0; padding: 20px 24px; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; word-break: break-word; }
  img { max-width: 100% !important; height: auto; }
  table { max-width: 100% !important; }
  a { color: #0b57d0; }
  pre { white-space: pre-wrap; }
</style>
</head>
<body>${withLinksOut(html)}</body>
</html>`;
  }, [html, showImages]);

  if (!body) return <Skeleton />;

  if (srcDoc) {
    return (
      <div className="mail-body is-html">
        {!showImages && (
          <div className="mail-images">
            <Icon name="eye-off" size={14} />
            <span>Images blocked to stop tracking</span>
            <button onClick={() => setShowImages(true)}>Show images</button>
          </div>
        )}
        <iframe key={srcDoc.length + (showImages ? '-img' : '')} title="Message" sandbox="allow-popups" srcDoc={srcDoc} />
      </div>
    );
  }

  return (
    <div className="mail-body is-text">
      <div className="mail-text">{body.text}</div>
    </div>
  );
}

export function Skeleton() {
  const widths = ['100%', '96%', '88%', '100%', '72%', '0', '94%', '83%'];
  return (
    <div className="mail-skeleton">
      {widths.map((w, i) =>
        w === '0' ? <div key={i} className="gap" /> : <div key={i} className="bar" style={{ width: w, animationDelay: `${i * 70}ms` }} />,
      )}
    </div>
  );
}
