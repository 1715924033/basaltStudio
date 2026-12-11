use crate::api::BasaltApi;
use futures_util::StreamExt;
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

/// `studio://state` 负载：SSE 事件名 + 解析后的合并快照。
/// 快照顶层（实测 0.7.2）：slots / engine / live / requests / best / totals /
/// conversation / hardware / hardware_static / history / models / swap / startup。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatePayload {
    pub event: String,
    pub data: serde_json::Value,
}

/// `studio://service` 负载：中继连接状态（前端状态条据此派生相位）。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServicePayload {
    pub stream: &'static str,
    pub connected: bool,
    pub at: f64,
}

/// 中继控制器：state + logs 两条 SSE 循环，带代（generation）防双跑。
/// settings_set 后 spawn 新一轮：gen+1，旧任务 abort + 自查 stale 退出。
#[derive(Default)]
pub struct RelayCtl {
    cur: Arc<AtomicU64>,
    tasks: Mutex<Vec<tauri::async_runtime::JoinHandle<()>>>,
}

impl RelayCtl {
    pub fn spawn(&self, app: AppHandle, api: BasaltApi) {
        let gen = self.cur.fetch_add(1, SeqCst) + 1;
        if let Ok(mut tasks) = self.tasks.lock() {
            for task in tasks.drain(..) {
                task.abort();
            }
        }
        let cur = self.cur.clone();
        let state_task =
            tauri::async_runtime::spawn(state_loop(app.clone(), api.clone(), gen, cur.clone()));
        let log_task = tauri::async_runtime::spawn(log_loop(app, api, gen, cur));
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.push(state_task);
            tasks.push(log_task);
        }
    }
}

fn now() -> f64 {
    UNIX_EPOCH
        .elapsed()
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn stale(cur: &AtomicU64, gen: u64) -> bool {
    cur.load(SeqCst) != gen
}

/// 增量 SSE 分帧器：喂入（UTF-8 lossy）文本块，产出 `\n\n` 分隔的完整帧。
#[derive(Default)]
pub struct SseBuf {
    text: String,
}

impl SseBuf {
    pub fn push(&mut self, chunk: &str) -> Vec<String> {
        self.text.push_str(chunk);
        let mut frames = Vec::new();
        loop {
            let Some(pos) = self.text.find("\n\n") else { break };
            let frame: String = self.text.drain(..pos + 2).collect();
            let frame = frame.trim_end_matches('\n').to_string();
            if !frame.trim().is_empty() {
                frames.push(frame);
            }
        }
        frames
    }
}

/// 解析一帧：`event:` 行 + 一个或多个 `data:` 行（JSON）。
/// 无 `data:` 行（如 `: ping` 注释帧）或 JSON 解析失败（如 `data: [DONE]`）→ None。
pub(crate) fn parse_frame(frame: &str) -> Option<(String, serde_json::Value)> {
    let mut event = String::new();
    let mut data_lines: Vec<&str> = Vec::new();
    for line in frame.lines() {
        if let Some(rest) = line.strip_prefix("event:") {
            event = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    if data_lines.is_empty() {
        return None;
    }
    let data: serde_json::Value = serde_json::from_str(&data_lines.join("\n")).ok()?;
    let event = if event.is_empty() {
        "message".to_string()
    } else {
        event
    };
    Some((event, data))
}

const STATE_PATH: &str = "/api/state/stream";

/// 状态流中继：1Hz + 变化推送；断线指数退避（0.5s → 10s）重连。
async fn state_loop(app: AppHandle, api: BasaltApi, gen: u64, cur: Arc<AtomicU64>) {
    let mut backoff = Duration::from_millis(500);
    loop {
        if stale(&cur, gen) {
            return;
        }
        if let Ok(resp) = api.stream(STATE_PATH).await {
            if resp.status().is_success() {
                backoff = Duration::from_millis(500);
                let _ = app.emit(
                    "studio://service",
                    ServicePayload {
                        stream: "state",
                        connected: true,
                        at: now(),
                    },
                );
                // 悬浮窗直推通道:连接即报在线(事件总线对代码建的 webview 不可靠)。
                crate::overlay::push_state(&app, &serde_json::json!({ "connected": true }));
                let mut sse = SseBuf::default();
                let mut stream = resp.bytes_stream();
                loop {
                    if stale(&cur, gen) {
                        return;
                    }
                    match stream.next().await {
                        Some(Ok(chunk)) => {
                            let text = String::from_utf8_lossy(&chunk).replace("\r\n", "\n");
                            for frame in sse.push(&text) {
                                if let Some((event, data)) = parse_frame(&frame) {
                                    if event == "state" {
                                        // 只推悬浮窗要的两块,省 eval 体积。
                                        crate::overlay::push_state(
                                            &app,
                                            &serde_json::json!({
                                                "connected": true,
                                                "live": data.get("live"),
                                                "slots": data.get("slots"),
                                            }),
                                        );
                                    }
                                    let _ = app.emit(
                                        "studio://state",
                                        StatePayload { event, data },
                                    );
                                }
                            }
                        }
                        Some(Err(_)) | None => break,
                    }
                }
            }
        }
        let _ = app.emit(
            "studio://service",
            ServicePayload {
                stream: "state",
                connected: false,
                at: now(),
            },
        );
        crate::overlay::push_state(&app, &serde_json::json!({ "connected": false }));
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(10));
    }
}

/// 日志流中继：带游标重连（`?after=<next>&instance=<id>`，与官方控制台同口径）；
/// 游标丢失时服务端回放缓冲，前端按 line.id 去重兜底。
async fn log_loop(app: AppHandle, api: BasaltApi, gen: u64, cur: Arc<AtomicU64>) {
    let mut backoff = Duration::from_millis(700);
    let mut cursor: Option<i64> = None;
    let mut instance: Option<String> = None;
    loop {
        if stale(&cur, gen) {
            return;
        }
        // instance id 实测为短 token（如 "s1"/hex），无需百分号编码。
        let path = match (&cursor, &instance) {
            (Some(n), Some(inst)) => format!("/api/logs/stream?after={n}&instance={inst}"),
            _ => "/api/logs/stream".to_string(),
        };
        if let Ok(resp) = api.stream(&path).await {
            if resp.status().is_success() {
                backoff = Duration::from_millis(700);
                let _ = app.emit(
                    "studio://service",
                    ServicePayload {
                        stream: "logs",
                        connected: true,
                        at: now(),
                    },
                );
                let mut sse = SseBuf::default();
                let mut stream = resp.bytes_stream();
                loop {
                    if stale(&cur, gen) {
                        return;
                    }
                    match stream.next().await {
                        Some(Ok(chunk)) => {
                            let text = String::from_utf8_lossy(&chunk).replace("\r\n", "\n");
                            for frame in sse.push(&text) {
                                if let Some((_, data)) = parse_frame(&frame) {
                                    if let Some(n) = data.get("next").and_then(|v| v.as_i64()) {
                                        cursor = Some(n);
                                    }
                                    if let Some(i) =
                                        data.get("instance_id").and_then(|v| v.as_str())
                                    {
                                        instance = Some(i.to_string());
                                    }
                                    let _ = app.emit("studio://log", data);
                                }
                            }
                        }
                        Some(Err(_)) | None => break,
                    }
                }
            }
        }
        let _ = app.emit(
            "studio://service",
            ServicePayload {
                stream: "logs",
                connected: false,
                at: now(),
            },
        );
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_state_frame() {
        let frame = "event: state\ndata: {\"live\":{\"state\":\"idle\"},\"n\":1}";
        let (event, data) = parse_frame(frame).unwrap();
        assert_eq!(event, "state");
        assert_eq!(data["live"]["state"], "idle");
    }

    #[test]
    fn splitter_handles_partial_frames() {
        let mut buf = SseBuf::default();
        assert!(buf.push("event: state\ndata: {\"a\":").is_empty());
        let frames = buf.push("1}\n\nevent: logs\ndata: {\"b\":2}\n\n");
        assert_eq!(frames.len(), 2);
        assert_eq!(parse_frame(&frames[0]).unwrap().1["a"], 1);
        assert_eq!(parse_frame(&frames[1]).unwrap().1["b"], 2);
    }
}