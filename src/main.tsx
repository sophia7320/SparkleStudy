import { createRoot } from 'react-dom/client';
import App from './App';

document.documentElement.dataset.theme = window.matchMedia('(prefers-color-scheme: light)').matches
  ? 'latte'
  : 'mocha';

createRoot(document.getElementById('root')!).render(<App />);
