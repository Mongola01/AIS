import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'leaflet/dist/leaflet.css';
import './styles/tokens.css';
import './styles/global.css';
import App from './app/App';

const el = document.getElementById('root');
if (!el) throw new Error('Root element missing');
createRoot(el).render(<StrictMode><App /></StrictMode>);
