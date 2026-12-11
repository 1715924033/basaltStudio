use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// 应用设置，持久化于 `%APPDATA%\basalt-studio\settings.json`。
/// 字段：服务地址 + 配置文件路径（推导 totals 文件）+ 引擎 exe 路径（服务启停用）+ 可选 api-key。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub host: String,
    pub port: u16,
    pub config_path: Option<String>,
    /// basalt.exe 路径(service_start 用);旧 settings.json 没有此键时落到本机默认。
    #[serde(default = "default_exe_path")]
    pub exe_path: Option<String>,
    pub api_key: Option<String>,
    /// 速率悬浮窗开关(设置页开关 / 悬浮窗 × 按钮)。
    pub overlay: bool,
    /// 悬浮窗位置(物理像素,拖动后记住);None = 主屏右下角默认位。
    pub overlay_x: Option<i32>,
    pub overlay_y: Option<i32>,
}

fn default_exe_path() -> Option<String> {
    Some(r"D:\app\basalt\bin\basalt.exe".to_string())
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: 8080,
            // 本机现状：Qwen4 工作区（见技术文档 §1.3）
            config_path: Some(r"D:\modle\Qwen\basalt_config.json".to_string()),
            exe_path: default_exe_path(),
            api_key: None,
            overlay: false,
            overlay_x: None,
            overlay_y: None,
        }
    }
}

fn file_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("settings.json"))
}

// ═══════════════════ 首装/路径自愈 ═══════════════════
// 存的路径(或默认值)在盘上不存在时重找一遍:首次安装到别的机器、
// 或 basalt 搬家之后,不必去设置页手填。

pub fn path_ok(p: &Option<String>) -> bool {
    p.as_deref()
        .map(|x| !x.is_empty() && Path::new(x).exists())
        .unwrap_or(false)
}

/// 运行中的 basalt.exe:(exe 路径, --config 参数)。一次 CIM 查询,不闪窗。
/// 命令行带 serve 的根启动器优先——它身上挂着真正在用的 config。
#[cfg(windows)]
fn running_basalt() -> Option<(String, Option<String>)> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process -Filter \"Name='basalt.exe'\" | ForEach-Object { \"$($_.ExecutablePath)|$($_.CommandLine)\" }",
        ])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut any: Option<String> = None;
    for line in text.lines() {
        let Some((exe, cmd)) = line.split_once('|') else {
            continue;
        };
        if exe.is_empty() {
            continue;
        }
        if any.is_none() {
            any = Some(exe.to_string());
        }
        if cmd.contains("serve") {
            if let Some(cfg) = cmd.split("--config").nth(1) {
                let cfg = cfg.split_whitespace().next().unwrap_or("").trim_matches('"');
                if !cfg.is_empty() && Path::new(cfg).exists() {
                    return Some((exe.to_string(), Some(cfg.to_string())));
                }
            }
        }
    }
    any.map(|e| (e, None))
}

/// basalt.exe:运行中的进程 → 常见安装根 → PATH。
pub fn detect_exe() -> Option<String> {
    #[cfg(windows)]
    if let Some((exe, _)) = running_basalt() {
        if Path::new(&exe).exists() {
            return Some(exe);
        }
    }
    let mut bases: Vec<String> = vec!["D:\\".to_string(), "C:\\".to_string()];
    for env in ["LOCALAPPDATA", "USERPROFILE", "PROGRAMFILES", "PROGRAMFILES(X86)"] {
        if let Ok(v) = std::env::var(env) {
            bases.push(v);
        }
    }
    let suffixes = ["basalt\\bin\\basalt.exe", "app\\basalt\\bin\\basalt.exe"];
    for b in &bases {
        for s in &suffixes {
            let p = format!("{b}{s}");
            if Path::new(&p).exists() {
                return Some(p);
            }
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(';') {
            let dir = dir.trim_end_matches('\\');
            if dir.is_empty() {
                continue;
            }
            let p = format!("{dir}\\basalt.exe");
            if Path::new(&p).exists() {
                return Some(p);
            }
        }
    }
    None
}

/// serve config:运行中 serve 的 --config → 常见模型目录一层扫描。
fn detect_config() -> Option<String> {
    #[cfg(windows)]
    if let Some((_, Some(cfg))) = running_basalt() {
        return Some(cfg);
    }
    let mut roots: Vec<String> = vec![
        "D:\\modle".to_string(),
        "D:\\models".to_string(),
        "C:\\modle".to_string(),
        "C:\\models".to_string(),
    ];
    for env in ["USERPROFILE", "LOCALAPPDATA"] {
        if let Ok(v) = std::env::var(env) {
            roots.push(format!("{v}\\modle"));
            roots.push(format!("{v}\\models"));
        }
    }
    for r in &roots {
        let Ok(rd) = fs::read_dir(r) else {
            continue;
        };
        for e in rd.flatten() {
            let p = e.path().join("basalt_config.json");
            if p.is_file() {
                return Some(p.to_string_lossy().into_owned());
            }
        }
    }
    None
}

/// 自愈:exe / config 路径不在盘上就重找;找到即更新(调用方落盘)。
fn repair(s: Settings) -> Settings {
    let mut s = s;
    if !path_ok(&s.exe_path) {
        if let Some(exe) = detect_exe() {
            s.exe_path = Some(exe);
        }
    }
    if !path_ok(&s.config_path) {
        if let Some(cfg) = detect_config() {
            s.config_path = Some(cfg);
        }
    }
    s
}

pub fn load(app: &AppHandle) -> Settings {
    let s = match file_path(app) {
        Some(path) => fs::read_to_string(&path)
            .ok()
            .map(|t| {
                // 手改/PowerShell 5.1 写出的 UTF8 可能带 BOM,serde_json 不认 → 静默落默认值。
                let t = t.strip_prefix('\u{feff}').unwrap_or(&t);
                serde_json::from_str(t).unwrap_or_default()
            })
            .unwrap_or_default(),
        None => Settings::default(),
    };
    let repaired = repair(s.clone());
    if repaired != s {
        let _ = save(app, &repaired);
    }
    repaired
}

pub fn save(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let path = file_path(app).ok_or("app config dir unavailable")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    let text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    fs::write(&path, text).map_err(|e| format!("write {}: {e}", path.display()))
}