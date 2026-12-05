import { createRoot } from 'react-dom/client';
import { App } from './App';
import '@xterm/xterm/css/xterm.css';
import './theme/tokens.css';
import './styles.css';
import { applyTheme, cachedTheme } from './theme/applyTheme';

applyTheme(cachedTheme());

createRoot(document.getElementById('root')!).render(<App />);
