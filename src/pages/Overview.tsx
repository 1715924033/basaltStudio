import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import StatCard from '../components/StatCard';
import RateChart from '../components/RateChart';
import Sparkline from '../components/Sparkline';
import LogTail from '../components/LogTail';
import { useBasaltData } from '../components/StatusBar';
import type { BasaltData } from '../lib/useBasalt';
import { fmtTokens, fmtInt, fmtFixed, fmtGiB, fmtDateTime, fmtCpuName } from '../lib/format';
import type { Point } from '../lib/types';

const CHART_CAP = 90;

export default function Overview() {
  const data = useBasaltData();
  if (!data) return null;
  return <OverviewInner data={data} />;
}

function OverviewInner({ data }: { data: BasaltData }) {
  const snap = data.snapshot;

  // ── Decode 速率:live.tok_s 优先,回退最近请求 / status.last_timings ──
  // requests 为 newest-first(service.py hist[::-1]),取首元素。
  const lastReq = snap?.requests?.[0];
  let decode: number | null = snap?.live?.tok_s ?? null;
  let decodeSrc: string | null = decode != null ? 'live' : null;
  if (decode == null && lastReq?.decode_tok_s != null) {
    decode = lastReq.decode_tok_s;
    decodeSrc = '最近请求';
  }
  if (decode == null && data.status?.last_timings?.predicted_per_second != null) {
    decode = data.status.last_timings.predicted_per_second;
    decodeSrc = '上次请求';
  }
  const bestDecode = snap?.best?.decode?.tok_s;

  // ── Prefill 速率 ──
  // 引擎属性 live.prefill_tok_s_mean 由 PP/PL 进度行设置,但 batch 模式下引擎在
  // generate_batched 入口不重置它(0.7.3 的 process.py 只在非 batch 路径重置),
  // 单块读取(聊天轮的常态)reading 期间没有 PP/PL → 属性残留上一请求的值。
  // 因此 reading 阶段只认「本请求的证据」:槽位行 prefill_done 非 null(当前请求
  // 的 PP/PL 已出现,多块读取)才采信;否则显示「预填充中」占位。引擎侧已补
  // generate_batched 的重置,单块读取期间属性为 null,占位逻辑同样成立。
  // generating 阶段:读完毕时 PL 行写入本请求的平均速率 → 「本请求」。
  // 空闲后回退:最近请求 (prompt_tokens - reused) / prompt_ms → 历史最佳 → 上次请求。
  const liveNow = snap?.live;
  const preLive = liveNow?.prefill_tok_s_mean;
  const rows = snap?.slots ?? [];
  const readRow = rows.find((r) => r.state === 'prefill');
  const genRow = rows.find((r) => r.state === 'decoding');

  let prefill: number | null = null;
  let prefillSrc: string | null = null;
  let prefillNote: string | null = null;
  if (liveNow?.state === 'reading') {
    if (preLive != null && preLive > 0 && readRow?.prefill_done != null) {
      prefill = preLive;
      prefillSrc = '实时';
      prefillNote = `已读 ${fmtInt(readRow.prefill_done)} / ${fmtInt(readRow.prompt_tokens ?? 0)} tok`;
    } else {
      prefillSrc = '预填充中';
      prefillNote =
        liveNow.prompt_tokens != null
          ? `读取 ${fmtInt(liveNow.prompt_tokens)} tok · ${(liveNow.elapsed_s ?? 0).toFixed(1)}s`
          : '预填充中…';
    }
  } else if (liveNow?.state === 'generating' && preLive != null && preLive > 0) {
    // 全复用(0 新读)的请求没有 PL 行,属性可能仍是上一请求的残留 → 用行里的 reused 核对
    const freshNow = genRow ? (genRow.prompt_tokens ?? 0) - (genRow.reused ?? 0) : null;
    if (freshNow == null || freshNow > 0) {
      prefill = preLive;
      prefillSrc = '本请求';
      prefillNote =
        liveNow.prompt_tokens != null
          ? `预填充 ${fmtInt(liveNow.prompt_tokens)} tok · ${(liveNow.elapsed_s ?? 0).toFixed(1)}s`
          : null;
    }
  }
  if (
    prefill == null &&
    lastReq?.prompt_tokens != null &&
    lastReq.prompt_ms != null &&
    lastReq.prompt_ms > 0
  ) {
    const fresh = lastReq.prompt_tokens - (lastReq.reused ?? 0);
    if (fresh > 0) {
      prefill = (fresh / lastReq.prompt_ms) * 1000;
      prefillSrc = '最近请求';
    }
  }
  if (prefill == null && snap?.best?.prefill?.tok_s != null) {
    prefill = snap.best.prefill.tok_s;
    prefillSrc = '历史最佳';
  }
  if (prefill == null && data.status?.last_timings?.prompt_per_second != null) {
    prefill = data.status.last_timings.prompt_per_second;
    prefillSrc = '上次请求';
  }

  // ── Decode 曲线:仅当 live.tok_s 变化且间隔 ≥0.5s 时压入 ──
  const [points, setPoints] = useState<Point[]>([]);
  const lastPushRef = useRef<{ t: number; v: number | null }>({ t: 0, v: null });
  useEffect(() => {
    const v = snap?.live?.tok_s ?? null;
    const now = Date.now();
    const last = lastPushRef.current;
    if (v === last.v && now - last.t < 2000) return; // 同值不重复压入
    if (now - last.t < 500) return; // 节流
    lastPushRef.current = { t: now, v };
    if (v != null && v > 0) {
      setPoints((prev) => [...prev, { t: now, v }].slice(-CHART_CAP));
    }
  }, [snap?.live?.tok_s, snap]);

  const live = snap?.live;
  const slots = live?.slots; // 统计字典(live.slots);snap.slots 是槽位行数组(SlotRow[])
  const totals = snap?.totals ?? data.totals;
  const hw = snap?.hardware;
  const hwStatic = snap?.hardware_static;
  const gpu = hw?.gpus?.[0];
  const gpuName = hwStatic?.gpus?.[0]?.name;
  const engine = snap?.engine;
  const convo = snap?.conversation;

  // ── CPU 曲线:内存/CPU 卡的曲线画 CPU 利用率——内存用量常年一条平线没有动态,
  //    CPU 利用率随负载起伏,实时展示本地运行状态。与 GPU 卡统一:每秒一个点
  //    (同 GPU 历史的采样节奏)、0-100 定标、Sparkline 取最近 60 点 ≈ 60s 窗口。──
  const [cpuHist, setCpuHist] = useState<number[]>([]);
  const cpuLastRef = useRef<number>(0);
  useEffect(() => {
    const v = hw?.cpu ?? null;
    const now = Date.now();
    if (now - cpuLastRef.current < 1000) return;
    cpuLastRef.current = now;
    if (v != null) {
      setCpuHist((prev) => [...prev, v].slice(-CHART_CAP));
    }
  }, [hw?.cpu, hw]);

  // ── 版本更新检查:挂载时查一次 GitHub releases/latest(jesdga95/basalt),
  //    与当前引擎版本比对;拿不到(离线/无 release)就不显示这一行。──
  const [release, setRelease] = useState<{ tag: string; url: string } | null>(null);
  useEffect(() => {
    let alive = true;
    invoke<{ tag_name?: string; html_url?: string } | null>("engine_update")
      .then((r) => {
        if (alive && r?.tag_name) {
          setRelease({ tag: r.tag_name.replace(/^v/, ""), url: r.html_url ?? "" });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const curVer = engine?.version ?? null;
  const verNewer = (a: string, b: string) => {
    const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
    const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
    }
    return false;
  };
  const hasUpdate = release != null && curVer != null && verNewer(release.tag, curVer);

  // 加载进度:中继在线时以 live.load 为准(实时),离线时退回 health(轮询)
  const loadPct =
    (live?.load?.percent != null ? live.load.percent : null) ?? data.health?.percent ?? null;
  const loading = data.relayState
    ? live?.load != null
    : (data.health?.loading ?? false) || (data.health?.percent != null && data.health.percent < 100);

  // VRAM 分段(experts / kv / other,字节)
  const parts = gpu?.vram_parts;
  const memTotal = gpu?.mem_total ?? 0;
  const usedBytes = gpu?.mem_used ?? 0;
  const expertsPct = parts?.experts != null && memTotal > 0 ? (parts.experts / memTotal) * 100 : 0;
  const kvPct = parts?.kv != null && memTotal > 0 ? (parts.kv / memTotal) * 100 : 0;
  const otherPct = parts?.other != null && memTotal > 0 ? (parts.other / memTotal) * 100 : 0;

  const hitRate =
    totals?.prompt != null && totals.prompt > 0 && totals.reused != null
      ? (totals.reused / totals.prompt) * 100
      : null;

  const utilHist = snap?.history?.gpus?.[0]?.util ?? [];

  // 迷你统计行辅助:GiB 数值对 与 温度着色阈值
  const gib = (b: number | null | undefined, d = 1) =>
    b != null && Number.isFinite(b) ? (b / 1024 ** 3).toFixed(d) : '—';
  const tempClass = (t: number | null | undefined, warm: number, hot: number) =>
    t == null ? '' : t >= hot ? ' temp-hot' : t >= warm ? ' temp-warm' : '';

  // 生成阶段中文名(实测:state=reading/phase='reading the prompt' → thinking → answering)
  const phaseLabel =
    live?.state === 'reading' || live?.phase === 'reading the prompt' ? '读提示词'
    : live?.phase === 'thinking' ? '思考中'
    : live?.phase === 'answering' ? '回答中'
    : live?.phase === 'prefill' ? '预填充'
    : live?.phase === 'decode' ? '解码'
    : live?.phase ?? null;

  const genNote =
    live?.state === 'generating' && live.generated != null
      ? `已生成 ${fmtInt(live.generated)} tok` +
        (live.elapsed_s != null ? ` · ${live.elapsed_s.toFixed(1)}s` : '') +
        (live.prompt_tokens != null ? ` · 提示 ${fmtInt(live.prompt_tokens)}` : '')
      : bestDecode != null
        ? `历史最佳 ${fmtFixed(bestDecode, 1)} tok/s`
        : '等待推理…';

  return (
    <div>
      <h1 className="page-title">
        总览
        <span className="muted">
          {data.relayState ? '状态流已连接' : '等待状态流…'}
          {data.relayLogs ? ' · 日志流已连接' : ''}
        </span>
      </h1>

      {loading && loadPct != null && (
        <div className="load-card">
          <span className="load-label">加载模型</span>
          <div className="bar">
            <i style={{ width: `${Math.min(100, loadPct)}%`, background: 'var(--accent)' }} />
          </div>
          <span className="load-pct">{loadPct.toFixed(1)}%</span>
        </div>
      )}

      <div className="cards">
        {/* Decode 速率 */}
        <StatCard
          label="Decode 速率"
          sub={phaseLabel ?? (decodeSrc ? `来源:${decodeSrc}` : undefined)}
          value={
            <span style={decodeSrc === 'live' ? undefined : { color: 'var(--text-dim)' }}>
              {decode != null ? fmtFixed(decode, 1) : '—'}
            </span>
          }
          unit="tok/s"
          note={genNote}
        >
          <div className="bar">
            <i
              className="ok"
              style={{ width: `${decode != null ? Math.min(100, (decode / 220) * 100) : 0}%` }}
            />
          </div>
        </StatCard>

        {/* Prefill 速率 */}
        <StatCard
          label="Prefill 速率"
          sub={prefillSrc ?? undefined}
          value={
            <span style={prefillSrc === '实时' || prefillSrc === '本请求' ? undefined : { color: 'var(--text-dim)' }}>
              {prefill != null ? fmtInt(prefill) : '—'}
            </span>
          }
          unit="tok/s"
          note={prefillNote ?? (lastReq?.prompt_tokens != null ? `最近请求 ${fmtTokens(lastReq.prompt_tokens)} tok` : '等待推理…')}
        >
          <div className="bar">
            <i
              style={{ width: `${prefill != null ? Math.min(100, (prefill / 6000) * 100) : 0}%` }}
            />
          </div>
        </StatCard>

        {/* Token 累计 */}
        <StatCard
          label="Token 累计"
          sub={totals?.since != null ? `自 ${fmtDateTime(totals.since)}` : undefined}
          value={fmtTokens(totals?.prompt)}
          unit="prompt"
          note={`输出 ${fmtTokens(totals?.written)} · 请求 ${fmtInt(totals?.requests)}`}
        />

        {/* 缓存命中 */}
        <StatCard
          label="前缀缓存命中"
          sub="reused / prompt"
          value={hitRate != null ? hitRate.toFixed(1) : '—'}
          unit="%"
          note={totals?.reused != null ? `复用 ${fmtTokens(totals.reused)} / ${fmtTokens(totals.prompt)}` : undefined}
        >
          <div className="bar">
            <i
              className={hitRate != null && hitRate > 50 ? 'ok' : ''}
              style={{ width: `${hitRate != null ? Math.min(100, hitRate) : 0}%` }}
            />
          </div>
        </StatCard>

        {/* GPU:利用率为主值,显存/温度/功耗/SM 进统计行,GPU 利用率历史在此 */}
        <StatCard
          label="GPU"
          sub={gpuName}
          value={gpu?.util != null ? `${gpu.util}` : '—'}
          unit="%"
        >
          <div className="bar">
            <i
              className={gpu?.util != null && gpu.util > 90 ? 'ok' : ''}
              style={{ width: `${gpu?.util != null ? Math.min(100, gpu.util) : 0}%` }}
            />
          </div>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-k">显存</span>
              <span className="stat-v">
                {gib(gpu?.mem_used)} / {gib(gpu?.mem_total, 0)} GiB
              </span>
            </div>
            <div className="stat">
              <span className="stat-k">温度</span>
              <span className={'stat-v' + tempClass(gpu?.temp, 70, 85)}>
                {gpu?.temp != null ? `${gpu.temp}°C` : '—'}
              </span>
            </div>
            <div className="stat">
              <span className="stat-k">功耗</span>
              <span className="stat-v">
                {gpu?.power != null ? fmtFixed(gpu.power, 0) : '—'}
                {gpu?.power_limit != null ? ` / ${fmtFixed(gpu.power_limit, 0)}` : ''} W
              </span>
            </div>
            <div className="stat">
              <span className="stat-k">SM</span>
              <span className="stat-v">
                {gpu?.sm_clock != null ? `${fmtFixed(gpu.sm_clock / 1000, 1)} GHz` : '—'}
              </span>
            </div>
          </div>
          {parts != null && (
            <>
              <div className="segbar">
                <i className="experts" style={{ width: `${expertsPct}%` }} />
                <i className="kv" style={{ width: `${kvPct}%` }} />
                <i className="other" style={{ width: `${otherPct}%` }} />
              </div>
              <div className="legend">
                <span><i style={{ background: '#4c8dff' }} />experts {fmtGiB(parts.experts)}</span>
                <span><i style={{ background: '#67e8f9' }} />kv {fmtGiB(parts.kv)}</span>
                <span><i style={{ background: '#565e68' }} />other {fmtGiB(parts.other)}</span>
              </div>
            </>
          )}
          {utilHist.length > 1 && (
            <div className="spark-pin">
              <Sparkline values={utilHist} />
            </div>
          )}
        </StatCard>

        {/* 内存 / CPU:RAM 主值,利用率/核心/环境进统计行;cpu_temp 有则显示 */}
        <StatCard
          label="内存 / CPU"
          sub={fmtCpuName(hwStatic?.cpu_name) ?? hwStatic?.cpu_name}
          value={hw?.ram_used != null && hw.ram_total != null ? fmtGiB(hw.ram_used) : '—'}
          unit={hw?.ram_total != null ? `/ ${fmtGiB(hw.ram_total, 0)}` : undefined}
          small
        >
          <div className="bar">
            <i
              className={hw?.ram_used != null && hw.ram_total != null && hw.ram_used / hw.ram_total > 0.9 ? 'warn' : ''}
              style={{
                width:
                  hw?.ram_used != null && hw.ram_total != null
                    ? `${Math.min(100, (hw.ram_used / hw.ram_total) * 100)}%`
                    : 0,
              }}
            />
          </div>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-k">CPU</span>
              <span className="stat-v">{hw?.cpu != null ? `${fmtFixed(hw.cpu, 0)}%` : '—'}</span>
            </div>
            {hw?.cpu_temp != null && (
              <div className="stat">
                <span className="stat-k">温度</span>
                <span className={'stat-v' + tempClass(hw.cpu_temp, 80, 90)}>{hw.cpu_temp}°C</span>
              </div>
            )}
            <div className="stat">
              <span className="stat-k">核心</span>
              <span className="stat-v">
                {hwStatic?.cores ?? '?'}C / {hwStatic?.threads ?? '?'}T
              </span>
            </div>
            <div className="stat">
              <span className="stat-k">CUDA</span>
              <span className="stat-v">{hwStatic?.cuda ?? '—'}</span>
            </div>
            <div className="stat">
              <span className="stat-k">驱动</span>
              <span className="stat-v">{hwStatic?.driver ?? '—'}</span>
            </div>
          </div>
          {cpuHist.length > 1 && (
            <div className="spark-pin">
              <span className="spark-tag">CPU</span>
              <Sparkline values={cpuHist} />
            </div>
          )}
        </StatCard>

        {/* 并发 / 队列:slots 主值;会话缓存并进这张卡(原来单独一张太空) */}
        <StatCard
          label="并发 / 队列"
          sub="slots"
          value={slots?.active != null ? `${slots.active}` : '—'}
          unit={`/ ${slots?.total ?? '?'}`}
          small
          note={
            live?.queued != null || slots?.queue_depth != null
              ? `排队 ${live?.queued ?? slots?.queue_depth ?? 0} · ${live?.state ?? '—'}`
              : live?.state ?? '—'
          }
        >
          <div className="stat-row">
            <div className="stat">
              <span className="stat-k">停放</span>
              <span className="stat-v">{convo?.parked ?? 0}</span>
            </div>
            <div className="stat">
              <span className="stat-k">缓存</span>
              <span className="stat-v">{convo?.bytes != null ? fmtGiB(convo.bytes) : '—'}</span>
            </div>
            <div className="stat">
              <span className="stat-k">恢复</span>
              <span className="stat-v">{convo?.restored ?? 0} 次</span>
            </div>
            <div className="stat">
              <span className="stat-k">逐出</span>
              <span className="stat-v">{convo?.evictions ?? 0}</span>
            </div>
          </div>
        </StatCard>

        {/* 引擎:版本 + 更新检查(GitHub releases/latest 对比当前版本) */}
        <StatCard
          label="引擎"
          sub={engine?.model}
          value={engine?.version ?? '—'}
          unit={engine?.quant}
          small
          note={
            engine != null
              ? `kv ${engine.kv ?? '—'} · ctx ${engine.max_context != null ? fmtInt(engine.max_context) : '—'} · ${engine.commit ?? '—'}`
              : undefined
          }
        >
          <div className="stat-row">
            <div className="stat">
              <span className="stat-k">版本</span>
              <span
                className="stat-v"
                style={
                  release == null || curVer == null
                    ? { color: 'var(--text-dim)' }
                    : hasUpdate
                      ? { color: 'var(--accent)' }
                      : { color: 'var(--text-dim)' }
                }
              >
                {release == null || curVer == null
                  ? '—'
                  : hasUpdate
                    ? `更新到 ${release.tag}`
                    : '已是最新版本'}
              </span>
            </div>
          </div>
        </StatCard>

        {/* Decode 曲线 */}
        <div className="card wide">
          <div className="card-head">
            <span className="card-label">Decode 速率曲线(最近 60s)</span>
            <span className="card-sub">
              {points.length > 0 ? `${points.length} 点` : '等待推理…'}
            </span>
          </div>
          <RateChart points={points} window={62} />
        </div>

        {/* 日志 */}
        <LogTail lines={data.logs} />
      </div>
    </div>
  );
}