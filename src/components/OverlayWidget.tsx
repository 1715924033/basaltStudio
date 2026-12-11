import { useEffect, useState } from 'react';
import { cmd } from '../lib/api';
import { fmtInt } from '../lib/format';
import type { LiveInfo, SlotRow } from '../lib/types';

/** 相位中文名(与总览同一口径)。 */
function phaseText(state?: string | null, phase?: string | null): string | null {
  if (state === 'reading' || phase === 'reading the prompt') return '读提示词';
  if (phase === 'thinking') return '思考中';
  if (phase === 'answering') return '回答中';
  if (phase === 'prefill') return '预填充';
  if (phase === 'decode') return '解码';
  return phase ?? null;
}

/** 中继直推的紧凑帧(overlay::push_state 的 eval 载荷)。 */
interface OvlPush {
  connected?: boolean;
  live?: LiveInfo;
  slots?: SlotRow[];
}

declare global {
  interface Window {
    __ovlState?: (d: OvlPush) => void;
  }
}

/**
 * 速率悬浮窗(独立 webview,?win=overlay):生成 / 填充两个速率。
 * 数据不走 tauri 事件总线——SSE 中继在 Rust 侧每帧直接 eval 推给本窗:
 * window.__ovlState({ connected, live, slots })。connected 帧当心跳
 * (一次性连接通知在本窗注册之前就发过了,不可靠)。
 */
export default function OverlayWidget() {
  const [tok, setTok] = useState<number | null>(null);
  const [prefill, setPrefill] = useState<number | null>(null);
  const [phase, setPhase] = useState<string | null>(null);
  const [loading, setLoading] = useState<number | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const handle = (d: OvlPush) => {
      if (d.connected === false) {
        setConnected(false);
        return;
      }
      // 收到帧即中继在线。
      setConnected(true);
      const live = d.live;
      const reading =
        live?.state === 'reading' ||
        live?.phase === 'reading the prompt' ||
        (d.slots ?? []).some((r) => r.state === 'prefill');
      // 空值不抹掉已显示的数:只在非空时更新,空闲/非读取期留着最后一个观测值。
      const t = live?.tok_s;
      if (t != null) setTok(t);
      // 填充速率只在读取期间更新(与总览卡同一守卫),期间取实时均值。
      const pm = live?.prefill_tok_s_mean;
      if (reading && pm != null && pm > 0) setPrefill(pm);
      setPhase(reading ? '读提示词' : phaseText(live?.state, live?.phase));
      const pct = live?.load?.percent;
      setLoading(pct != null && pct < 100 ? pct : null);
    };
    window.__ovlState = handle;
    return () => {
      delete window.__ovlState;
    };
  }, []);

  const head = !connected
    ? '未连接'
    : loading != null
      ? `加载 ${loading.toFixed(0)}%`
      : (phase ?? '空闲');
  const dot = !connected ? 'off' : loading != null || phase != null ? 'on' : 'idle';

  return (
    <div className="overlay-root">
      <div className="overlay-pill">
        <div className="overlay-head" data-tauri-drag-region>
          <span className={'overlay-dot ' + dot} />
          <span className="overlay-phase">{head}</span>
        </div>
        <button
          className="overlay-close"
          title="关闭悬浮窗"
          onClick={() => void cmd.overlaySet(false)}
        >
          ×
        </button>
        <div className="overlay-row" data-tauri-drag-region>
          <span className="overlay-label">生成</span>
          <span className="overlay-val">
            {tok != null ? tok.toFixed(1) : '—'}
            <small>tok/s</small>
          </span>
        </div>
        <div className="overlay-row" data-tauri-drag-region>
          <span className="overlay-label">填充</span>
          <span className={'overlay-val' + (prefill != null ? '' : ' dim')}>
            {prefill != null ? fmtInt(prefill) : '—'}
            <small>tok/s</small>
          </span>
        </div>
      </div>
    </div>
  );
}