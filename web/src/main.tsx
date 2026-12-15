import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { startChat } from './lib/chatStore';
import { startLive } from './lib/live';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';

startLive();
startChat();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
