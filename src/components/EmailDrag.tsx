import { Icon } from './Icon';
import { DROP, useDrag } from '../lib/dragEmail';
import { selectionLabel } from '../lib/chat';

/** What's being dragged, under the pointer. With the agent put away, a
 *  place to drop it comes up where the agent would be. */
export function EmailDrag({ agentShown, floating }: { agentShown: boolean; floating: boolean }) {
  const drag = useDrag();
  if (!drag) return null;
  const folder = drag.carrying.emails.length === 0;
  // Over the agent it hangs to the left, clear of the words and the window's edge.
  const at = drag.over ? `translate(calc(${drag.x - 10}px - 100%), ${drag.y + 14}px)` : `translate(${drag.x + 12}px, ${drag.y + 10}px)`;
  return (
    <>
      {!agentShown && (
        <div className={`email-drop is-edge ${floating ? 'is-corner' : ''}`} {...DROP}>
          <DropHint over={drag.over} />
        </div>
      )}
      <div className="email-ghost" style={{ transform: at }}>
        <Icon name={folder ? 'folder' : 'mail'} size={14} strokeWidth={2.2} />
        <span>{selectionLabel(drag.carrying)}</span>
      </div>
    </>
  );
}

/** Covers the agent while something is in the air. */
export function AgentDrop() {
  const drag = useDrag();
  if (!drag) return null;
  return (
    <div className="email-drop">
      <DropHint over={drag.over} />
    </div>
  );
}

function DropHint({ over }: { over: boolean }) {
  return (
    <div className={`email-drop-hint ${over ? 'is-over' : ''}`}>
      <Icon name="plus" size={18} />
      {over ? 'Let go to add it to the chat' : 'Drop here to ask about it'}
    </div>
  );
}
