import './styles/index.css';
import { createApp } from './app/createApp';

function boot(): void {
  const app = createApp();
  window.addEventListener(
    'beforeunload',
    () => {
      app.dispose();
    },
    { once: true }
  );
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
