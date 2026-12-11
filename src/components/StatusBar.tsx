import { useBasalt } from '../lib/useBasalt';
import { fmtDur, fmtGiB } from '../lib/format';
import type { BasaltData } from '../lib/useBasalt';
import { createContext, useContext } from 'react';

export const BasaltCtx = createContext<BasaltData | null>(null);
export const useBasaltData = () => useContext(BasaltCtx);

/** App 层持有数据源,状态栏只做展示。 */
export default function StatusBar() {
  const data = useBasaltData();
  if (!data) return <div className="statusbar" />;
  return <StatusBarInner data={data} />;
}

function StatusBarInner({ data }: { data: BasaltData }) {
  const { snapshot, health, status, relayState, probing, probe } = data;

  // 中继在线时以快照(live.load)为准,离线时退回 health 轮询值
  const liveLoading = snapshot?.live?.load != null;
  const loading = relayState
    ? liveLoading
    : (health?.loading ?? false) || (health?.percent != null && health.percent < 100);
  const loaded = health?.loaded ?? status?.loaded ?? snapshot?.startup?.state === 'ready';

  let phase: 'offline' | 'loading' | 'running' | 'idle' | 'connecting';
  if (!relayState) {
    phase = loading ? 'connecting' : health ? (loaded ? 'running' : 'idle') : 'offline';
  } else if (loading) {
    phase = 'loading';
  } else if (loaded) {
    phase = 'running';
  } else {
    phase = 'idle';
  }

  const phaseText = {
    offline: '离线',
    connecting: '连接中',
    loading: '加载模型',
    running: '运行中',
    idle: '待机',
  }[phase];

  const model = health?.model ?? status?.model ?? snapshot?.engine?.model ?? '—';
  const version = snapshot?.engine?.version;
  const uptime = status?.uptime_s;
  const mem = snapshot?.hardware?.ram_used;
  const loadPctChip = snapshot?.live?.load?.percent ?? health?.percent ?? null;

  return (
    <div className="statusbar">
      <div className="status-main">
        <span className={'status-dot ' + (phase === 'connecting' ? 'idle' : phase)} />
        <span className="status-phase">{phaseText}</span>
        <span className="status-sub">
          {model}
          {version ? ` · 引擎 ${version}` : ''}
          {mem != null ? ` · 内存 ${fmtGiB(mem)}` : ''}
        </span>
      </div>
      <div className="statusbar-right">
        {phase === 'loading' && loadPctChip != null && (
          <span className="chip">
            <b>{loadPctChip.toFixed(0)}%</b>
          </span>
        )}
        {snapshot?.live?.tok_s != null && (
          <span className="chip" style={{ color: 'var(--ok)' }}>
            <b>{snapshot.live.tok_s!.toFixed(1)}</b> tok/s
          </span>
        )}
        {uptime != null && uptime > 0 && (
          <span className="chip">运行 <b>{fmtDur(uptime)}</b></span>
        )}
        <span className="chip">127.0.0.1:<b>8080</b></span>
        <button className="icon-btn" title="重新探测" onClick={() => void probe()}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="currentColor"
            style={probing ? { animation: 'pulse 0.9s ease-in-out infinite' } : undefined}
          >
            <path d="M8 2.4a5.6 5.6 0 1 0 5.6 5.6h1.6A7.2 7.2 0 1 1 8 .8v1.6z" />
            <path d="M8 .2 11 2.6 8 5z" />
          </svg>
        </button>
      </div>
    </div>
  );
}