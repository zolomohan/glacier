/**
 * Glacier's mark: two peaks over their waterline, in a circle. Drawn in
 * outline only, so it can stand very large behind the chat's greeting and
 * very small on a card.
 */
export function Mark({ size, className }: { size: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 100 100" fill="none" stroke="currentColor" aria-hidden>
      <MarkLines />
    </svg>
  );
}

function MarkLines() {
  return (
    <g vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round">
      <circle cx="50" cy="50" r="49.4" />
      <path d="M8.6 77 41 19 57.5 48.5 64 38.5 91.4 77Z" />
      <path d="M30.4 38 36 42.5 41 36.5 46 42.5 52.6 39.8" />
      <path d="M12.9 82.6H87.1M20.2 89.2H79.8" />
    </g>
  );
}

/** The sidebar card's picture: the mark among circles on a ruled ground. */
export function CardArt() {
  return (
    <svg className="card-art" viewBox="0 0 198 104" fill="none" stroke="currentColor" aria-hidden>
      <path className="is-faint" d="M0 23.5H198M0 80.5H198M12.5 0V104M41.5 0V104M69.5 0V104M99 0V104M127.5 0V104M157 0V104M185.5 0V104" />
      <circle cx="41" cy="52" r="28.5" />
      <ellipse cx="142" cy="52" rx="14.4" ry="28.5" />
      <ellipse cx="171" cy="52" rx="14.4" ry="28.5" />
      <g className="is-bright" transform="translate(70 23.5) scale(.57)">
        <MarkLines />
      </g>
    </svg>
  );
}
