//! 聊天中继（技术文档 §6.5 / §7.10）：
//! - `chat_send`：流式 POST /v1/chat/completions，SSE 分帧后按 ~100ms 批量转发为
//!   `studio://chat` 事件（实测 135 tok/s ≈ 13 帧/批，事件率封顶 ~10/s，WebView 无压力）；
//! - `chat_stop`：置停止标记 + POST /v1/answer_now（x-session-id 头），保留部分输出；
//! - `model_load`：POST /v1/load（发送前模型未就绪时的自动加载门）。
//!
//! 实测帧形（0.7.2，curl 抓包验证）：裸 `data:` 帧；首帧 role delta；思考走
//! `delta.reasoning_content`；`return_progress` 时长 prompt 出 `prompt_progress`
//! `{read,total,ms}`；finish chunk 携带 `usage` + `timings`（include_usage=false 的
//! Basalt 扩展）；`data: [DONE]` 收尾（JSON 解析失败 → parse_frame 返回 None，天然跳过）。

use crate::api::BasaltApi;
use crate::sse::{parse_frame, SseBuf};
use crate::AppState;
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

/// 增量帧的批量窗口：实测生成 ~135 tok/s，100ms ≈ 13 个 token 一批。
const FLUSH_MS: u64 = 100;

/// 在飞请求的停止标记：id → flag。chat_stop 置位并发 answer_now；
/// chat_send 流结束后清除注册。done 帧的 `stopped` 指示是否为用户中断。
#[derive(Default)]
pub struct ChatCtl {
    stops: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

/// `studio://chat` 负载。
/// 增量帧：content/reasoning 为距上次 flush 的增量，progress 为最近一次 prompt_progress。
/// 结束帧（done=true）：content/reasoning 为**全量**（前端替换语义，与增量幂等——
/// 事件与 invoke 结果无论谁先到、是否重复应用都收敛），附 usage/timings/finish 与耗时。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatFrame {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<Value>,
    pub done: bool,
    pub stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timings: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ms_first_content: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ms_first_reasoning: Option<u64>,
    pub ms_total: u64,
}

fn flush(app: &AppHandle, id: &str, dc: &mut String, dr: &mut String, progress: &mut Option<Value>) {
    if dc.is_empty() && dr.is_empty() && progress.is_none() {
        return;
    }
    let frame = ChatFrame {
        id: id.to_string(),
        content: if dc.is_empty() {
            None
        } else {
            Some(std::mem::take(dc))
        },
        reasoning: if dr.is_empty() {
            None
        } else {
            Some(std::mem::take(dr))
        },
        progress: progress.take(),
        done: false,
        stopped: false,
        usage: None,
        timings: None,
        finish: None,
        ms_first_content: None,
        ms_first_reasoning: None,
        ms_total: 0,
    };
    let _ = app.emit("studio://chat", &frame);
}

/// 流式消费 /v1/chat/completions：分帧 → 累积（全量 pc/pr + 增量 dc/dr）→ 批量转发。
async fn stream_chat(
    app: &AppHandle,
    api: &BasaltApi,
    id: &str,
    session_id: &str,
    body: Value,
    flag: &AtomicBool,
    t0: Instant,
) -> Result<ChatFrame, String> {
    let url = format!("{}{}", api.base(), "/v1/chat/completions");
    // 两个 session 头：x-session-conversations: 1 = Python 侧槽位钉（serve/handler.py
    // `_pin_session`），第二轮起回自己槽；x-session-id 同时是 chat_stop → answer_now 的
    // 定位键。嫁接的死门不在头上，在 body：effort 钉 medium + 会话指纹（见 chat_send），
    // 把第一轮与外国持有的公共前缀压到对方 kRoot 之下。
    let resp = api
        .prepare(api.client().post(url))
        .header("x-session-id", session_id)
        .header("x-session-conversations", "1")
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        let text: String = text.chars().take(400).collect();
        return Err(format!("HTTP {status}: {text}"));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = SseBuf::default();
    let mut pc = String::new(); // 全量 content（结束帧携带）
    let mut pr = String::new(); // 全量 reasoning
    let mut dc = String::new(); // 距上次 flush 的增量
    let mut dr = String::new();
    let mut progress: Option<Value> = None;
    let mut usage: Option<Value> = None;
    let mut timings: Option<Value> = None;
    let mut finish: Option<String> = None;
    let mut ms_fc: Option<u64> = None;
    let mut ms_fr: Option<u64> = None;
    let mut last = Instant::now();
    let mut tick = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_millis(FLUSH_MS),
        Duration::from_millis(FLUSH_MS),
    );

    loop {
        tokio::select! {
            item = stream.next() => {
                match item {
                    Some(Ok(bytes)) => {
                        let text = String::from_utf8_lossy(&bytes);
                        for frame in buf.push(&text) {
                            // `data: [DONE]` / 注释帧 → parse_frame None。
                            let Some((_, data)) = parse_frame(&frame) else { continue };
                            let delta = &data["choices"][0]["delta"];
                            if let Some(c) = delta["content"].as_str().filter(|s| !s.is_empty()) {
                                if ms_fc.is_none() {
                                    ms_fc = Some(t0.elapsed().as_millis() as u64);
                                }
                                pc.push_str(c);
                                dc.push_str(c);
                            }
                            if let Some(r) = delta["reasoning_content"].as_str().filter(|s| !s.is_empty())
                            {
                                if ms_fr.is_none() {
                                    ms_fr = Some(t0.elapsed().as_millis() as u64);
                                }
                                pr.push_str(r);
                                dr.push_str(r);
                            }
                            if let Some(p) = data.get("prompt_progress") {
                                progress = Some(p.clone());
                            }
                            if let Some(fr) = data["choices"][0]["finish_reason"].as_str() {
                                finish = Some(fr.to_string());
                            }
                            if let Some(u) = data.get("usage").filter(|u| !u.is_null()) {
                                usage = Some(u.clone());
                            }
                            if let Some(t) = data.get("timings").filter(|t| !t.is_null()) {
                                timings = Some(t.clone());
                            }
                        }
                        if last.elapsed() >= Duration::from_millis(FLUSH_MS) {
                            flush(app, id, &mut dc, &mut dr, &mut progress);
                            last = Instant::now();
                        }
                    }
                    Some(Err(e)) => {
                        // 流中断：先冲掉增量再报错（前端保留部分输出 + 错误条）。
                        flush(app, id, &mut dc, &mut dr, &mut progress);
                        return Err(e.to_string());
                    }
                    None => break,
                }
            }
            _ = tick.tick() => {
                flush(app, id, &mut dc, &mut dr, &mut progress);
                last = Instant::now();
            }
        }
    }

    let frame = ChatFrame {
        id: id.to_string(),
        content: Some(pc),
        reasoning: Some(pr),
        progress: None,
        done: true,
        stopped: flag.load(SeqCst),
        usage,
        timings,
        finish,
        ms_first_content: ms_fc,
        ms_first_reasoning: ms_fr,
        ms_total: t0.elapsed().as_millis() as u64,
    };
    let _ = app.emit("studio://chat", &frame);
    Ok(frame)
}

/// 发送一条聊天请求（流式）。body 由前端给出 messages/model 等；
/// stream/return_progress 在此强制注入。返回与结束帧同形的 ChatFrame。
#[tauri::command]
pub async fn chat_send(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    session_id: String,
    body: Value,
) -> Result<ChatFrame, String> {
    let api = state.api.read().unwrap().clone();
    let mut body = body;
    body["stream"] = json!(true);
    body["return_progress"] = json!(true);
    // reasoning_effort 钉 medium：模板顶注入的 effort 行才是所有会话共享的 13-token 头，
    // 外来条目（webchat、探测、旧会话）全是默认 high。钉 medium 后 Studio 的头行从第 8-9
    // token 分叉，公共前缀掉到 ~8 < 13，外来持有的 kRoot 接不住 —— 第一轮嫁接的死门。
    if body.get("reasoning_effort").is_none() {
        body["reasoning_effort"] = json!("medium");
    }

    // 会话嫁接的客户端门（不动引擎的对应补丁）。引擎的会话缓存（RAM 停放 + 槽内会话
    // 拷贝回读）按**纯 token 前缀**匹配恢复 parked 会话，不看 session：每个会话都以同
    // 一个 ~13 token 的聊天模板头开始，所以任何短 prompt 都能跟任何 parked 会话对上
    // 13 个 token，新会话的第一条「你好」于是被嫁接到陌生会话上（答别人的问题）。
    // 客户端对策四条，全在这条请求里：
    // 1. pin 头（stream_chat 里）——Python 侧钉住槽位，第二轮起回自己槽；chat_stop 的
    //    answer_now 也靠 x-session-id 定位在飞请求；
    // 2. 这里在前端未给 system 消息时前置一条——把本程序会话的根检查点（kRoot = 系统
    //    提示结尾）从 13 token 抬到 ~60，外来短 prompt（别家会话的「你好」、探测请求）
    //    就再也前缀匹配不进本程序的会话。system 消息用中文写：模型跟着 system 的语言
    //    走，思考（reasoning 通道）和回复都保持中文——英文 system 会让开头冒出英文/俄文。
    // 3. reasoning_effort 钉 medium（上面）——头行与外国 high 头分叉，公共前缀 ~8 < 13，
    //    外国持有接不住第一轮；
    // 4. system 带会话指纹——B 的第一轮对着 A 的家族只共享到分叉处（~31 < A 的 kRoot），
    //    跨 Studio 会话不互嫁。
    // 已知残留：与 Studio 同 effort 的外来持有仍可能匹配（稀有类）；重启或逐出后清。
    if let Some(msgs) = body["messages"].as_array_mut() {
        let fp = format!("会话指纹 {session_id}。");
        let has_system = msgs
            .iter()
            .any(|m| m["role"].as_str() == Some("system"));
        if !has_system {
            msgs.insert(
                0,
                json!({"role": "system", "content": format!("你是 Basalt Studio 里的助手。Basalt Studio 是本地 Basalt 推理引擎的客户端。思考和回复都用用户写的语言；回答保持聚焦，只在请求确实含糊时才追问细节。 {fp}")}),
            );
        } else if let Some(first) = msgs
            .iter_mut()
            .find(|m| m["role"].as_str() == Some("system"))
        {
            if let Some(cur) = first["content"].as_str() {
                if !cur.contains("会话指纹") {
                    first["content"] = json!(format!("{cur} {fp}"));
                }
            }
        }
    }

    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut m) = state.chat.stops.lock() {
        m.insert(id.clone(), flag.clone());
    }

    let t0 = Instant::now();
    let out = stream_chat(&app, &api, &id, &session_id, body, &flag, t0).await;

    if let Ok(mut m) = state.chat.stops.lock() {
        m.remove(&id);
    }
    out
}

/// 中断生成：置停止标记（done 帧 stopped=true）+ POST /v1/answer_now。
/// answer_now 以 x-session-id 头定位在飞请求（handler 的 SESSION_HEADERS 顺序）。
#[tauri::command]
pub async fn chat_stop(
    state: State<'_, AppState>,
    id: String,
    session_id: String,
) -> Result<Value, String> {
    if let Ok(m) = state.chat.stops.lock() {
        if let Some(f) = m.get(&id) {
            f.store(true, SeqCst);
        }
    }
    let api = state.api.read().unwrap().clone();
    let resp = api
        .prepare(api.client().post(format!("{}{}", api.base(), "/v1/answer_now")))
        .header("x-session-id", session_id)
        .json(&json!({}))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let value: Value = resp.json().await.map_err(|e| e.to_string())?;
    if status.is_success() {
        Ok(value)
    } else {
        Err(format!(
            "HTTP {status}: {}",
            serde_json::to_string(&value).unwrap_or_default()
        ))
    }
}

/// 加载模型（POST /v1/load）。45GB 级模型加载可达分钟级 → 不设客户端超时；
/// 前端以快照 models/health 的翻转为准，此返回值仅作确认/报错。
#[tauri::command]
pub async fn model_load(state: State<'_, AppState>, model: String) -> Result<Value, String> {
    let api = state.api.read().unwrap().clone();
    let resp = api
        .prepare(api.client().post(format!("{}{}", api.base(), "/v1/load")))
        .json(&json!({ "model": model }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let value: Value = resp.json().await.map_err(|e| e.to_string())?;
    if status.is_success() {
        Ok(value)
    } else {
        Err(format!(
            "HTTP {status}: {}",
            serde_json::to_string(&value).unwrap_or_default()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn done_frame_serializes_camel_and_skips_none() {
        let f = ChatFrame {
            id: "x".into(),
            content: Some("hi".into()),
            reasoning: None,
            progress: None,
            done: true,
            stopped: false,
            usage: Some(json!({ "prompt_tokens": 3 })),
            timings: None,
            finish: Some("stop".into()),
            ms_first_content: Some(10),
            ms_first_reasoning: None,
            ms_total: 20,
        };
        let v = serde_json::to_value(&f).unwrap();
        assert_eq!(v["done"], true);
        assert_eq!(v["msFirstContent"], 10);
        assert!(v.get("reasoning").is_none());
        assert!(v.get("timings").is_none());
        assert_eq!(v["usage"]["prompt_tokens"], 3);
    }

    #[test]
    fn delta_frame_omits_done_payload() {
        let f = ChatFrame {
            id: "x".into(),
            content: Some("hello".into()),
            reasoning: None,
            progress: Some(json!({ "read": 12, "total": 40 })),
            done: false,
            stopped: false,
            usage: None,
            timings: None,
            finish: None,
            ms_first_content: None,
            ms_first_reasoning: None,
            ms_total: 0,
        };
        let v = serde_json::to_value(&f).unwrap();
        assert_eq!(v["content"], "hello");
        assert_eq!(v["progress"]["read"], 12);
        assert!(v.get("usage").is_none());
    }
}