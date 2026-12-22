import { Icon } from './Icon';
import { DROP, useDrag } from '../lib/dragEmail';

/** The email being dragged, under the pointer. With the agent put away, a
 *  place to drop it comes up where the agent would be. */
export function EmailDrag({ agentShown }: { agentShown: boolean }) {
  const drag = useDrag();
  if (!drag) return null;
  // Over the agent it hangs to the left, clear of the words and the window's edge.
  const at = drag.over ? `translate(calc(${drag.x - 10}px - 100%), ${drag.y + 14}px)` : `translate(${drag.x + 12}px, ${drag.y + 10}px)`;
  return (
    <>
      {!agentShown && (
        <div className="email-drop is-edge" {...DROP}>
          <DropHint over={drag.over} />
        </div>
      )}
      <div className="email-ghost" style={{ transform: at }}>
        <Icon name="mail" size={14} strokeWidth={2.2} />
        <span>
          {drag.email.from}: {drag.email.subject || '(no subject)'}
        </span>
      </div>
    </>
  );
}

/** Covers the agent while an email is in the air. */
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
      <Icon name="mail" size={18} />
      {over ? 'Let go to add it to the chat' : 'Drop here to ask about it'}
    </div>
  );
}
