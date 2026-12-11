import { useState, type ReactNode } from 'react';
import StatusBar, { BasaltCtx } from './components/StatusBar';
import { ChatProvider } from './components/ChatProvider';
import { useBasalt } from './lib/useBasalt';
import Overview from './pages/Overview';
import Chat from './pages/Chat';
import ServicePage from './pages/ServicePage';
import SettingsPage from './pages/SettingsPage';

type Page = 'overview' | 'chat' | 'service' | 'settings';

const NavIcon = {
  overview: (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor">
      <path d="M1.5 2.5h5.6v5.6H1.5zM8.9 2.5h5.6v5.6H8.9zM1.5 9.9h5.6v5.6H1.5zM8.9 9.9h5.6v5.6H8.9z" />
    </svg>
  ),
  chat: (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor">
      <path d="M1.8 2.2h12.4c.6 0 1 .4 1 1v7.4c0 .6-.4 1-1 1H6.1l-3.3 2.9c-.3.2-.6 0-.6-.3v-2.6h-.4c-.6 0-1-.4-1-1V3.2c0-.6.4-1 1-1z" />
    </svg>
  ),
  service: (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor">
      <path d="M8 1a3 3 0 0 1 3 3v.6c1.9.7 3.2 2.5 3.2 4.6 0 2.7-2.2 5-5 5H6.8c-2.8 0-5-2.3-5-5 0-2.1 1.3-3.9 3.2-4.6V4a3 3 0 0 1 3-3zm0 1.6c-.8 0-1.4.6-1.4 1.4v1.7l-.6.2c-1.4.4-2.4 1.6-2.4 3.1 0 1.8 1.4 3.2 3.2 3.2h2.4c1.8 0 3.2-1.4 3.2-3.2 0-1.5-1-2.7-2.4-3.1l-.6-.2V4c0-.8-.6-1.4-1.4-1.4z" />
    </svg>
  ),
  settings: (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor">
      <path d="M6.6 1.2h2.8l.4 1.9c.5.2 1 .4 1.4.7l1.8-.8 1.4 2.4-1.4 1.3c.1.3.1.5.1.8s0 .5-.1.8l1.4 1.3-1.4 2.4-1.8-.8c-.4.3-.9.5-1.4.7l-.4 1.9H6.6l-.4-1.9c-.5-.2-1-.4-1.4-.7l-1.8.8-1.4-2.4 1.4-1.3c-.1-.3-.1-.5-.1-.8s0-.5.1-.8L1.6 5.4 3 3l1.8.8c.4-.3.9-.5 1.4-.7zM8 5.6c-1.3 0-2.4 1.1-2.4 2.4S6.7 10.4 8 10.4s2.4-1.1 2.4-2.4S9.3 5.6 8 5.6z" />
    </svg>
  ),
};

/** 数据源 Provider:useBasalt 挂 App 级;children 元素在 App 里只创建一次,
 *  data 变化时只有 Provider 和上下文消费者重渲染,外壳与非消费页面不跟着抖。 */
function BasaltProvider({ children }: { children: ReactNode }) {
  const data = useBasalt();
  return <BasaltCtx.Provider value={data}>{children}</BasaltCtx.Provider>;
}

/** 外壳:页面路由 + 导航 + 状态栏。不消费 BasaltCtx,1Hz 快照碰不到它。 */
function AppShell() {
  const [page, setPage] = useState<Page>('overview');

  return (
    <div className="app">
        <div className="brand">
          <div className="brand-logo">
            <svg width="17" height="17" viewBox="0 0 17 17" fill="none">
              <polyline
                points="1.5,10.5 4.8,10.5 6.2,7.4 7.8,13.2 9.6,5.2 11.4,10.5 15.5,10.5"
                stroke="#0e1116"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <div className="brand-name">
            Basalt Studio
            <small>本地推理控制台</small>
          </div>
        </div>

        <StatusBar />

        <nav className="nav">
          {(
            [
              ['overview', '总览'],
              ['chat', '聊天'],
              ['service', '服务'],
            ] as Array<[Page, string]>
          ).map(([p, label]) => (
            <button
              key={p}
              className={'nav-item' + (page === p ? ' active' : '')}
              onClick={() => setPage(p)}
            >
              {NavIcon[p]}
              {label}
            </button>
          ))}
          <div className="nav-spacer" />
          <button
            className={'nav-item' + (page === 'settings' ? ' active' : '')}
            onClick={() => setPage('settings')}
          >
            {NavIcon.settings}
            设置
            <span className="nav-badge">v0.1</span>
          </button>
        </nav>

        <main className={'main' + (page === 'chat' ? ' main--chat' : '')}>
          {page === 'overview' && <Overview />}
          {page === 'chat' && <Chat />}
          {page === 'service' && <ServicePage />}
          {page === 'settings' && <SettingsPage />}
        </main>
      </div>
  );
}

export default function App() {
  return (
    <BasaltProvider>
      <ChatProvider>
        <AppShell />
      </ChatProvider>
    </BasaltProvider>
  );
}