import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import './styles/shell.css';
import './styles/agent.css';
import './styles/mail.css';
import './styles/settings.css';
import './styles/accounts.css';

async function start() {
  // `yarn dev` opened in a browser has no Mac behind it. Sample mail stands
  // in, so the screens can be worked on there; no build carries it.
  if ('__TAURI_INTERNALS__' in window) document.documentElement.classList.add('is-desktop');
  else if (import.meta.env.DEV) (await import('./dev/preview')).install();
  const { default: App } = await import('./App');
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void start();
