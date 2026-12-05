import { createRoot } from 'react-dom/client';
import { App } from './App';
import '@xterm/xterm/css/xterm.css';
import './theme/tokens.css';
import './styles.css';
import { applyTheme, cachedTheme } from './theme/applyTheme';
import { APP_DISPLAY_NAME } from '@shared/appInfo';

document.title = APP_DISPLAY_NAME;

applyTheme(cachedTheme());

createRoot(document.getElementById('root')!).render(<App />);
