import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import './styles/home-live.css';
import './styles/fleet.css';
import './styles/members.css';
import './styles/ambient-audio.css';

// Feed the pointer position to the gold dot spotlight in the site backdrop (index.css).
if (!window.matchMedia('(pointer: coarse)').matches) {
  let frame = 0, x = 0, y = 0;
  window.addEventListener('pointermove', event => {
    x = event.clientX; y = event.clientY;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      document.documentElement.style.setProperty('--spot-x', `${x}px`);
      document.documentElement.style.setProperty('--spot-y', `${y}px`);
    });
  }, {passive: true});
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
