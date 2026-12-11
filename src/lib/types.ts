// ─────────────────────────── 设置 / IPC ───────────────────────────

export interface Settings {
  host: string;
  port: number;
  configPath: string | null;
  exePath: string | null;
  apiKey: string | null;
  /** 速率悬浮窗开关(Rust 侧建/拆独立 webview,?win=overlay)。 */
  overlay: boolean;
}

export interface ServiceStartOut {
  started: boolean;
  already: boolean;
  pid: number | null;
}

export interface ServiceStopOut {
  stopped: boolean;
  pid: number | null;
}

export interface ProbeOut {
  reachable: boolean;
  health: Health | null;
  status: StatusPayload | null;
}

export interface Health {
  status?: string;
  model?: string;
  loaded?: boolean;
  loading?: boolean;
  percent?: number;
  api_key?: boolean;
  service?: string;
  max_context?: number;
}

export interface LastTimings {
  predicted_per_second?: number;
  prompt_per_second?: number;
}

export interface StatusPayload {
  status?: string;
  model?: string;
  loaded?: boolean;
  loading?: boolean;
  percent?: number;
  uptime_s?: number;
  last_timings?: LastTimings;
}

export interface Totals {
  since?: string;
  requests?: number;
  prompt?: number;
  reused?: number;
  written?: number;
  cost_usd?: number;
  [k: string]: unknown;
}

// ─────────────────────────── 状态快照 ───────────────────────────

export interface BestRecord {
  tok_s?: number;
  [k: string]: unknown;
}

export interface ConversationStats {
  parked?: number;
  bytes?: number;
  evictions?: number;
  restored?: number;
  restored_ms?: number;
  [k: string]: unknown;
}

export interface SlotStats {
  total?: number;
  active?: number;
  queue_depth?: number;
}

/** 状态流快照顶层 slots 的一行(service.py slot_table):每个槽位一行。
 *  state: idle | prefill | decoding | preempted;prefill_done 仅在当前请求
 *  发出过 PP/PL 进度行后非 null(单块读取期间为 null)。 */
export interface SlotRow {
  id?: number;
  state?: string;
  is_processing?: boolean;
  prompt_tokens?: number;
  prefill_done?: number | null;
  reused?: number | null;
  generated?: number;
  tok_s?: number;
  prompt_ms?: number | null;
  [k: string]: unknown;
}

export interface LiveInfo {
  state?: string;
  load?: { percent?: number } | null;
  queued?: number;
  slots?: SlotStats;
  queue?: unknown[];
  prompt_tokens?: number | null;
  generated?: number | null;
  elapsed_s?: number | null;
  tok_s?: number | null;
  phase?: string | null;
  prefill_tok_s_mean?: number | null;
}

export interface ReqRec {
  id?: string;
  path?: string;
  prompt_tokens?: number;
  reused?: number;
  output_tokens?: number;
  prompt_ms?: number;
  decode_tok_s?: number;
  hit_rate?: number;
  ttft_s?: number;
  finish?: string;
  duration_s?: number;
  [k: string]: unknown;
}

export interface EngineInfo {
  model?: string;
  version?: string;
  quant?: string;
  kv?: string;
  max_context?: number;
  commit?: string;
  expert_total?: number;
  expert_cache_mib?: number;
  vram_free_mib?: number;
  ram_experts_mib?: number;
  conversation_cache_parked?: number;
  conversation_cache_bytes?: number;
  [k: string]: unknown;
}

export interface ModelInfo {
  id?: string;
  source?: string;
  status?: { value?: string };
  asleep?: boolean;
  [k: string]: unknown;
}

export interface VramParts {
  experts?: number;
  kv?: number;
  other?: number;
}

export interface GpuLive {
  util?: number;
  mem_used?: number;
  mem_total?: number;
  temp?: number;
  power?: number;
  power_limit?: number;
  sm_clock?: number;
  vram_parts?: VramParts;
}

export interface HardwareInfo {
  gpus?: GpuLive[];
  cpu?: number;
  /** 引擎将来若上报 CPU 温度则显示(0.7.2 的 hardware 里没有)。 */
  cpu_temp?: number | null;
  ram_used?: number;
  ram_total?: number;
}

export interface GpuStatic {
  name?: string;
}

export interface HardwareStatic {
  gpus?: GpuStatic[];
  cpu_name?: string;
  cores?: number;
  threads?: number;
  driver?: string;
  cuda?: string;
}

export interface GpuHistory {
  util?: number[];
  power?: number[];
  temp?: number[];
  mem_used?: number[];
}

export interface HistoryInfo {
  tok_s?: number[];
  prefill_tok_s_mean?: number[];
  slot_tok_s?: number[];
  gpus?: GpuHistory[];
}

export interface StartupInfo {
  state?: string;
}

export interface StateSnapshot {
  slots?: SlotRow[];
  engine?: EngineInfo;
  live?: LiveInfo;
  requests?: ReqRec[];
  best?: { prefill?: BestRecord; decode?: BestRecord };
  totals?: Totals;
  conversation?: ConversationStats;
  hardware?: HardwareInfo;
  hardware_static?: HardwareStatic;
  history?: HistoryInfo;
  models?: ModelInfo[];
  swap?: unknown;
  startup?: StartupInfo;
  [k: string]: unknown;
}

export interface StateFrame {
  event: string;
  data: StateSnapshot;
}

export interface Point {
  t: number; // ms
  v: number;
}

// ─────────────────────────── 日志 ───────────────────────────

export interface LogLine {
  id: string;
  t: number;
  src: 'eng' | 'srv' | string;
  lvl: string;
  msg: string;
}

export interface LogFrame {
  lines?: LogLine[];
  instance_id?: string;
  next?: number;
  dropped?: number;
  reset?: boolean;
}

export interface ServiceEvent {
  stream: 'state' | 'logs';
  connected: boolean;
  at: number;
}

// ─────────────────────────── 聊天 (M1③) ───────────────────────────

/** 读取 prompt 期间的进度(return_progress: true,长 prompt 才出现)。 */
export interface ChatProgress {
  read?: number;
  total?: number;
  ms?: number;
  cache?: unknown;
}

/** finish chunk 携带的 usage(Basalt 扩展:include_usage=false 时不上独立 chunk)。 */
export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

/** finish chunk 携带的 timings(与 /v1/status 的 last_timings 同形)。 */
export interface ChatTimings {
  prompt_ms?: number;
  prompt_n?: number;
  prompt_per_second?: number;
  predicted_ms?: number;
  predicted_n?: number;
  predicted_per_second?: number;
  [k: string]: unknown;
}

/** `studio://chat` 帧:增量帧(content/reasoning 为增量)或结束帧(done,全量替换)。 */
export interface ChatFrame {
  id: string;
  content?: string;
  reasoning?: string;
  progress?: ChatProgress;
  done?: boolean;
  stopped?: boolean;
  usage?: ChatUsage;
  timings?: ChatTimings;
  finish?: string;
  msFirstContent?: number;
  msFirstReasoning?: number;
  msTotal?: number;
}

export type ChatPhase = 'reading' | 'thinking' | 'answering' | 'done' | 'error';

export interface ChatStats {
  usage?: ChatUsage;
  timings?: ChatTimings;
  finish?: string;
  stopped?: boolean;
  msFirstContent?: number;
  msFirstReasoning?: number;
  msTotal?: number;
}

export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning: string;
  phase: ChatPhase;
  progress?: ChatProgress;
  stats?: ChatStats;
  error?: string;
  model?: string;
}

// ─────────────────────────── 本地模型清单(读配置) ───────────────────────────

/** 配置里的一项模型。configIndex = config models[] 里的位置(与状态流 models 行同序对位)。 */
export interface LocalModelInfo {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedMs: number;
  configIndex: number | null;
}

export interface LocalModelsOut {
  dir: string | null;
  models: LocalModelInfo[];
}

// ─────────────────────────── 引擎升级 ───────────────────────────

/** 进度事件(studio://update):stage 英文键,message 现成中文;percent 只有下载时给。 */
export interface UpdateProgress {
  stage: string;
  percent: number | null;
  message: string;
}

/** 更新检查:最新 tag + 平台资产。 */
export interface UpdateCheckOut {
  latest: string | null;
  assetName: string | null;
  assetUrl: string | null;
  assetSize: number | null;
}

/** 升级结果:rolledBack = 失败后自动回滚了。 */
export interface UpdateResult {
  ok: boolean;
  to: string | null;
  rolledBack: boolean;
  message: string;
}

/** 首装结果(studio://install 走 UpdateProgress 同款进度)。 */
export interface InstallOut {
  ok: boolean;
  root: string;
  tag: string | null;
  message: string;
}

// ─────────────────────────── 模型来源(目录 / 校验 / 转换 / 写配置) ───────────────────────────

/** 模型目录一项(docs/models/models.json + 本机实测 pack 体积)。 */
export interface CatalogModel {
  id: string;
  name: string;
  /** dense | moe */
  kind: string;
  maxContext: number;
  input: string[];
  maxGpus: number;
  expertsInRam: boolean;
  pack: string | null;
  guide: string | null;
  /** pack 仓库体积(GiB,2026-12 实测);区间 = 最小~最大量化文件。 */
  packGibMin: number | null;
  packGibMax: number | null;
}

export interface CatalogOut {
  root: string;
  /** 转换器已 staging(.studio\tools\convert\convert.py 在位)。 */
  toolsReady: boolean;
  entries: CatalogModel[];
}

export interface BasaltFile {
  name: string;
  sizeBytes: number;
}

/** 文件夹校验报告:现成 .basalt / HF checkpoint(分片+tokenizer)/ gguf。 */
export interface FolderCheck {
  dir: string;
  kind: 'basalt' | 'checkpoint' | 'gguf' | 'unknown';
  basalt: BasaltFile[];
  arch: string | null;
  modelName: string | null;
  quant: string | null;
  shards: {
    expected: number;
    present: number;
    missing: string[];
    totalBytes: number;
  };
  tokenizer: { kind: string; found: string[]; missing: string[] };
  notes: string[];
  errors: string[];
}

export interface ConvertStarted {
  pid: number;
  outPath: string;
}

/** studio://convert 事件:out/err 行流 + done 帧(ok/exitCode/sizeBytes/secs)。 */
export interface ConvertEvent {
  kind: 'out' | 'err' | 'done';
  line?: string;
  ok?: boolean;
  exitCode?: number | null;
  outPath?: string;
  sizeBytes?: number | null;
  secs?: number;
  ts: number;
}

export interface ModelAddOut {
  configPath: string;
  models: number;
  /** 同路径条目已存在 = 就地更新。 */
  replaced: boolean;
}