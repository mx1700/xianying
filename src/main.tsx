import { createRoot } from 'react-dom/client';
import '@fontsource-variable/noto-serif-sc/index.css';
import '@fontsource-variable/noto-sans-sc/index.css';
import './styles.css';
import App from './App';

const container = document.getElementById('root');
if (container) createRoot(container).render(<App />);
