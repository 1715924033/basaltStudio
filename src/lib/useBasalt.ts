import { useCallback, useEffect, useRef, useState } from 'react';
import { cmd, on } from './api';
import type {
  Health,
  LogFrame,
  LogLine,
  ServiceEvent,
  StateFrame,
  StateSnapshot,
  StatusPayload,
  Totals,
} from './types';

const LOG_CAP = 800;

export interface BasaltData {
  snapshot: StateSnapshot | null;
  health: Health | null;
  status: StatusPayload | null;
  totals: Totals | null;
  logs: LogLine[];
  relayState: boolean;
  relayLogs: boolean;
  probing: boolean;
  probe: () => Promise<void>;
}

/**
 * 订阅 Rust 侧的 SSE 中继,并补充少量直连轮询:
 * - state/logs:studio://state · studio://service · studio://log
 * - status:uptime 与 last_timings 不在快照里 → 5s 轮询 /v1/status
 * - health:服务刚拉起时的快速判活(快照未到时)→ 随 status 同轮
 * - totals:快照未到时的兜底 → 5s 轮询
 */
export function useBasalt(): BasaltData {
  const [snapshot, setSnapshot] = useState<StateSnapshot | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [relayState, setRelayState] = useState(false);
  const [relayLogs, setRelayLogs] = useState(false);
  const [probing, setProbing] = useState(false);

  // 日志去重 / 断点续传游标
  const cursorRef = useRef(0);
  const instanceRef = useRef('');

  // 轮询用的最新值(避免闭包过期)
  const relayRef = useRef(false);
  relayRef.current = relayState;

  const probe = useCallback(async () => {
    setProbing(true);
    try {
      const out = await cmd.probe();
      setHealth(out.health);
      setStatus(out.status);
      if (out.reachable && !out.health) setHealth(null);
    } catch {
      setHealth(null);
      setStatus(null);
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    void probe();
    const offs: Array<() => void> = [];

    on<StateFrame>('studio://state', (f) => {
      if (f && f.event === 'state' && f.data) {
        // 帧到达即中继在线:connected 那一次性通知可能在本窗注册 listen 之前就
        // 发过了(总览的「等待状态流…」曾因此一直挂着)。断开由 service 事件置回。
        setRelayState(true);
        // 窗口在后台时不整树渲染;回来后下一帧(≤1s)即追上。
        if (document.hidden) return;
        setSnapshot(f.data);
      }
    }).then((u) => offs.push(u));

    on<ServiceEvent>('studio://service', (ev) => {
      if (ev.stream === 'state') setRelayState(ev.connected);
      else if (ev.stream === 'logs') setRelayLogs(ev.connected);
    }).then((u) => offs.push(u));

    on<LogFrame>('studio://log', (f) => {
      if (!f) return;
      // 后台不收:日志流是实时推送,后台期间的行不再补发,回来后从下一帧接上。
      if (document.hidden) return;
      const frame = f as LogFrame & { lines?: LogLine[] };
      if (frame.reset) {
        cursorRef.current = 0;
        instanceRef.current = frame.instance_id ?? '';
      }
      if (frame.instance_id) instanceRef.current = frame.instance_id;
      const newLines = (frame.lines ?? []).filter((l) => Number(l.id) > cursorRef.current);
      if (newLines.length > 0) {
        cursorRef.current = Math.max(...newLines.map((l) => Number(l.id)));
      }
      if (typeof frame.next === 'number') cursorRef.current = Math.max(cursorRef.current, frame.next);
      if (newLines.length > 0) {
        setLogs((prev) => [...prev, ...newLines].slice(-LOG_CAP));
      }
    }).then((u) => offs.push(u));

    // uptime / last_timings 不在快照里 → 无论中继是否在线都轮询;5s 足够
    // (只喂状态栏的运行时长与总览的「上次请求」兜底)。后台整轮跳过。
    const poll = () => {
      if (document.hidden) return;
      void cmd.status().then(setStatus).catch(() => {});
      if (relayRef.current) return; // 快照正常流着时,health/totals 无需兜底
      void cmd.health().then(setHealth).catch(() => {});
      void cmd.totals().then((t) => t && setTotals(t)).catch(() => {});
    };
    const pollTimer = window.setInterval(poll, 5000);
    // 回前台立刻补一轮,不等下个 tick。
    const onVis = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      offs.forEach((u) => u());
      window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [probe]);

  // 快照到达后,totals 以快照为准,停掉轮询兜底
  useEffect(() => {
    if (snapshot?.totals) setTotals(snapshot.totals);
  }, [snapshot]);

  return { snapshot, health, status, totals, logs, relayState, relayLogs, probing, probe };
}