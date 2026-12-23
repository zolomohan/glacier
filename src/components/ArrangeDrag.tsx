import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { useArranging } from '../lib/dragEmail';

/** Part of the sidebar on its way to another place there: it follows the
 *  pointer, with a line where it would land. */
export function ArrangeDrag() {
  const drag = useArranging();
  if (!drag?.moving) return null;
  const { moving, landing } = drag;
  // On the body, as the sliding sidebar would carry fixed things along with it.
  return createPortal(
    <>
      {landing && <div className="nav-landing" style={{ top: landing.y, left: landing.left, width: landing.width }} />}
      <div className="email-ghost" style={{ transform: `translate(${drag.x + 12}px, ${drag.y + 10}px)` }}>
        {moving.icon && <Icon name={moving.icon} size={14} strokeWidth={2.2} />}
        <span>{moving.label}</span>
      </div>
    </>,
    document.body,
  );
}
