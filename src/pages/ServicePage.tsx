import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { BasaltCtx } from '../components/StatusBar';
import { cmd, on } from '../lib/api';
import type {
  CatalogModel,
  CatalogOut,
  ConvertEvent,
  FolderCheck,
  Health,
  LocalModelsOut,
  ModelAddOut,
  ModelInfo,
  Settings,
  InstallOut,
  UpdateCheckOut,
  UpdateProgress,
  UpdateResult,
} from '../lib/types';

/**
 * 服务与模型(请求 16 重排):四张卡,从上到下——
 *  ① 服务状态:启停 + /health 2s 轮询(加载中带进度条);
 *  ② 模型:配置里的模型清单 + 「加载模型」流程——选文件夹 → 校验(缺什么报什么)
 *     → 现成 .basalt 直接加入配置,checkpoint 则 basalt 自转(输出流式回显)
 *     → 写进 config models[] → 重启服务加载;
 *  ③ 推荐:docs/models/models.json 目录 × 本机硬件(卡数/显存/内存)适配度,
 *     pack 链接走 HF,直连不通时给 hf-mirror 镜像;
 *  ④ 引擎升级:检查 / 进度 / 应用(原样保留)。
 */

const STATUS_TEXT: Record<string, string> = {
  loaded: '已加载',
  loading: '加载中',
  unloaded: '未加载',
  failed: '启动失败',
  starting: '启动中',
};

const gib = (b: number) => (b / 1024 ** 3).toFixed(1);

/** 模型行状态徽章:configIndex 对位状态流 models 行(同序),取加载状态。 */
function ModelBadge({ file, rows }: { file: { configIndex: number | null }; rows: ModelInfo[] }) {
  const dim = { color: 'var(--text-dim)', borderColor: 'var(--border)' } as const;
  if (file.configIndex == null) {
    return (
      <span className="badge" style={dim}>
        未配置
      </span>
    );
  }
  const row = rows[file.configIndex];
  const v = row?.status?.value;
  if (!v) {
    return (
      <span className="badge" style={dim}>
        配置 #{file.configIndex + 1}
      </span>
    );
  }
  const color =
    v === 'loaded' ? 'var(--ok)' : v === 'unloaded' ? 'var(--text-dim)' : 'var(--warn)';
  return (
    <span className="badge" style={{ color, borderColor: color }}>
      {(STATUS_TEXT[v] ?? v) + (row?.asleep ? ' · 停放' : '')}
    </span>
  );
}

// ─────────────────────────── 推荐适配度 ───────────────────────────

interface Fit {
  level: 'ok' | 'tight' | 'over' | 'multi' | 'nopack' | 'unknown';
  text: string;
  color: string;
}

/** 单机适配:卡数够不够 → pack 体积对显存(dense)或显存+内存(MoE experts 卸载)。 */
function fitOf(e: CatalogModel, gpus: number, vram: number | null, ram: number | null): Fit {
  if (e.maxGpus > gpus) {
    return { level: 'multi', text: `需 ${e.maxGpus} 卡`, color: 'var(--text-dim)' };
  }
  if (e.pack == null) {
    return { level: 'nopack', text: '无 pack · 自转', color: 'var(--warn)' };
  }
  const size = e.packGibMin ?? e.packGibMax;
  if (size == null) {
    return { level: 'unknown', text: '', color: 'var(--text-dim)' };
  }
  if (e.kind === 'moe' && e.expertsInRam) {
    const pool = vram != null && ram != null ? vram + ram : null;
    if (pool == null) {
      return { level: 'unknown', text: `${size.toFixed(0)} GB`, color: 'var(--text-dim)' };
    }
    if (size <= pool * 0.95) {
      return { level: 'ok', text: '显存+内存装得下', color: 'var(--ok)' };
    }
    return { level: 'over', text: '超显存+内存', color: 'var(--err)' };
  }
  if (vram == null) {
    return { level: 'unknown', text: `${size.toFixed(0)} GB`, color: 'var(--text-dim)' };
  }
  if (size <= vram * 0.9) {
    return { level: 'ok', text: '显存装得下', color: 'var(--ok)' };
  }
  if (size <= vram * 1.6) {
    return { level: 'tight', text: '略超显存', color: 'var(--warn)' };
  }
  return { level: 'over', text: '超显存', color: 'var(--err)' };
}

const FIT_ORDER: Record<Fit['level'], number> = {
  ok: 0,
  tight: 1,
  nopack: 2,
  over: 3,
  multi: 4,
  unknown: 5,
};

/** 松散匹配:一段文本里命中目录 id 的 2 个以上 token 即算(Qwen4-35B-A3B-Uncensored → Qwen4-35B-A3B)。 */
function matchCatalog(text: string, entries: CatalogModel[]): CatalogModel | null {
  const t = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  let best: CatalogModel | null = null;
  let bestScore = 0;
  for (const e of entries) {
    const tokens = e.id.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 1);
    const score = tokens.filter((x) => t.includes(x)).length;
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return bestScore >= 2 ? best : null;
}

const INPUT_ICON: Record<string, string> = { text: '文', image: '图', video: '视' };

// ─────────────────────────── 加载流程状态机 ───────────────────────────

type Flow =
  | { phase: 'checking' }
  | { phase: 'report'; check: FolderCheck }
  | { phase: 'converting'; dir: string; outPath: string; lines: string[]; done: ConvertEvent | null; t0: number; match: string; visionHint: boolean }
  | { phase: 'adding'; path: string }
  | { phase: 'added'; out: ModelAddOut; path: string };

export default function ServicePage() {
  const data = useContext(BasaltCtx);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [busy, setBusy] = useState<'start' | 'stop' | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    cmd.settingsGet().then(setSettings).catch(() => {});
  }, []);

  // 2s 判活:/health 有应答 = 运行中;挂了就当停了。
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      if (document.hidden) return; // 后台不空转,回前台下个 tick 接上
      try {
        const h = await cmd.health();
        if (alive) setHealth(h);
      } catch {
        if (alive) setHealth(null);
      }
    };
    void poll();
    const t = window.setInterval(poll, 2000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);

  // 本地模型清单:读配置(不扫盘),刷新按钮重读。
  const [local, setLocal] = useState<LocalModelsOut | null>(null);
  const refreshLocal = useCallback(() => {
    setLocal(null);
    cmd
      .localModels()
      .then(setLocal)
      .catch(() => setLocal({ dir: null, models: [] }));
  }, []);
  useEffect(() => {
    refreshLocal();
  }, [refreshLocal]);
  const modelRows: ModelInfo[] = data?.snapshot?.models ?? [];

  // ── 推荐目录 + 硬件 ──
  const [catalog, setCatalog] = useState<CatalogOut | null>(null);
  useEffect(() => {
    cmd.modelCatalog().then(setCatalog).catch(() => {});
  }, []);
  const hw = data?.snapshot?.hardware;
  const gpus = hw?.gpus?.length ?? data?.snapshot?.hardware_static?.gpus?.length ?? 1;
  const vram =
    hw?.gpus?.[0]?.mem_total != null ? hw.gpus[0].mem_total / 1024 ** 3 : null;
  const ram = hw?.ram_total != null ? hw.ram_total / 1024 ** 3 : null;

  // ── 加载模型流程 ──
  const [flow, setFlow] = useState<Flow | null>(null);
  const [flowErr, setFlowErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [alias, setAlias] = useState('');
  const logRef = useRef<HTMLDivElement>(null);

  // 转换输出流:只在 converting 相位接行;done 帧落定。行里出现 vision/mmproj
  // 分节 = 输出文件带视觉投影 → 写配置时带 vision: dynamic(Qwen4/Gemma4 这类
  // in-engine 方言只认 dynamic,少了它图像输入直接丢)。
  useEffect(() => {
    let alive = true;
    const offs: Array<() => void> = [];
    void on<ConvertEvent>('studio://convert', (ev) => {
      if (!alive) return;
      setFlow((f) => {
        if (f?.phase !== 'converting') return f;
        if (ev.kind === 'done') return { ...f, done: ev };
        if (ev.line != null) {
          const visionHint = f.visionHint || /vision\/mmproj/i.test(ev.line);
          return { ...f, lines: [...f.lines, ev.line].slice(-80), visionHint };
        }
        return f;
      });
    }).then((u) => offs.push(u));
    return () => {
      alive = false;
      offs.forEach((u) => u());
    };
  }, []);

  // 转换中每秒重绘一次(安静期也有计时)。
  const converting = flow?.phase === 'converting' && flow.done == null;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!converting) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(t);
  }, [converting]);

  // 日志滚到底。
  const lineCount = flow?.phase === 'converting' ? flow.lines.length : 0;
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lineCount, tick]);

  const pickFolder = async () => {
    setFlowErr(null);
    let dir: string | null = null;
    try {
      dir = await cmd.pickFolder();
    } catch (e) {
      setFlowErr(`文件夹选择失败:${String(e)}`);
      return;
    }
    if (!dir) return; // 用户取消
    setSel(null);
    setAlias('');
    setFlow({ phase: 'checking' });
    try {
      const check = await cmd.modelCheckFolder(dir);
      setFlow({ phase: 'report', check });
      setSel(check.basalt.length > 0 ? check.basalt[0].name : null);
      setAlias(
        check.modelName ??
          check.basalt[0]?.name.replace(/\.basalt$/i, '') ??
          '',
      );
    } catch (e) {
      setFlow(null);
      setFlowErr(`校验失败:${String(e)}`);
    }
  };

  const doConvert = async (dir: string, match: string) => {
    setFlowErr(null);
    try {
      const started = await cmd.modelConvert(dir, undefined, alias.trim() || undefined);
      setFlow({
        phase: 'converting',
        dir,
        outPath: started.outPath,
        lines: [],
        done: null,
        t0: Date.now(),
        match,
        visionHint: false,
      });
    } catch (e) {
      setFlowErr(`转换启动失败:${String(e)}`);
    }
  };

  const doCancelConvert = async () => {
    try {
      await cmd.modelConvertCancel();
    } catch {
      /* 已经结束了 */
    }
  };

  const doAdd = async (path: string, matchText: string, visionHint = false) => {
    setFlowErr(null);
    setFlow({ phase: 'adding', path });
    try {
      // 视觉判定:推荐目录匹配上且吃图像,或转换输出里见过 vision/mmproj 分节。
      const m = matchCatalog(matchText, catalog?.entries ?? []);
      const vision = (m != null && m.input.includes('image')) || visionHint ? 'dynamic' : undefined;
      const out = await cmd.modelAdd(path, {
        alias: alias.trim() || undefined,
        vision,
        maxContext: undefined,
      });
      setFlow({ phase: 'added', out, path });
      refreshLocal();
      // 重启服务加载:停 → 拉起(服务卡的加载进度条跟着走)。
      try {
        await cmd.serviceStop();
        await cmd.serviceStart();
      } catch (e) {
        setFlowErr(`重启服务失败(配置已写入,手动重启即可):${String(e)}`);
      }
    } catch (e) {
      setFlow(null);
      setFlowErr(`写入配置失败:${String(e)}`);
    }
  };

  // ── 引擎升级:检查 + 进度事件 + 应用。 ──
  const [check, setCheck] = useState<UpdateCheckOut | null>(null);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [result, setResult] = useState<UpdateResult | null>(null);

  // ── 首装:在不在探测 + 进度 + 结果 + 安装根。 ──
  const [present, setPresent] = useState<boolean | null>(null);
  const [iprog, setIprog] = useState<UpdateProgress | null>(null);
  const [ires, setIres] = useState<InstallOut | null>(null);
  const [ibusy, setIbusy] = useState(false);
  const [iroot, setIroot] = useState('');
  const current = data?.snapshot?.engine?.version ?? null;

  useEffect(() => {
    let alive = true;
    const offs: Array<() => void> = [];
    void on<UpdateProgress>('studio://update', (p) => {
      if (alive) setProgress(p);
    }).then((u) => offs.push(u));
    void on<UpdateProgress>('studio://install', (p) => {
      if (alive) setIprog(p);
    }).then((u) => offs.push(u));
    void cmd
      .basaltPresent()
      .then((p) => {
        if (alive) setPresent(p);
      })
      .catch(() => {
        if (alive) setPresent(true);
      });
    void cmd
      .engineUpdateCheck()
      .then((c) => {
        if (alive) setCheck(c);
      })
      .catch(() => {});
    return () => {
      alive = false;
      offs.forEach((u) => u());
    };
  }, []);

  const norm = (v: string | null) => (v ?? '').replace(/^v/, '');
  const outdated = check?.latest != null && norm(check.latest) !== norm(current);

  const doUpgrade = async () => {
    if (
      !window.confirm(
        `升级引擎到 ${check?.latest ?? '?'}?服务会停一次(约 40 秒,含模型重载),旧版自动备份,起不来自动回滚。`,
      )
    ) {
      return;
    }
    setProgress(null);
    setResult(null);
    try {
      const r = await cmd.engineUpdateApply();
      setProgress(null);
      setResult(r);
    } catch (e) {
      setProgress(null);
      setResult({ ok: false, to: null, rolledBack: false, message: `升级失败:${String(e)}` });
    }
  };

  const doInstall = async () => {
    if (
      !window.confirm(
        `装 basalt 到 ${iroot.trim() || '程序目录下的 basalt 文件夹'}?下载 release 包 → 解压 → 建 venv → 装 Python 依赖,首次几分钟。`,
      )
    ) {
      return;
    }
    setIbusy(true);
    setIprog(null);
    setIres(null);
    try {
      const r = await cmd.basaltInstall(iroot.trim() || null);
      setIres(r);
      if (r.ok) {
        setPresent(true);
        void cmd.settingsGet().then(setSettings).catch(() => {});
      }
    } catch (e) {
      setIres({ ok: false, root: '', tag: null, message: `安装失败:${String(e)}` });
    } finally {
      setIbusy(false);
      setIprog(null);
    }
  };

  const running = health != null;
  const loading = health?.loading === true;
  const percent = health?.percent ?? null;

  const start = async () => {
    setBusy('start');
    setMsg(null);
    try {
      const out = await cmd.serviceStart();
      setMsg(
        out.already
          ? `服务已在运行(pid ${out.pid ?? '?'})`
          : `已拉起 pid ${out.pid ?? '?'}——模型加载中,/health 翻绿即就绪`,
      );
    } catch (e) {
      setMsg(`启动失败:${String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    if (
      !window.confirm('停止本地 Basalt 服务?整棵进程树会被收掉(显存由系统回收),聊天/总览随之断连。')
    ) {
      return;
    }
    setBusy('stop');
    setMsg(null);
    try {
      const out = await cmd.serviceStop();
      setMsg(out.stopped ? `已停止(pid ${out.pid ?? '?'})` : '服务未在运行');
    } catch (e) {
      setMsg(`停止失败:${String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const stateText = running ? (loading ? '加载中' : '运行中') : '已停止';
  const stateColor = running ? (loading ? 'var(--warn)' : 'var(--ok)') : 'var(--text-dim)';
  const hintStyle = { color: 'var(--text-dim)', fontSize: 12 } as const;

  // 推荐排序:适配度档位 → 体积升序。
  const recRows = (catalog?.entries ?? [])
    .map((e) => ({ e, fit: fitOf(e, gpus, vram, ram) }))
    .sort((a, b) => {
      const d = FIT_ORDER[a.fit.level] - FIT_ORDER[b.fit.level];
      if (d !== 0) return d;
      const sa = a.e.packGibMin ?? 0;
      const sb = b.e.packGibMin ?? 0;
      return sa - sb;
    });

  return (
    <div>
      <h1 className="page-title">服务与模型</h1>

      {/* ⓪ 首装:机器上没 basalt → GitHub release 一键装 */}
      {(present === false || ibusy || ires != null) && (
        <div className="card" style={{ maxWidth: 720 }}>
          <div className="card-head" style={{ marginBottom: 0 }}>
            <span className="card-label">没检测到 Basalt</span>
            <span className="card-sub">首装 · GitHub release</span>
          </div>
          {iprog != null ? (
            <div style={{ marginTop: 10 }}>
              <div style={hintStyle}>{iprog.message}</div>
              {iprog.percent != null && (
                <div className="bar" style={{ marginTop: 8 }}>
                  <i
                    className="warn"
                    style={{ width: `${Math.min(100, Math.max(1, iprog.percent))}%` }}
                  />
                </div>
              )}
            </div>
          ) : ires != null ? (
            <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 12 }}>
              <span
                style={{ ...hintStyle, color: ires.ok ? 'var(--ok)' : 'var(--warn)' }}
              >
                {ires.message}
              </span>
              {!ires.ok && (
                <button className="btn small" onClick={() => void doInstall()}>
                  重试
                </button>
              )}
              {ires.ok && (
                <button className="btn small" onClick={() => setIres(null)}>
                  知道了
                </button>
              )}
            </div>
          ) : (
            <div style={{ marginTop: 10 }}>
              <div style={hintStyle}>
                机器上没找到 basalt.exe(查过:运行中的进程、常见安装根、PATH)。一键装:下载
                release 包 → 解压 bin/serve/tools → 建 venv → 装 Python 依赖 → 登记路径;config
                已在盘上就顺带起服务。需要机器上有 Python 3.10+。
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  marginTop: 10,
                  flexWrap: 'wrap',
                }}
              >
                <button
                  className="btn primary small"
                  onClick={() => void doInstall()}
                  disabled={ibusy}
                >
                  安装 basalt
                </button>
                <input
                  value={iroot}
                  onChange={(e) => setIroot(e.target.value)}
                  placeholder="安装到(默认 程序目录\basalt)"
                  style={{ width: 260 }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* ① 服务状态 */}
      <div className="card" style={{ maxWidth: 720 }}>
        <div className="card-head" style={{ marginBottom: 0 }}>
          <span className="card-label">服务状态</span>
          <span style={{ ...hintStyle, display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="badge" style={{ color: stateColor, borderColor: stateColor }}>
              {stateText}
            </span>
            <span>
              {settings ? `${settings.host}:${settings.port}` : '—'}
              {running && data?.relayState ? ' · SSE 已连' : ''}
            </span>
          </span>
        </div>

        {loading && (
          <div className="bar" style={{ marginBottom: 12 }}>
            <i
              className="warn"
              style={{ width: `${percent != null ? Math.min(100, Math.max(0, percent)) : 2}%` }}
            />
          </div>
        )}

        <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 10 }}>
          <button
            className="btn primary"
            onClick={() => void start()}
            disabled={busy != null || running || present === false}
          >
            {busy === 'start' ? '启动中…' : '启动服务'}
          </button>
          <button
            className="btn"
            onClick={() => void stop()}
            disabled={busy != null || !running}
          >
            {busy === 'stop' ? '停止中…' : '停止服务'}
          </button>
        </div>
        {msg && <div style={{ ...hintStyle, marginTop: 10 }}>{msg}</div>}

        <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <div style={hintStyle}>config:{settings?.configPath ?? '—'}</div>
          <div style={hintStyle}>exe:{settings?.exePath ?? '—'}</div>
          {health && (
            <div style={hintStyle}>
              model:{health.model ?? '—'} · ctx:
              {health.max_context != null ? health.max_context.toLocaleString() : '—'}
              {health.service != null ? ` · service:${health.service}` : ''}
            </div>
          )}
        </div>
      </div>

      {/* ② 模型:清单 + 加载流程 */}
      <div className="card" style={{ maxWidth: 720, marginTop: 14 }}>
        <div className="card-head" style={{ marginBottom: 0 }}>
          <span className="card-label">模型</span>
          <span className="card-sub">{local?.dir ?? '读取…'}</span>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            <button className="icon-btn" title="重新读取配置" onClick={refreshLocal}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                <path d="M8 2.4a5.6 5.6 0 1 0 5.6 5.6h1.6A7.2 7.2 0 1 1 8 .8v1.6z" />
                <path d="M8 .2 11 2.6 8 5z" />
              </svg>
            </button>
            <button
              className="btn primary small"
              onClick={() => void pickFolder()}
              disabled={flow?.phase === 'checking' || flow?.phase === 'converting' || flow?.phase === 'adding'}
            >
              加载模型…
            </button>
          </span>
        </div>

        {local === null ? (
          <div style={{ ...hintStyle, marginTop: 8 }}>读取中…</div>
        ) : local.models.length === 0 ? (
          <div style={{ ...hintStyle, marginTop: 8 }}>配置里未列出模型</div>
        ) : (
          <div className="model-list">
            {local.models.map((f) => (
              <div key={f.path} className="model-item">
                <div className="model-head">
                  <span className="model-name">{f.name}</span>
                  <span className="model-size">
                    {f.sizeBytes > 0 ? `${gib(f.sizeBytes)} GB` : '文件不存在'}
                  </span>
                  <ModelBadge file={f} rows={modelRows} />
                </div>
                <div className="model-path">
                  {f.path.toLowerCase().startsWith((local.dir ?? '').toLowerCase())
                    ? f.path.slice((local.dir ?? '').length + 1)
                    : f.path}
                  {f.modifiedMs > 0 ? ` · ${new Date(f.modifiedMs).toLocaleDateString()}` : ''}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 加载流程 */}
        {(flow != null || flowErr != null) && (
          <div className="flow-box">
            {flow?.phase === 'checking' && <div style={hintStyle}>校验文件夹…</div>}

            {flow?.phase === 'report' && <FlowReport
              check={flow.check}
              sel={sel}
              setSel={setSel}
              alias={alias}
              setAlias={setAlias}
              onConvert={() =>
                void doConvert(
                  flow.check.dir,
                  `${flow.check.dir} ${flow.check.modelName ?? ''} ${flow.check.arch ?? ''}`,
                )
              }
              onAdd={(name) =>
                void doAdd(
                  `${flow.check.dir}/${name}`,
                  `${flow.check.dir} ${name} ${flow.check.modelName ?? ''}`,
                )
              }
              onReset={() => {
                setFlow(null);
                setFlowErr(null);
              }}
            />}

            {flow?.phase === 'converting' && (
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ ...hintStyle, color: flow.done ? undefined : 'var(--accent)' }}>
                    {flow.done == null
                      ? `转换中… 已用时 ${Math.max(0, Math.round((Date.now() - flow.t0) / 1000))}s`
                      : flow.done.ok
                        ? `转换完成 · ${flow.done.secs != null ? flow.done.secs.toFixed(1) : '?'}s`
                        : `转换失败(exit ${flow.done.exitCode ?? '?'})`}
                  </span>
                  <span className="card-sub" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {flow.outPath}
                  </span>
                  {flow.done == null && (
                    <button className="btn small" onClick={() => void doCancelConvert()}>
                      取消
                    </button>
                  )}
                </div>
                {flow.done != null && flow.done.ok && flow.done.sizeBytes != null && (
                  <div style={{ ...hintStyle, marginTop: 4 }}>
                    输出 {gib(flow.done.sizeBytes)} GB
                  </div>
                )}
                <div className="conv-log" ref={logRef}>
                  {flow.lines.map((l, i) => (
                    <div key={i}>{l}</div>
                  ))}
                  {flow.done == null && <span className="caret" style={{ height: 11, width: 6 }} />}
                </div>
                {flow.done != null && (
                  <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
                    {flow.done.ok ? (
                      <button
                        className="btn primary small"
                        onClick={() =>
                          void doAdd(
                            flow.done!.outPath ?? flow.outPath,
                            flow.match,
                            flow.visionHint,
                          )
                        }
                      >
                        写进配置并加载
                      </button>
                    ) : (
                      <button className="btn small" onClick={() => void doConvert(flow.dir, flow.match)}>
                        重试
                      </button>
                    )}
                    <button
                      className="btn small"
                      onClick={() => {
                        setFlow(null);
                        setFlowErr(null);
                      }}
                    >
                      收起
                    </button>
                  </div>
                )}
              </div>
            )}

            {flow?.phase === 'adding' && (
              <div style={hintStyle}>写入配置并重启服务…</div>
            )}

            {flow?.phase === 'added' && (
              <div>
                <div style={{ ...hintStyle, color: 'var(--ok)' }}>
                  ✓ 已写入配置(共 {flow.out.models} 条{flow.out.replaced ? ' · 就地更新' : ''})· 服务重启,模型加载中——看上面服务卡的进度条
                </div>
                <div className="model-path">{flow.path}</div>
                <div style={{ marginTop: 10 }}>
                  <button
                    className="btn small"
                    onClick={() => {
                      setFlow(null);
                      setFlowErr(null);
                    }}
                  >
                    完成
                  </button>
                </div>
              </div>
            )}

            {flowErr != null && (
              <div style={{ ...hintStyle, color: 'var(--err)', marginTop: 8 }}>{flowErr}</div>
            )}
          </div>
        )}
      </div>

      {/* ③ 推荐模型 */}
      <div className="card" style={{ maxWidth: 720, marginTop: 14 }}>
        <div className="card-head" style={{ marginBottom: 0 }}>
          <span className="card-label">推荐模型</span>
          <span className="card-sub">
            {gpus} 卡
            {vram != null ? ` · ${vram.toFixed(0)} GB 显存` : ''}
            {ram != null ? ` · ${ram.toFixed(0)} GB 内存` : ''}
            {catalog != null && !catalog.toolsReady ? ' · 转换器待 staging' : ''}
          </span>
        </div>
        {catalog == null ? (
          <div style={{ ...hintStyle, marginTop: 8 }}>读取模型目录…</div>
        ) : (
          <div className="rec-list">
            {recRows.map(({ e, fit }) => {
              const installed = (local?.models ?? []).some((m) => {
                const t = `${m.name} ${m.path}`.toLowerCase();
                const tokens = e.id.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 1);
                return tokens.filter((x) => t.includes(x)).length >= 2;
              });
              const size =
                e.packGibMin != null
                  ? e.packGibMax != null && e.packGibMax !== e.packGibMin
                    ? `${e.packGibMin.toFixed(0)}–${e.packGibMax.toFixed(0)} GB`
                    : `${e.packGibMin.toFixed(0)} GB`
                  : null;
              return (
                <div className="rec-row" key={e.id}>
                  <div className="rec-head">
                    <span className="rec-name">{e.name}</span>
                    {installed && (
                      <span className="badge" style={{ color: 'var(--accent)', borderColor: 'var(--accent)' }}>
                        已装
                      </span>
                    )}
                    {fit.text && (
                      <span className="badge" style={{ color: fit.color, borderColor: fit.color }}>
                        {fit.text}
                      </span>
                    )}
                  </div>
                  <div className="rec-meta">
                    {e.kind === 'moe' ? 'MoE' : 'Dense'}
                    {e.input.length > 0 ? ` · ${e.input.map((x) => INPUT_ICON[x] ?? x).join('/')}` : ''}
                    {` · ctx ${(e.maxContext / 1024).toFixed(0)}k`}
                    {size ? ` · pack ${size}` : ''}
                    {e.expertsInRam ? ' · 专家可卸内存' : ''}
                  </div>
                  {e.pack != null && (
                    <div className="rec-links">
                      <button
                        className="btn small"
                        onClick={() => void cmd.openUrl(e.pack!).catch(() => {})}
                      >
                        HF 下载
                      </button>
                      <button
                        className="btn small"
                        onClick={() =>
                          void cmd
                            .openUrl(e.pack!.replace('huggingface.co', 'hf-mirror.com'))
                            .catch(() => {})
                        }
                      >
                        镜像
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div style={{ ...hintStyle, marginTop: 10 }}>
          下载 .basalt 到本地后,用上面「加载模型」选文件夹即可;下 HF 原版 checkpoint 的,程序会用 basalt 自带转换器编译。
        </div>
      </div>

      {/* ④ 引擎升级 */}
      <div className="card" style={{ maxWidth: 720, marginTop: 14 }}>
        <div className="card-head" style={{ marginBottom: 0 }}>
          <span className="card-label">引擎升级</span>
          <span className="card-sub">
            {current ? `当前 v${current}` : '当前 —'}
            {check?.latest ? ` · 最新 ${check.latest}` : ''}
          </span>
        </div>
        {progress != null ? (
          <div style={{ marginTop: 10 }}>
            <div style={hintStyle}>{progress.message}</div>
            {progress.percent != null && (
              <div className="bar" style={{ marginTop: 8 }}>
                <i
                  className="warn"
                  style={{ width: `${Math.min(100, Math.max(1, progress.percent))}%` }}
                />
              </div>
            )}
          </div>
        ) : result != null ? (
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 12 }}>
            <span
              style={{
                ...hintStyle,
                color: result.ok ? 'var(--ok)' : result.rolledBack ? 'var(--warn)' : undefined,
              }}
            >
              {result.message}
            </span>
            {!result.ok && (
              <button className="btn small" onClick={() => void doUpgrade()}>
                重试
              </button>
            )}
          </div>
        ) : check == null ? (
          <div style={{ ...hintStyle, marginTop: 10 }}>检查更新…</div>
        ) : check.latest == null ? (
          <div style={{ ...hintStyle, marginTop: 10 }}>GitHub 上没有 release</div>
        ) : !outdated ? (
          <div style={{ ...hintStyle, marginTop: 10 }}>已是最新</div>
        ) : check.assetUrl == null ? (
          <div style={{ ...hintStyle, marginTop: 10 }}>{check.latest} 没有平台资产</div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10 }}>
            <button className="btn primary small" onClick={() => void doUpgrade()}>
              升级到 {check.latest}
            </button>
            {check.assetSize != null && (
              <span style={hintStyle}>{(check.assetSize / 1024 / 1024).toFixed(1)} MB</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ─────────────────────────── 校验报告 ───────────────────────────

function FlowReport(props: {
  check: FolderCheck;
  sel: string | null;
  setSel: (v: string | null) => void;
  alias: string;
  setAlias: (v: string) => void;
  onConvert: () => void;
  onAdd: (name: string) => void;
  onReset: () => void;
}) {
  const { check } = props;
  const hintStyle = { color: 'var(--text-dim)', fontSize: 12 } as const;
  const kv = (k: string, v: string | null) =>
    v != null ? (
      <span className="check-kv" key={k}>
        {k} <b>{v}</b>
      </span>
    ) : null;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span className="card-label" style={{ color: 'var(--text)' }}>
          {check.kind === 'basalt'
            ? '现成 .basalt'
            : check.kind === 'checkpoint'
              ? 'HF checkpoint'
              : check.kind === 'gguf'
                ? 'GGUF'
                : '无法识别'}
        </span>
        <span className="card-sub" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {check.dir}
        </span>
        <button className="btn small" onClick={props.onReset}>
          重选
        </button>
      </div>

      {check.kind === 'basalt' ? (
        <div className="basalt-pick">
          {check.basalt.map((b) => (
            <label
              className={`basalt-row${props.sel === b.name ? ' on' : ''}`}
              key={b.name}
            >
              <input
                type="radio"
                name="basalt-pick"
                checked={props.sel === b.name}
                onChange={() => props.setSel(b.name)}
              />
              <span className="bn">{b.name}</span>
              <span className="bs">{b.sizeBytes > 0 ? `${gib(b.sizeBytes)} GB` : '0 字节'}</span>
            </label>
          ))}
          <div className="alias-row">
            <input
              value={props.alias}
              onChange={(e) => props.setAlias(e.target.value)}
              placeholder="alias(请求时用的模型名,默认文件名)"
            />
            <button
              className="btn primary small"
              disabled={props.sel == null}
              onClick={() => props.sel != null && props.onAdd(props.sel)}
            >
              加入配置并加载
            </button>
          </div>
        </div>
      ) : (
        <div>
          <div className="check-grid">
            {kv('arch', check.arch)}
            {kv('量化', check.quant)}
            {kv('名称', check.modelName)}
            {check.shards.expected > 0 &&
              kv(
                '分片',
                `${check.shards.present}/${check.shards.expected}${check.shards.totalBytes > 0 ? ` · ${gib(check.shards.totalBytes)} GB` : ''}`,
              )}
            {kv('tokenizer', check.tokenizer.kind === 'none' ? null : check.tokenizer.kind)}
          </div>
          {check.tokenizer.kind === 'none' && (
            <div style={{ ...hintStyle, marginTop: 4 }}>
              tokenizer 缺:{check.tokenizer.missing.join(' / ')}
            </div>
          )}
          {check.shards.missing.length > 0 && (
            <>
              <div style={{ ...hintStyle, color: 'var(--err)', marginTop: 6 }}>
                缺 {check.shards.missing.length} 个分片:
              </div>
              <ul className="miss-list">
                {check.shards.missing.slice(0, 40).map((m) => (
                  <li key={m}>{m}</li>
                ))}
                {check.shards.missing.length > 40 && (
                  <li>… 共 {check.shards.missing.length} 个</li>
                )}
              </ul>
            </>
          )}
          {check.notes.length > 0 && (
            <div style={{ ...hintStyle, marginTop: 6 }}>{check.notes.join(' · ')}</div>
          )}
          {check.errors.length > 0 && (
            <ul className="miss-list" style={{ color: 'var(--err)' }}>
              {check.errors.map((e2) => (
                <li key={e2}>{e2}</li>
              ))}
            </ul>
          )}
          <div className="alias-row">
            <input
              value={props.alias}
              onChange={(e) => props.setAlias(e.target.value)}
              placeholder="alias(默认目录名)"
            />
            <button
              className="btn primary small"
              disabled={check.errors.length > 0}
              onClick={props.onConvert}
              title={check.errors.length > 0 ? '先补齐缺的文件' : 'basalt 转换器编译'}
            >
              转换为 .basalt
            </button>
          </div>
          {check.errors.length === 0 && (
            <div style={{ ...hintStyle, marginTop: 6 }}>
              转换约 3–4 分钟(42 GB 级),输出写到配置目录的 models\ 下。
            </div>
          )}
        </div>
      )}
    </div>
  );
}