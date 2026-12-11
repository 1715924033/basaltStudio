import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import { useChat } from '../components/ChatProvider';
import type { ChatMsg } from '../lib/types';
import { fmtFixed, fmtInt } from '../lib/format';

marked.setOptions({ gfm: true, breaks: true });

function mdHtml(src: string): string {
  return marked.parse(src, { async: false }) as string;
}

/** 会话列表的相对时间:刚刚 / N 分钟前 / 今天 HH:mm / 昨天 / M/D / YYYY/M/D。 */
function fmtAgo(t: number): string {
  const d = Date.now() - t;
  if (d < 60_000) return '刚刚';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  const dt = new Date(t);
  const now = new Date();
  const hm = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  if (dt.toDateString() === now.toDateString()) return hm;
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (dt.toDateString() === yest.toDateString()) return `昨天 ${hm}`;
  if (dt.getFullYear() === now.getFullYear()) return `${dt.getMonth() + 1}/${dt.getDate()} ${hm}`;
  return `${dt.getFullYear()}/${dt.getMonth() + 1}/${dt.getDate()}`;
}

/** 每条回复的统计条:tokens / 缓存命中 / tok·s / TTFT / finish(技术文档 §6.5)。 */
function StatsBar({ m }: { m: ChatMsg }) {
  const s = m.stats;
  if (!s) return null;
  const u = s.usage;
  const t = s.timings;
  const cached = u?.prompt_tokens_details?.cached_tokens;
  const reasoningTok = u?.completion_tokens_details?.reasoning_tokens;
  return (
    <div className="msg-stats">
      {u?.prompt_tokens != null && (
        <span>
          prompt <b>{fmtInt(u.prompt_tokens)}</b>
        </span>
      )}
      {u?.completion_tokens != null && (
        <span>
          输出 <b>{fmtInt(u.completion_tokens)}</b>
          {reasoningTok ? <em>思考 {fmtInt(reasoningTok)}</em> : null}
        </span>
      )}
      {cached != null && (
        <span>
          缓存命中 <b>{fmtInt(cached)}</b>
        </span>
      )}
      {t?.predicted_per_second != null && (
        <span>
          <b>{fmtFixed(t.predicted_per_second, 1)}</b> tok/s
        </span>
      )}
      {t?.prompt_ms != null && (
        <span>
          TTFT <b>{fmtFixed(t.prompt_ms, 0)}ms</b>
        </span>
      )}
      {s.finish && (
        <span className={s.finish === 'stop' ? 'fin' : 'fin fin-cut'}>
          {s.finish === 'stop' ? 'stop' : s.finish === 'length' ? 'length 截断' : s.finish}
        </span>
      )}
      {s.stopped && <span className="fin-cut">已中断</span>}
    </div>
  );
}

/** memo:旧消息对象引用跨帧不变,帧落下时只有正在流式的那条真正重渲染。 */
const MsgView = memo(function MsgView({ m }: { m: ChatMsg }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const html = useMemo(() => (m.content ? mdHtml(m.content) : ''), [m.content]);
  const thinkHtml = useMemo(() => (m.reasoning ? mdHtml(m.reasoning) : ''), [m.reasoning]);
  const reasoningTok = m.stats?.usage?.completion_tokens_details?.reasoning_tokens;
  // 默认折叠(用户手动开合优先):思考通道是模型自带的英文/俄文腔(4bit 量化的语言
  // 先验,system 消息压不住——实测连「思考和回复都用用户写的语言」都只换来英文思考
  // 里引用这句指令),默认展开会让每次回复开头冒一屏外文;收进「思考 · N tok」,点开才看。
  const thinkingOpen = open ?? false;

  if (m.role === 'user') {
    return (
      <div className="msg user">
        <div className="msg-bubble">{m.content}</div>
      </div>
    );
  }

  const showThinking = m.reasoning.length > 0 || m.phase === 'thinking' || m.phase === 'answering';
  const prog = m.progress;

  return (
    <div className="msg assistant">
      <div className="msg-bubble">
        {showThinking && (
          <div className="thinking">
            <button className="thinking-head" onClick={() => setOpen(!thinkingOpen)}>
              <span className={'tri' + (thinkingOpen ? ' open' : '')}>▶</span>
              <span>思考{reasoningTok ? ` · ${fmtInt(reasoningTok)} tok` : ''}</span>
              {m.phase === 'thinking' && <span className="thinking-live">生成中…</span>}
            </button>
            {thinkingOpen && (
              <div className="thinking-body">
                {m.reasoning ? (
                  <div className="md md-think" dangerouslySetInnerHTML={{ __html: thinkHtml }} />
                ) : (
                  <span className="thinking-wait">…</span>
                )}
              </div>
            )}
          </div>
        )}

        {m.phase === 'reading' && !m.content && (
          <div className="chat-reading">
            {prog?.total ? (
              <>
                <div className="chat-progress-bar">
                  <div
                    className="chat-progress-fill"
                    style={{ width: `${Math.min(100, ((prog.read ?? 0) / prog.total) * 100)}%` }}
                  />
                </div>
                <span className="chat-reading-label">
                  读取 prompt {fmtInt(prog.read ?? 0)} / {fmtInt(prog.total)}
                </span>
              </>
            ) : (
              <span className="chat-reading-label">读取 prompt…</span>
            )}
          </div>
        )}

        {m.content && <div className="md" dangerouslySetInnerHTML={{ __html: html }} />}
        {(m.phase === 'answering' || m.phase === 'thinking') && <span className="caret" />}

        {m.phase === 'error' && <div className="msg-error">⚠ {m.error}</div>}
        {m.phase === 'done' && <StatsBar m={m} />}
      </div>
    </div>
  );
});

export default function Chat() {
  const {
    sessions,
    activeId,
    messages,
    busy,
    busySessionId,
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
  } = useChat();
  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState('');

  const sorted = useMemo(
    () => [...sessions].sort((a, b) => b.updatedAt - a.updatedAt),
    [sessions]
  );

  // 切会话:重置跟随标记(下面的滚动 effect 依赖 activeId,会 snap 到底)。
  useEffect(() => {
    nearBottom.current = true;
  }, [activeId]);

  // 自动滚动:生成中跟随,用户上翻时让位。
  useEffect(() => {
    const el = scrollRef.current;
    if (el && nearBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, activeId]);

  const submit = () => {
    const t = draft.trim();
    if (!t || busy) return;
    setDraft('');
    nearBottom.current = true;
    send(t);
  };

  // textarea 自适应高度。
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [draft]);

  return (
    <div className="chat-page">
      <aside className="chat-sessions">
        <button className="chat-new" onClick={newSession}>
          ＋ 新会话
        </button>
        <div className="session-list">
          {sorted.map((s) => (
            <div
              key={s.id}
              className={'session-item' + (s.id === activeId ? ' active' : '')}
              onClick={() => selectSession(s.id)}
              title={s.title}
            >
              <div className="session-title">
                {busySessionId === s.id && <span className="session-live" />}
                <span className="session-name">{s.title}</span>
              </div>
              <div className="session-meta">
                {s.messages.length} 条 · {fmtAgo(s.updatedAt)}
              </div>
              <button
                className="session-del"
                title="删除会话"
                onClick={(e) => {
                  e.stopPropagation();
                  deleteSession(s.id);
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      </aside>

      <div className="chat-main">
        <div className="chat-head">
          <select
            className="model-select"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={busy}
          >
            {models.length === 0 && model && <option value={model}>{model}</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
                {m.status?.value && m.status.value !== 'loaded' ? ` · ${m.status.value}` : ''}
              </option>
            ))}
          </select>
          <span className="chat-session" title={`会话 ${activeId}`}>
            会话 {activeId.slice(0, 8)}
          </span>
          <div className="chat-head-spacer" />
          {load && (
            <span className="chat-load-hint">
              加载 {load.model}
              {loadPct != null ? ` · ${Math.round(loadPct)}%` : '…'}
            </span>
          )}
        </div>

        <div
          className="chat-scroll"
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
          }}
        >
          {messages.length === 0 ? (
            <div className="placeholder chat-empty">
              <div className="ph-icon">
                <svg width="26" height="26" viewBox="0 0 16 16" fill="currentColor">
                  <path d="M1.8 2.2h12.4c.6 0 1 .4 1 1v7.4c0 .6-.4 1-1 1H6.1l-3.3 2.9c-.3.2-.6 0-.6-.3v-2.6h-.4c-.6 0-1-.4-1-1V3.2c0-.6.4-1 1-1z" />
                </svg>
              </div>
              <h2>与本地引擎对话</h2>
              <p>
                流式输出 · Thinking 折叠 · 每条回复带 tokens / tok·s / TTFT / 缓存命中
                <br />
                会话记录存左侧,可删可续 · 模型未加载时自动加载 · 生成中可随时停止
              </p>
              <span className="badge">Enter 发送 · Shift+Enter 换行</span>
            </div>
          ) : (
            messages.map((m) => <MsgView key={m.id} m={m} />)
          )}
        </div>

        <div className="chat-composer">
          <div className="composer-inner">
            <textarea
              ref={taRef}
              rows={1}
              value={draft}
              placeholder={model ? `发消息给 ${model}…` : '发消息…'}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            {busy ? (
              <button className="send-btn stop" onClick={stop} title="停止生成 (/v1/answer_now)">
                停止
              </button>
            ) : (
              <button className="send-btn" onClick={submit} disabled={!draft.trim() || !model}>
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}