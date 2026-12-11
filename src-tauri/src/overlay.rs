//! 速率悬浮窗:独立无边框 webview(`index.html?win=overlay`),置顶、不占任务栏、
//! 可拖动。数据不走 tauri 事件总线——代码创建的 webview 在多窗事件投递表里
//! 对不上号(实测:主窗收帧、本窗收不到),改由 SSE 中继每帧直接
//! `WebviewWindow::eval` 推给本窗:`window.__ovlState({connected,live,slots})`。
//! 开关与位置记在 settings(overlay / overlay_x / overlay_y,位置为物理像素)。

use crate::settings::{self, Settings};
use crate::AppState;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::{
    AppHandle, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

const LABEL: &str = "overlay";
/// App URL 的 query 经 `Url::join` 原样保留(见 tauri manager/webview.rs 的
/// WebviewUrl::App 分支),前端 main.tsx 按 `?win=overlay` 切悬浮态。
const URL: &str = "index.html?win=overlay";
/// 窗尺寸(逻辑像素),与 styles 的 .overlay-pill 对应。
const WIN_W: f64 = 220.0;
const WIN_H: f64 = 80.0;
/// 拖动期间 Moved 连发,400ms 节流写盘。
const MOVE_SAVE_MS: u64 = 400;
/// 建窗/放置期的瞬时 Moved 不落盘:宽限 1.5s(曾把半路坐标存进 settings)。
const MOVE_GRACE: Duration = Duration::from_millis(1500);

fn now_ms() -> u64 {
    UNIX_EPOCH
        .elapsed()
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 与 settings.overlay 对齐(幂等):开 → 建窗或显窗;关 → 藏窗(**不拆窗** —— 拆窗再建
/// 会让新 webview 撞上加载竞态,曾出现重建后整窗白板;hide/show 保住活着的 webview、
/// React 状态和 __ovlState 钩子)。
pub fn apply(app: &AppHandle, s: &Settings) {
    if s.overlay {
        match app.get_webview_window(LABEL) {
            Some(win) => {
                let _ = win.show();
                // 丢面保险:hide→show 后 WebView2 的合成面曾整窗回成白板(现场见过一次)。
                // 原样重设一次位置,强制一次布局/重绘,把面找回来。
                if let Ok(p) = win.outer_position() {
                    let _ = win.set_position(p);
                }
                rekick(app);
            }
            None => {
                let built = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App(URL.into()))
                    .title("Basalt 速率悬浮窗")
                    .inner_size(WIN_W, WIN_H)
                    .min_inner_size(196.0, 70.0)
                    .resizable(true)
                    .decorations(false)
                    .transparent(true)
                    .always_on_top(true)
                    .skip_taskbar(true)
                    .focused(false)
                    .visible(true)
                    .build();
                match built {
                    Ok(win) => {
                        place(app, &win, s);
                        remember_move(app.clone(), &win);
                        rekick(app);
                    }
                    Err(e) => eprintln!("[overlay] build failed: {e}"),
                }
            }
        }
    } else if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.hide();
    }
}

/// 显/建窗后重推最后一帧:立即一次(webview 已加载时)+ 1.2s 补一次(建窗加载延迟,
/// 空闲期 SSE 没有新帧,不补推的话新 webview 要等下次生成才有数据)。
fn rekick(app: &AppHandle) {
    let Some(win) = app.get_webview_window(LABEL) else {
        return;
    };
    let eval_once = |w: &WebviewWindow| {
        let Ok(guard) = LAST.lock() else { return };
        let Some(v) = guard.as_ref() else { return };
        let Ok(json) = serde_json::to_string(v) else { return };
        let _ = w.eval(&format!("window.__ovlState && window.__ovlState({json})"));
    };
    eval_once(&win);
    let w2 = win.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1200)).await;
        eval_once(&w2);
    });
}

/// 位置:记住的物理坐标;没有 → 主屏右下角(缩掉任务栏,留 24px 边距)。
fn place(app: &AppHandle, win: &WebviewWindow, s: &Settings) {
    let pos = match (s.overlay_x, s.overlay_y) {
        (Some(x), Some(y)) => PhysicalPosition::new(x, y),
        _ => {
            // 主屏偶发取不到(启动早期枚举未就绪):退而取任一可用显示器;
            // 再没有就不放——留在默认位也比把窗丢在左上角死位置好认。
            let mon = match app.primary_monitor() {
                Ok(Some(m)) => Some(m),
                _ => app.available_monitors().ok().and_then(|ms| ms.into_iter().next()),
            };
            let Some(m) = mon else {
                return;
            };
            let sf = m.scale_factor();
            let w = WIN_W * sf;
            let h = WIN_H * sf;
            PhysicalPosition::new(
                (m.position().x as f64 + m.size().width as f64 - w - 24.0 * sf) as i32,
                (m.position().y as f64 + m.size().height as f64 - h - 76.0 * sf) as i32,
            )
        }
    };
    let _ = win.set_position(pos);
}

/// 拖动 → 记住位置:Moved(物理像素)节流落盘。
fn remember_move(app: AppHandle, win: &WebviewWindow) {
    let last = Arc::new(AtomicU64::new(0));
    let throttled = last.clone();
    let born = Instant::now();
    // 闭包要 'static:on_window_event 拿的是所有权回调,引用活不够 → 克隆句柄进闭包。
    let win2 = win.clone();
    win.on_window_event(move |ev| {
        let WindowEvent::Moved(pos) = ev else {
            return;
        };
        // 建窗/放置期的瞬时 Moved 不落盘。
        if born.elapsed() < MOVE_GRACE {
            return;
        }
        // 陈旧事件守卫:建窗/放置期的 Moved 可能迟到(事件队列延迟),带着创建默认
        // 坐标越过宽限落盘 → 下次启动 place() 跟着存位把窗丢在错误位置(现场见过
        // 左上角死位置)。对照窗的实际当前坐标:对不上 = 陈旧事件,丢。
        if let Ok(actual) = win2.outer_position() {
            if actual.x != pos.x || actual.y != pos.y {
                return;
            }
        }
        let ms = now_ms();
        if ms.saturating_sub(throttled.load(SeqCst)) < MOVE_SAVE_MS {
            return;
        }
        throttled.store(ms, SeqCst);
        let Some(st) = app.try_state::<AppState>() else {
            return;
        };
        let Ok(mut s) = st.settings.write() else {
            return;
        };
        s.overlay_x = Some(pos.x);
        s.overlay_y = Some(pos.y);
        let _ = settings::save(&app, &s);
    });
}

/// 最后一帧紧凑帧:显/建窗后重推用(见 rekick)。
static LAST: Mutex<Option<serde_json::Value>> = Mutex::new(None);

/// 中继直推:SSE state_loop 拿到帧(或连接态变化)后调用,eval 进悬浮窗 webview。
/// 紧凑帧只带前端要的两块(live / slots),省 eval 体积。
pub fn push_state(app: &AppHandle, compact: &serde_json::Value) {
    if let Ok(mut guard) = LAST.lock() {
        *guard = Some(compact.clone());
    }
    let Some(win) = app.get_webview_window(LABEL) else {
        return;
    };
    let Ok(json) = serde_json::to_string(compact) else {
        return;
    };
    let _ = win.eval(&format!("window.__ovlState && window.__ovlState({json})"));
}

/// 悬浮窗 × 按钮:开关 + 落盘 + 建/拆窗。设置页的开关走 settings_set → apply。
#[tauri::command]
pub fn overlay_set(state: State<'_, AppState>, visible: bool) -> Result<(), String> {
    let snap = {
        let mut s = state.settings.write().unwrap();
        s.overlay = visible;
        settings::save(&state.app, &s)?;
        s.clone()
    };
    apply(&state.app, &snap);
    Ok(())
}