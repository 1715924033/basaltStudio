import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { cmd, on } from '../lib/api';
import { useBasaltData } from './StatusBar';
import type { ChatFrame, ChatMsg, ModelInfo } from '../lib/types';
import type { BasaltData } from '../lib/useBasalt';

export interface LoadInfo {
  model: string;
}

/** 一条会话记录:messages + 独立 session UUID(x-session-id → 独立 KV 前缀亲和)。 */
export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  messages: ChatMsg[];
}

interface ChatApi {
  sessions: ChatSession[];
  activeId: string;
  messages: ChatMsg[];
  busy: boolean;
  busySessionId: string | null;
  model: string;
  setModel: (m: string) => void;
  models: ModelInfo[];
  newSession: () => void;
  selectSession: (id: string) => void;
  deleteSession: (id: string) => void;
  send: (text: string) => void;
  stop: () => void;
  load: LoadInfo | null;
  loadPct: number | null;
}

const ChatCtx = createContext<ChatApi | null>(null);

export function useChat(): ChatApi {
  const v = useContext(ChatCtx);
  if (!v) throw new Error('useChat 必须在 ChatProvider 内');
  return v;
}

const STORAGE_KEY = 'basalt-studio.chat.v1';
const SESSION_CAP = 100;

function freshSession(model = ''): ChatSession {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    title: '新会话',
    createdAt: now,
    updatedAt: now,
    model,
    messages: [],
  };
}

/** 持久化里 phase 还停在流式相位 = 上次 App 被杀在生成中途 → 落地。 */
function normalize(m: ChatMsg): ChatMsg {
  if (m.phase !== 'reading' && m.phase !== 'thinking' && m.phase !== 'answering') return m;
  if (m.content || m.reasoning) return { ...m, phase: 'done', progress: undefined };
  return { ...m, phase: 'error', progress: undefined, error: '中断于上次运行' };
}

function loadSessions(): ChatSession[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (s): s is Record<string, unknown> =>
          !!s && typeof s === 'object' && typeof (s as Record<string, unknown>).id === 'string' &&
          Array.isArray((s as Record<string, unknown>).messages)
      )
      .map((s) => ({
        id: s.id as string,
        title: typeof s.title === 'string' && s.title ? s.title : '新会话',
        createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
        updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : Date.now(),
        model: typeof s.model === 'string' ? s.model : '',
        messages: (s.messages as ChatMsg[]).map(normalize),
      }));
  } catch {
    return [];
  }
}

/** 模型就绪状态:快照 models 优先,health 兜底(中继断开时的轮询源)。 */
function modelStatus(model: string, data: BasaltData | null): string | undefined {
  const m = data?.snapshot?.models?.find((x) => x.id === model);
  if (m?.status?.value) return m.status.value;
  if (data?.health?.model === model) {
    return data?.health?.loaded ? 'loaded' : data?.health?.loading ? 'loading' : 'unloaded';
  }
  return undefined;
}

/** 增量帧:追加;结束帧:全量替换。done 帧事件与 invoke 结果无论谁先到、
 * 是否重复应用都收敛(替换语义幂等)。 */
function applyFrame(m: ChatMsg, f: ChatFrame): ChatMsg {
  const next: ChatMsg = { ...m };
  if (f.done) {
    if (f.content != null) next.content = f.content;
    if (f.reasoning != null) next.reasoning = f.reasoning;
    next.phase = 'done';
    delete next.progress;
    if (f.usage || f.timings || f.finish || f.stopped) {
      next.stats = {
        usage: f.usage,
        timings: f.timings,
        finish: f.finish,
        stopped: f.stopped,
        msFirstContent: f.msFirstContent,
        msFirstReasoning: f.msFirstReasoning,
        msTotal: f.msTotal,
      };
    }
  } else {
    if (f.content) {
      next.content += f.content;
      next.phase = 'answering';
    }
    if (f.reasoning) {
      next.reasoning += f.reasoning;
      if (!f.content) next.phase = 'thinking';
    }
    if (f.progress) next.progress = f.progress;
  }
  return next;
}

/** 帧/结果按消息 id 落到所属会话(切走页面也照落,回来即见)。 */
function applyToSessions(prev: ChatSession[], f: ChatFrame): ChatSession[] {
  return prev.map((s) => {
    const i = s.messages.findIndex((m) => m.id === f.id);
    if (i < 0) return s;
    const messages = s.messages.slice();
    messages[i] = applyFrame(messages[i], f);
    return { ...s, messages, updatedAt: Date.now() };
  });
}

/**
 * 聊天会话状态:多会话记录(localStorage 持久化)+ 流式帧订阅 + 中断 + 自动加载门。
 * 挂在 App 级(页面切换之外);`studio://chat` 订阅住在这里,切页/切会话都不丢帧,
 * invoke 结果兜底补全全文。每个会话独立 x-session-id → 引擎 KV 前缀按会话亲和。
 */
export function ChatProvider({ children }: { children: ReactNode }) {
  const data = useBasaltData();
  const dataRef = useRef(data);
  dataRef.current = data;

  const initRef = useRef<{ sessions: ChatSession[]; activeId: string } | null>(null);
  if (!initRef.current) {
    const stored = loadSessions();
    const list = stored.length ? stored : [freshSession()];
    const newest = [...list].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    initRef.current = { sessions: list, activeId: newest.id };
  }
  const [sessions, setSessions] = useState<ChatSession[]>(initRef.current.sessions);
  const [activeId, setActiveId] = useState<string>(initRef.current.activeId);
  const [busy, setBusy] = useState(false);
  const [busySess, setBusySess] = useState<string | null>(null);
  const [model, setModel] = useState('');
  const [load, setLoad] = useState<LoadInfo | null>(null);

  // 模型列表:snapshot.models 每帧都是新引用 → 落到独立 state,内容真变了才
  // setModels——上下文值(api)因此跨快照保持稳定。
  const [models, setModels] = useState<ModelInfo[]>([]);
  const modelsRef = useRef<ModelInfo[]>([]);
  const snapModels = data?.snapshot?.models;
  useEffect(() => {
    if (!snapModels) return;
    if (JSON.stringify(snapModels) === JSON.stringify(modelsRef.current)) return;
    modelsRef.current = snapModels;
    setModels(snapModels);
  }, [snapModels]);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const busyIdRef = useRef<string | null>(null);
  const pendingRef = useRef<{ text: string; model: string; sessionId: string } | null>(null);

  // 持久化:流式期间每 ~600ms debounce 写盘;超额截断到最近 100 条,再超减半重试。
  useEffect(() => {
    const t = window.setTimeout(() => {
      const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
      const persist = (cap: number) => {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(sorted.slice(0, cap)));
        } catch {
          if (cap > 10) persist(Math.floor(cap / 2));
        }
      };
      persist(SESSION_CAP);
    }, 600);
    return () => window.clearTimeout(t);
  }, [sessions]);

  // 默认模型:已加载优先,否则取第一个(仅在还没选过时)。
  useEffect(() => {
    if (model) return;
    const ms = data?.snapshot?.models;
    if (!ms?.length) return;
    const loaded = ms.find((m) => m.status?.value === 'loaded');
    setModel((loaded ?? ms[0])?.id ?? '');
  }, [data, model]);

  // 流式帧订阅:帧先进缓冲,每 ~120ms 批量应用一次。生成时每秒几十块,逐块
  // 应用就是每块一次 setSessions + 整树渲染;批处理后渲染降到 ~8/s,肉眼
  // 看文本流动无差别。invoke 结果的 done 帧仍即时应用(替换语义幂等)。
  const pendRef = useRef<ChatFrame[]>([]);
  const flushRef = useRef<number | null>(null);
  useEffect(() => {
    let un: UnlistenFn | null = null;
    let dead = false;
    const flush = () => {
      flushRef.current = null;
      const frames = pendRef.current;
      pendRef.current = [];
      if (frames.length === 0) return;
      setSessions((prev) => frames.reduce((p, f) => applyToSessions(p, f), prev));
    };
    void on<ChatFrame>('studio://chat', (f) => {
      if (!f || f.id !== busyIdRef.current) return;
      pendRef.current.push(f);
      if (flushRef.current == null) flushRef.current = window.setTimeout(flush, 120);
    }).then((u) => {
      if (dead) u();
      else un = u;
    });
    return () => {
      dead = true;
      un?.();
      if (flushRef.current != null) window.clearTimeout(flushRef.current);
      flushRef.current = null;
      pendRef.current = [];
    };
  }, []);

  const doSend = useCallback((text: string, mdl: string, sessionId: string) => {
    const target = sessionsRef.current.find((s) => s.id === sessionId);
    if (!target) return;
    const msgId = crypto.randomUUID();
    // 每轮全量历史(服务端无状态;会话亲和头让引擎复用 KV 前缀)。
    // assistant 的 reasoning_content 回传(frontend.py 校验允许字符串)。
    const history = target.messages.map((m) =>
      m.role === 'user'
        ? { role: 'user', content: m.content }
        : {
            role: 'assistant',
            content: m.content,
            ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
          }
    );
    const firstTurn = target.messages.length === 0;
    setSessions((prev) =>
      prev.map((s) =>
        s.id === sessionId
          ? {
              ...s,
              title: firstTurn ? text.trim().slice(0, 30) || '新会话' : s.title,
              model: mdl,
              updatedAt: Date.now(),
              messages: [
                ...s.messages,
                { id: crypto.randomUUID(), role: 'user', content: text, reasoning: '', phase: 'done' },
                {
                  id: msgId,
                  role: 'assistant',
                  content: '',
                  reasoning: '',
                  phase: 'reading',
                  model: mdl,
                },
              ],
            }
          : s
      )
    );
    busyIdRef.current = msgId;
    setBusySess(sessionId);
    setBusy(true);
    cmd
      .chatSend(msgId, sessionId, {
        model: mdl,
        messages: history,
        stream: true,
        return_progress: true,
        thinking: true,
      })
      .then((f) => {
        // 兜底:done 帧事件与 invoke 结果谁先到都应用(替换语义幂等)。
        setSessions((prev) => applyToSessions(prev, f));
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        setSessions((prev) =>
          prev.map((s) => {
            const i = s.messages.findIndex((m) => m.id === msgId);
            if (i < 0) return s;
            const messages = s.messages.slice();
            messages[i] = { ...messages[i], phase: 'error', error: msg };
            return { ...s, messages };
          })
        );
      })
      .finally(() => {
        busyIdRef.current = null;
        setBusySess(null);
        setBusy(false);
      });
  }, []);

  // 自动加载门:/v1/load 之后等快照/health 翻到 loaded,再补发(回到原会话)。
  useEffect(() => {
    if (!load) return;
    if (modelStatus(load.model, data) !== 'loaded') return;
    const p = pendingRef.current;
    pendingRef.current = null;
    setLoad(null);
    if (p) doSend(p.text, p.model, p.sessionId);
  }, [data, load, doSend]);

  const send = useCallback(
    (text: string) => {
      const t = text.trim();
      if (!t || !model || busyIdRef.current) return;
      const sess =
        sessionsRef.current.find((s) => s.id === activeIdRef.current) ?? sessionsRef.current[0];
      if (!sess) return;
      const st = modelStatus(model, dataRef.current);
      if (st === 'loaded') {
        doSend(t, model, sess.id);
        return;
      }
      pendingRef.current = { text: t, model, sessionId: sess.id };
      setLoad({ model });
      if (st === 'loading') return; // 已有加载在飞,等它完成即可
      cmd.modelLoad(model).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        pendingRef.current = null;
        setLoad(null);
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sess.id
              ? {
                  ...s,
                  updatedAt: Date.now(),
                  messages: [
                    ...s.messages,
                    { id: crypto.randomUUID(), role: 'user', content: t, reasoning: '', phase: 'done' },
                    {
                      id: crypto.randomUUID(),
                      role: 'assistant',
                      content: '',
                      reasoning: '',
                      phase: 'error',
                      error: `模型加载失败:${msg}`,
                      model,
                    },
                  ],
                }
              : s
          )
        );
      });
    },
    [model, doSend]
  );

  const stop = useCallback(() => {
    const id = busyIdRef.current;
    if (!id) return;
    // answer_now 按 x-session-id 定位在飞请求 → 用 busy 消息所属会话的 id。
    const owner = sessionsRef.current.find((s) => s.messages.some((m) => m.id === id));
    if (owner) void cmd.chatStop(id, owner.id).catch(() => {});
  }, []);

  const newSession = useCallback(() => {
    const s = freshSession(model);
    setSessions((prev) => [s, ...prev]);
    setActiveId(s.id);
  }, [model]);

  const selectSession = useCallback((id: string) => {
    setActiveId(id);
    const s = sessionsRef.current.find((x) => x.id === id);
    if (s?.model) setModel(s.model);
  }, []);

  const deleteSession = useCallback((id: string) => {
    const all = sessionsRef.current;
    const remaining = all.filter((s) => s.id !== id);
    // 删掉正在生成的会话 → 先中断(帧之后落空,findIndex -1 自动忽略)。
    const bid = busyIdRef.current;
    if (bid && all.find((s) => s.id === id)?.messages.some((m) => m.id === bid)) {
      void cmd.chatStop(bid, id).catch(() => {});
    }
    let list = remaining;
    let nextId = activeIdRef.current;
    if (nextId === id) {
      const sorted = [...remaining].sort((a, b) => b.updatedAt - a.updatedAt);
      if (sorted.length) nextId = sorted[0].id;
    }
    if (!list.find((s) => s.id === nextId)) {
      const s = freshSession();
      list = [s, ...list];
      nextId = s.id;
    }
    setSessions(list);
    setActiveId(nextId);
    if (nextId !== id) {
      const next = list.find((s) => s.id === nextId);
      if (next?.model) setModel(next.model);
    }
  }, []);

  // 加载进度:只在加载门打开期间有意义;值是原始类型,平时 api 引用保持稳定。
  const loadPct = load
    ? data?.health?.percent ?? data?.snapshot?.live?.load?.percent ?? null
    : null;

  // 上下文值 memo:空闲时(无流式、无切会话)1Hz 快照不再抖动聊天页——
  // api 引用稳定,消费端直接 bail out。
  const api = useMemo<ChatApi>(
    () => ({
      sessions,
      activeId,
      messages: (sessions.find((s) => s.id === activeId) ?? sessions[0])?.messages ?? [],
      busy,
      busySessionId: busySess,
      model,
      setModel,
      models,
      newSession,
      selectSession,
      deleteSession,
      send,
      stop,
      load,
      loadPct,
    }),
    [
      sessions,
      activeId,
      busy,
      busySess,
      model,
      models,
      newSession,
      selectSession,
      deleteSession,
      send,
      stop,
      load,
      loadPct,
    ]
  );
  return <ChatCtx.Provider value={api}>{children}</ChatCtx.Provider>;
}