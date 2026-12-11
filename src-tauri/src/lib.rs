mod api;
mod chat;
mod models;
mod modelsrc;
mod overlay;
mod service;
mod settings;
mod sse;
mod tray;
mod update;

use api::BasaltApi;
use modelsrc::ConvertCtl;
use serde::Serialize;
use sse::RelayCtl;
use settings::Settings;
use std::sync::RwLock;
use tauri::{AppHandle, Manager, State};

pub struct AppState {
    pub app: AppHandle,
    pub settings: RwLock<Settings>,
    pub api: RwLock<BasaltApi>,
    pub relay: RelayCtl,
    pub chat: chat::ChatCtl,
    pub svc: service::ServiceCtl,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeOut {
    pub reachable: bool,
    pub health: Option<serde_json::Value>,
    pub status: Option<serde_json::Value>,
}

// ---- IPC 命令（首版子集，技术文档 §5.5） ----

#[tauri::command]
fn settings_get(state: State<'_, AppState>) -> Settings {
    state.settings.read().unwrap().clone()
}

#[tauri::command]
async fn settings_set(
    state: State<'_, AppState>,
    settings: Settings,
) -> Result<Settings, String> {
    if settings.port == 0 {
        return Err("port must be non-zero".into());
    }
    settings::save(&state.app, &settings)?;
    let api = BasaltApi::new(&settings);
    *state.settings.write().unwrap() = settings.clone();
    *state.api.write().unwrap() = api.clone();
    // 新一轮中继：旧任务 abort，新任务按新地址重连。
    state.relay.spawn(state.app.clone(), api);
    // 悬浮窗开关随设置生效（幂等：开→建窗，关→拆窗）。
    overlay::apply(&state.app, &settings);
    Ok(settings)
}

#[tauri::command]
async fn basalt_probe(state: State<'_, AppState>) -> Result<ProbeOut, String> {
    let api = state.api.read().unwrap().clone();
    let mut out = ProbeOut::default();
    out.reachable = api.probe().await;
    if out.reachable {
        out.health = api.json("/health").await.ok();
        out.status = api.json("/v1/status").await.ok();
    }
    Ok(out)
}

#[tauri::command]
async fn basalt_status(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let api = state.api.read().unwrap().clone();
    api.json("/v1/status").await
}

#[tauri::command]
async fn basalt_health(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let api = state.api.read().unwrap().clone();
    api.json("/health").await
}

#[tauri::command]
async fn basalt_models(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let api = state.api.read().unwrap().clone();
    api.json("/v1/models").await
}

#[tauri::command]
fn totals_get(state: State<'_, AppState>) -> Option<serde_json::Value> {
    let cfg = state.settings.read().unwrap().config_path.clone();
    api::read_totals(cfg.as_deref())
}

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// 退出应用(杀进程):设置页「退出」按钮与托盘菜单退出同义。引擎树独立,不陪葬。
#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

pub fn run() {
    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            let s = settings::load(&handle);
            let api = BasaltApi::new(&s);
            let relay = RelayCtl::default();
            relay.spawn(handle.clone(), api.clone());
            handle.manage(AppState {
                app: handle.clone(),
                settings: RwLock::new(s.clone()),
                api: RwLock::new(api),
                relay,
                chat: chat::ChatCtl::default(),
                svc: service::ServiceCtl::default(),
            });
            handle.manage(ConvertCtl::default());
            // 悬浮窗：上次开着就在启动时恢复（位置记在 settings）。
            overlay::apply(&handle, &s);
            // 托盘：主窗 × = 隐藏(任务栏按钮消失);托盘左键/双击或再跑一次快捷方式捞回;退出走托盘菜单/设置页。
            tray::install(app)?;
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // 单实例：第二次启动时插件发现已有实例，把参数递过去后第二个进程立刻退出；
        // 第一个实例在这里收到回调，把主窗捞回前台（× 隐藏/最小化都还原）。
        // 注意：Windows 上 set_focus 对隐藏窗是 no-op，必须先显式 show()。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .invoke_handler(tauri::generate_handler![
            settings_get,
            settings_set,
            basalt_probe,
            basalt_status,
            basalt_health,
            basalt_models,
            totals_get,
            app_version,
            app_quit,
            models::local_models,
            chat::chat_send,
            chat::chat_stop,
            chat::model_load,
            api::engine_update,
            service::service_start,
            service::service_stop,
            update::engine_update_check,
            update::engine_update_apply,
            update::basalt_present,
            update::basalt_install,
            modelsrc::model_catalog,
            modelsrc::model_check_folder,
            modelsrc::model_convert,
            modelsrc::model_convert_cancel,
            modelsrc::model_add,
            overlay::overlay_set
        ])
        .run(tauri::generate_context!())
        .expect("error while running Basalt Studio");
}