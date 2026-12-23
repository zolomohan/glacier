import { createContext, useContext, type ReactNode } from 'react';
import { Icon } from './Icon';

/** Whether the sidebar is out of the way, and the way to bring it back. */
export const SidebarControl = createContext<{ hidden: boolean; show: () => void }>({ hidden: false, show: () => {} });

/**
 * The strip along the top of every panel. It moves the window, and when the
 * sidebar is hidden it holds the button that brings it back.
 */
export function PanelHeader({
  children,
  actions,
  plain,
  still = false,
}: {
  children: ReactNode;
  actions?: ReactNode;
  plain?: boolean;
  /** Not at the window's top, so dragging it doesn't move the window. */
  still?: boolean;
}) {
  const sidebar = useContext(SidebarControl);
  return (
    <header className={`panel-head ${plain ? 'is-plain' : ''} ${sidebar.hidden ? 'has-toggle' : ''}`} data-tauri-drag-region={still ? undefined : true}>
      {sidebar.hidden && (
        <button className="round is-md" onClick={sidebar.show} aria-label="Open sidebar" data-tip="Open sidebar" data-tip-key="[">
          <Icon name="panel-left" size={14} strokeWidth={2.2} />
        </button>
      )}
      <div className="panel-title" data-tauri-drag-region={still ? undefined : true}>
        {children}
      </div>
      {actions && <div className="panel-actions">{actions}</div>}
    </header>
  );
}
