import { createRoot } from 'react-dom/client';
import App from './App';
import OverlayWidget from './components/OverlayWidget';
import './styles.css';

// 悬浮窗与主窗共用一个 bundle：Rust 建窗时带 ?win=overlay（hash 兜底），
// 这里据此切悬浮态；透明窗要在 React 挂载前撤掉 index.html 的内联深色底。
const isOverlay =
  new URLSearchParams(window.location.search).get('win') === 'overlay' ||
  window.location.hash.includes('win=overlay');

if (isOverlay) {
  document.documentElement.style.background = 'transparent';
  document.body.style.background = 'transparent';
}

createRoot(document.getElementById('root')!).render(isOverlay ? <OverlayWidget /> : <App />);