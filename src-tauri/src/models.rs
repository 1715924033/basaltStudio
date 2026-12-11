//! 本地模型:basalt_config.json 里配置的模型列表,附文件元数据(大小/修改时间)。
//! 不扫盘 —— 配置就是清单;列表顺序 = 配置顺序 = 状态流 models 行的顺序,
//! 服务页用 configIndex 对位取每行的加载状态。

use serde::Serialize;
use std::{fs, path::PathBuf, time::UNIX_EPOCH};
use tauri::State;

use crate::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModel {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
    /// 配置里 models 数组的下标(状态流 models 行同序对位)。
    pub config_index: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModelsOut {
    /// 配置目录(前端显示相对路径用)。
    pub dir: Option<String>,
    pub models: Vec<LocalModel>,
}

/// 配置的 models 数组 → 绝对路径列表。
/// v2: models[] 每项 {model: "models/xxx.basalt", ...};v1: server.model 单个。
fn configured_paths(config_path: &str) -> (Option<PathBuf>, Vec<PathBuf>) {
    let raw = match fs::read_to_string(config_path) {
        Ok(v) => v,
        Err(_) => return (None, Vec::new()),
    };
    let base = PathBuf::from(config_path)
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_default();
    let v: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return (None, Vec::new()),
    };
    let mut out = Vec::new();
    if let Some(arr) = v["models"].as_array() {
        for m in arr {
            if let Some(p) = m["model"].as_str() {
                out.push(base.join(p));
            }
        }
    } else if let Some(p) = v["server"]["model"].as_str() {
        out.push(base.join(p));
    }
    (Some(base), out)
}

/// 文件大小 + 修改时间(毫秒);文件不存在记 0。
fn meta(p: &PathBuf) -> (u64, u64) {
    match fs::metadata(p) {
        Ok(m) => (
            m.len(),
            m.modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        ),
        Err(_) => (0, 0),
    }
}

#[tauri::command]
pub fn local_models(state: State<'_, AppState>) -> LocalModelsOut {
    let config_path = {
        let s = state.settings.read().unwrap();
        s.config_path.clone().unwrap_or_default()
    };
    let (dir, paths) = configured_paths(&config_path);
    let models = paths
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let (size_bytes, modified_ms) = meta(p);
            LocalModel {
                name: p
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| p.to_string_lossy().into_owned()),
                path: p.to_string_lossy().into_owned(),
                size_bytes,
                modified_ms,
                config_index: i,
            }
        })
        .collect();
    LocalModelsOut {
        dir: dir.map(|d| d.to_string_lossy().into_owned()),
        models,
    }
}
