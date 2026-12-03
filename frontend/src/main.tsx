import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './app/App';

try {
  const t = localStorage.getItem('prebase_theme');
  const scheme = t === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = scheme;
  document.documentElement.style.colorScheme = scheme;
} catch {
  // Ignore storage restrictions
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

