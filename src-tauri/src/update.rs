//! 引擎升级:GitHub release 压缩包 → 下载/解压/停/备份/替换/同步依赖/启动/验证。
//!
//! 事实依据(docs/platforms.md#release-archives):release 包装着 bin/(4 个 exe)、
//! serve/、tools/、data/、requirements.txt、docs 与许可证 —— 不含 CUDA 库、不含
//! Python 环境。所以升级 = 换文件 + venv 依赖核对(pin 全对齐时 pip 是空转)。
//!
//! 流程:① 查 releases/latest 选平台资产 ② 下载(服务还在跑,零停机) ③ 解压
//! ④ 停(taskkill 树) ⑤ 备份(bin/serve/tools 改名进 .update-backup\prev)
//! ⑥ 替换(覆盖拷贝) ⑦ pip 同步 ⑧ 启动 ⑨ 验证(/health 60s 内应答)。
//! ⑦/⑨ 失败 → 备份移回 + 重启 = 回滚。停没停干净时 ⑤ 的 rename 会失败
//! (exe 被进程锁着),替换动不了任何文件 —— 天然的守卫。
//!
//! 进度走 `studio://update` 事件(服务页进度卡);UPGRADING 防双击。

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::{service, AppState};

pub const UPDATE_EVENT: &str = "studio://update";

/// 进度事件:stage 英文键(check/download/extract/stop/backup/replace/deps/
/// start/verify/done/error/rollback),message 是现成中文;percent 只有下载时给。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub stage: String,
    pub percent: Option<f64>,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckOut {
    pub latest: Option<String>,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    pub ok: bool,
    /// 升到的版本(tag)。
    pub to: Option<String>,
    /// 失败后是否自动回滚了。
    pub rolled_back: bool,
    pub message: String,
}

/// 防双击:全 app 一次只跑一个升级。
static UPGRADING: AtomicBool = AtomicBool::new(false);

fn emit(app: &AppHandle, stage: &str, percent: Option<f64>, message: impl Into<String>) {
    emit_ev(app, UPDATE_EVENT, stage, percent, message);
}

/// 指定事件名的进度推送(升级走 UPDATE_EVENT,首装走 INSTALL_EVENT)。
fn emit_ev(
    app: &AppHandle,
    event: &str,
    stage: &str,
    percent: Option<f64>,
    message: impl Into<String>,
) {
    let _ = app.emit(
        event,
        UpdateProgress {
            stage: stage.to_string(),
            percent,
            message: message.into(),
        },
    );
}

/// 平台资产后缀:windows-x64 / windows-arm64(.zip)。
fn platform_suffix() -> &'static str {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x64"
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        "windows-arm64"
    } else {
        "windows-x64" // 兜底(app 目前只上 Windows)
    }
}

/// 归一化的 release 信息:tag + 平台资产。
struct ReleaseInfo {
    tag: String,
    asset_name: String,
    asset_url: String,
    asset_size: Option<u64>,
}

/// 最新 release。① API(有精确资产清单);② 403/429/缺 tag 就退 atom 兜底
/// (github.com 直连,不吃 API 额度——共享出口 IP 很容易打满 60 次/小时),
/// 从 entry 的 releases/tag/ 链接解析 tag,按官方格式拼下载 URL,HEAD 拿大小。
async fn fetch_latest_release() -> Result<Option<ReleaseInfo>, String> {
    let api = api_release().await;
    if let Ok(Some(rel)) = &api {
        if let Some(info) = from_api(rel) {
            return Ok(Some(info));
        }
    }
    if let Some(info) = atom_release().await {
        return Ok(Some(info));
    }
    match api {
        Ok(_) => Ok(None),
        Err(e) => Err(e),
    }
}

/// API 路:releases/latest → JSON;404(无 release)→ None。
async fn api_release() -> Result<Option<serde_json::Value>, String> {
    let resp = reqwest::Client::new()
        .get("https://api.github.com/repos/jesdga95/basalt/releases/latest")
        .header("User-Agent", "basalt-studio")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    Ok(Some(resp.json().await.map_err(|e| e.to_string())?))
}

/// API JSON → ReleaseInfo(tag + 平台资产齐全)。
fn from_api(rel: &serde_json::Value) -> Option<ReleaseInfo> {
    let tag = rel["tag_name"].as_str()?;
    let (name, url, size) = pick_asset(rel)?;
    Some(ReleaseInfo {
        tag: tag.to_string(),
        asset_name: name,
        asset_url: url,
        asset_size: Some(size),
    })
}

/// atom 兜底:第一条 entry → releases/tag/ 链接里抠 tag → 拼下载 URL → HEAD 大小。
async fn atom_release() -> Option<ReleaseInfo> {
    let body = reqwest::Client::new()
        .get("https://github.com/jesdga95/basalt/releases.atom")
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;
    let mut parts = body.split("<entry>");
    parts.next()?;
    let entry = parts.next()?;
    let (_, rest) = entry.split_once("releases/tag/")?;
    let tag: String = rest
        .chars()
        .take_while(|c| !matches!(c, '"' | '<' | '/' | '&'))
        .collect();
    if tag.is_empty() {
        return None;
    }
    let name = format!("basalt-{tag}-{}.zip", platform_suffix());
    let url = format!("https://github.com/jesdga95/basalt/releases/download/{tag}/{name}");
    let size = head_size(&url).await;
    Some(ReleaseInfo {
        tag,
        asset_name: name,
        asset_url: url,
        asset_size: size,
    })
}

/// HEAD 下载 URL 拿大小。直接读 content-length header——reqwest 的
/// content_length() 对 HEAD 响应报 0(重定向落 Azure Blob,header 才是真话);
/// 拿不到就不显示大小。
async fn head_size(url: &str) -> Option<u64> {
    let resp = reqwest::Client::new().head(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .filter(|n| *n > 0)
}

/// release 里挑平台资产:名字以 -{platform_suffix}.zip 结尾。
fn pick_asset(rel: &serde_json::Value) -> Option<(String, String, u64)> {
    let want = format!("-{}.zip", platform_suffix());
    let arr = rel["assets"].as_array()?;
    let a = arr.iter().find(|a| {
        a["name"]
            .as_str()
            .map(|n| n.ends_with(&want))
            .unwrap_or(false)
    })?;
    Some((
        a["name"].as_str()?.to_string(),
        a["browser_download_url"].as_str()?.to_string(),
        a["size"].as_u64().unwrap_or(0),
    ))
}

#[tauri::command]
pub async fn engine_update_check() -> Result<UpdateCheckOut, String> {
    let Some(info) = fetch_latest_release().await? else {
        return Ok(UpdateCheckOut {
            latest: None,
            asset_name: None,
            asset_url: None,
            asset_size: None,
        });
    };
    Ok(UpdateCheckOut {
        latest: Some(info.tag),
        asset_name: Some(info.asset_name),
        asset_url: Some(info.asset_url),
        asset_size: info.asset_size,
    })
}

#[tauri::command]
pub async fn engine_update_apply(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateResult, String> {
    if UPGRADING.swap(true, Ordering::SeqCst) {
        return Err("升级已在进行中".into());
    }
    let out = apply(&app, &state).await;
    UPGRADING.store(false, Ordering::SeqCst);
    out
}

// ── 主流程 ─────────────────────────────────────────────────────────────

async fn apply(app: &AppHandle, state: &AppState) -> Result<UpdateResult, String> {
    let s = state.settings.read().unwrap().clone();
    let exe = s
        .exe_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or("basalt.exe 路径未设置（设置页）")?
        .to_string();
    let exe_path = PathBuf::from(&exe);
    // 安装根 = bin\basalt.exe 的上一级(D:\app\basalt)。
    let root = exe_path
        .parent()
        .and_then(|p| p.parent())
        .ok_or(format!("exePath 推不出安装根：{exe}"))?
        .to_path_buf();
    let config = s
        .config_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or("basalt_config.json 路径未设置（设置页）")?
        .to_string();
    let base = format!("http://{}:{}", s.host, s.port);

    // ① 查:最新 release + 平台资产(API 优先,atom 兜底)。
    emit(app, "check", None, "查询 GitHub releases…");
    let Some(info) = fetch_latest_release().await? else {
        return Ok(fail(app, None, "GitHub 上没有 release"));
    };
    let tag = info.tag;
    let name = info.asset_name;
    let url = info.asset_url;
    let size = info.asset_size.unwrap_or(0);

    // ② 下载(服务还在跑——零停机就在这一步)。
    //    暂存里已有同名同尺寸 zip(手工预置/上次留下的) → 跳过下载。
    let staging = std::env::temp_dir().join(format!(
        "basalt-update-{}",
        tag.trim_start_matches('v')
    ));
    let zip_path = staging.join(&name);
    let staged = size > 0
        && fs::metadata(&zip_path)
            .map(|m| m.len() == size)
            .unwrap_or(false);
    if !staged {
        let _ = fs::remove_dir_all(&staging);
        fs::create_dir_all(&staging).map_err(|e| format!("建暂存目录失败：{e}"))?;
        emit(
            app,
            "download",
            Some(0.0),
            format!("下载 {name}({:.1} MB)…", size as f64 / 1_048_576.0),
        );
        download(&url, &zip_path, &|s, p, m| emit_ev(app, UPDATE_EVENT, s, p, m)).await?;
    }

    // ③ 解压。
    emit(app, "extract", None, "解压…");
    let extracted = staging.join("extracted");
    fs::create_dir_all(&extracted).map_err(|e| e.to_string())?;
    extract_zip(&zip_path, &extracted)?;
    // 包根:含 bin/ 的目录(解压根自身或单层子目录都认)。
    let Some(src) = package_root(&extracted) else {
        let _ = fs::remove_dir_all(&staging);
        return Ok(fail(app, Some(&tag), "包里没找到 bin/ 目录"));
    };

    // ④ 停服务(树还活着时 bin 被锁 → ⑤ rename 失败,天然守卫)。
    emit(app, "stop", None, "停止服务…");
    if let Some(r) = service::find_root(s.port) {
        let _ = service::kill_tree(&base, r).await;
    }
    *state.svc.spawned.lock().unwrap() = None;

    // ⑤ 备份:bin/serve/tools 整目录改名(改名瞬时,不复制)。
    emit(app, "backup", None, "备份旧版…");
    let backup = root.join(".update-backup").join("prev");
    let _ = fs::remove_dir_all(&backup);
    fs::create_dir_all(&backup).map_err(|e| format!("建备份目录失败：{e}"))?;
    let parts = ["bin", "serve", "tools"];
    for part in parts {
        let from = root.join(part);
        if from.is_dir() {
            fs::rename(&from, backup.join(part)).map_err(|e| {
                format!("备份 {part} 失败（服务没停干净?）：{e}")
            })?;
        }
    }

    // ⑥ 替换:覆盖拷贝;data/requirements.txt 有就带上(data 不备份,见文件头)。
    emit(app, "replace", None, "替换文件…");
    for part in parts {
        copy_dir_over(&src.join(part), &root.join(part))
            .map_err(|e| format!("替换 {part} 失败：{e}"))?;
    }
    if src.join("data").is_dir() {
        let _ = copy_dir_over(&src.join("data"), &root.join("data"));
    }
    if src.join("requirements.txt").is_file() {
        let _ = fs::copy(src.join("requirements.txt"), root.join("requirements.txt"));
    }

    // ⑦ 同步依赖:pip install -r(pin 全对齐 = 验证级空转)。失败 → 回滚。
    emit(app, "deps", None, "同步 Python 依赖…");
    if !sync_deps(&root) {
        return rollback(app, state, &root, &backup, &exe, &config, &staging, &base, s.port, Some(&tag)).await;
    }

    // ⑧ 启动。
    emit(app, "start", None, "启动服务…");
    let pid = match service::spawn_serve(&exe, &config) {
        Ok(pid) => pid,
        Err(e) => {
            // 连拉都拉不起 → 备份移回,完事。
            restore(&root, &backup);
            let _ = fs::remove_dir_all(&staging);
            return Ok(UpdateResult {
                ok: false,
                to: Some(tag),
                rolled_back: true,
                message: format!("启动失败，已回滚：{e}"),
            });
        }
    };
    *state.svc.spawned.lock().unwrap() = Some(pid);

    // ⑨ 验证:/health 60s 内应答(加载中算应答——serve 层先监听)。
    emit(app, "verify", None, "验证中（等 /health 应答）…");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(1500))
        .build()
        .map_err(|e| e.to_string())?;
    let mut healthy = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        if let Ok(resp) = client.get(format!("{base}/health")).send().await {
            if resp.status().is_success() {
                healthy = true;
                break;
            }
        }
    }
    if !healthy {
        return rollback(app, state, &root, &backup, &exe, &config, &staging, &base, s.port, Some(&tag)).await;
    }

    // 完成:清暂存。
    let _ = fs::remove_dir_all(&staging);
    let msg = format!("已升级到 {tag}");
    emit(app, "done", Some(100.0), &msg);
    Ok(UpdateResult {
        ok: true,
        to: Some(tag),
        rolled_back: false,
        message: msg,
    })
}

/// 还没动过文件时的失败结果。
fn fail(app: &AppHandle, to: Option<&str>, message: &str) -> UpdateResult {
    emit(app, "error", None, message);
    UpdateResult {
        ok: false,
        to: to.map(str::to_string),
        rolled_back: false,
        message: message.to_string(),
    }
}

/// 回滚:收掉半死的树(若有)→ 备份移回 → 重启。
async fn rollback(
    app: &AppHandle,
    state: &AppState,
    root: &Path,
    backup: &Path,
    exe: &str,
    config: &str,
    staging: &Path,
    base: &str,
    port: u16,
    to: Option<&str>,
) -> Result<UpdateResult, String> {
    emit(app, "rollback", None, "回滚中…");
    if let Some(r) = service::find_root(port) {
        let _ = service::kill_tree(base, r).await;
    }
    restore(root, backup);
    if let Ok(pid) = service::spawn_serve(exe, config) {
        *state.svc.spawned.lock().unwrap() = Some(pid);
    }
    let _ = fs::remove_dir_all(staging);
    Ok(UpdateResult {
        ok: false,
        to: to.map(str::to_string),
        rolled_back: true,
        message: "没起来,已回滚到上一版".into(),
    })
}

/// 备份移回:当前新文件删掉(本来就是从 zip 拷来的,不亏)。
fn restore(root: &Path, backup: &Path) {
    for part in ["bin", "serve", "tools"] {
        let b = backup.join(part);
        if b.is_dir() {
            let _ = fs::remove_dir_all(root.join(part));
            let _ = fs::rename(&b, root.join(part));
        }
    }
}

/// venv pip 同步:requirements 全对齐时是验证级空转。没 venv/requirements → 跳过。
fn sync_deps(root: &Path) -> bool {
    let venv_py = root.join(".venv").join("Scripts").join("python.exe");
    let req = root.join("requirements.txt");
    if !venv_py.is_file() || !req.is_file() {
        return true;
    }
    match std::process::Command::new(&venv_py)
        .args([
            "-m",
            "pip",
            "install",
            "-r",
            "requirements.txt",
            "--disable-pip-version-check",
            "-q",
        ])
        .current_dir(root)
        .output()
    {
        Ok(o) => o.status.success(),
        Err(_) => false,
    }
}

/// 包根:含 bin/ 的目录——解压根自身或单层子目录。
fn package_root(extracted: &Path) -> Option<PathBuf> {
    if extracted.join("bin").is_dir() {
        return Some(extracted.to_path_buf());
    }
    let it = fs::read_dir(extracted).ok()?;
    for e in it.flatten() {
        if e.path().join("bin").is_dir() {
            return Some(e.path());
        }
    }
    None
}

/// 解压(手工逐项写盘,防路径穿越)。
fn extract_zip(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let raw = entry.name();
        if raw.starts_with('/') || raw.contains("..") || raw.contains(':') {
            continue;
        }
        let out = dest.join(raw);
        if entry.is_dir() {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        } else {
            if let Some(p) = out.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            let mut f = fs::File::create(&out).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut f).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 递归拷贝(覆盖式);src 目录不存在 → 跳过。
fn copy_dir_over(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(dst).map_err(|e| format!("mkdir {}: {e}", dst.display()))?;
    for e in fs::read_dir(src).map_err(|e| e.to_string())? {
        let e = e.map_err(|e| e.to_string())?;
        let from = e.path();
        let to = dst.join(e.file_name());
        if from.is_dir() {
            copy_dir_over(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| format!("拷贝 {}：{e}", to.display()))?;
        }
    }
    Ok(())
}

/// 流式下载,400ms 节流一次进度事件。ev 收 (stage, percent, message)。
async fn download(
    url: &str,
    dest: &Path,
    ev: &(dyn Fn(&str, Option<f64>, String) + Sync),
) -> Result<(), String> {
    let resp = reqwest::Client::new()
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载 HTTP {}", resp.status()));
    }
    let total = resp
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .or(resp.content_length())
        .unwrap_or(0);
    let mut file = fs::File::create(dest).map_err(|e| e.to_string())?;
    let mut stream = resp.bytes_stream();
    let mut done = 0u64;
    let mut last = Instant::now();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("下载失败：{e}"))?;
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        done += chunk.len() as u64;
        if last.elapsed() >= Duration::from_millis(400) {
            let pct = if total > 0 {
                done as f64 / total as f64 * 100.0
            } else {
                0.0
            };
            ev(
                "download",
                Some(pct),
                format!(
                    "下载中… {:.1} / {:.1} MB",
                    done as f64 / 1_048_576.0,
                    total as f64 / 1_048_576.0
                ),
            );
            last = Instant::now();
        }
    }
    Ok(())
}

// ═══════════════════ 首装:机器上没有 basalt ═══════════════════
// release zip 只有 bin/serve/tools/data/requirements——不含 Python 环境(见文件头),
// 所以首装 = 下载 → 解压 → 拷文件 → 建 venv → pip 依赖 → 登记 exePath。
// 进度走 studio://install(独立事件,不和升级卡抢)。

pub const INSTALL_EVENT: &str = "studio://install";

/// 防双击:全 app 一次只跑一个首装。
static INSTALLING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Serialize)]
pub struct InstallOut {
    pub ok: bool,
    pub root: String,
    pub tag: Option<String>,
    pub message: String,
}

/// 机器上有没有 basalt:exePath 有效,或运行中进程/常见根/PATH 探得到。
#[tauri::command]
pub fn basalt_present(state: State<'_, AppState>) -> bool {
    let s = state.settings.read().unwrap().clone();
    crate::settings::path_ok(&s.exe_path) || crate::settings::detect_exe().is_some()
}

#[tauri::command]
pub async fn basalt_install(
    app: AppHandle,
    state: State<'_, AppState>,
    root: Option<String>,
) -> Result<InstallOut, String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("安装已在进行中".into());
    }
    let out = install(&app, &state, root).await;
    INSTALLING.store(false, Ordering::SeqCst);
    out
}

/// 默认安装根:程序目录下的 basalt 文件夹;该目录不可写(装进 Program Files
/// 之类)→ %LOCALAPPDATA%\basalt 兜底。
fn default_root() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir_writable(dir) {
                return dir.join("basalt");
            }
        }
    }
    std::env::var("LOCALAPPDATA")
        .map(|v| PathBuf::from(v).join("basalt"))
        .unwrap_or_else(|_| PathBuf::from("C:\\basalt"))
}

fn dir_writable(dir: &Path) -> bool {
    let probe = dir.join(".basalt-studio-write-probe");
    match fs::write(&probe, b"") {
        Ok(()) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 系统 Python:py 启动器 → PATH 里的 python/python3 → 常见安装目录。
fn find_python() -> Option<PathBuf> {
    use std::os::windows::process::CommandExt;
    for cand in ["py", "python", "python3"] {
        let args: Vec<&str> = if cand == "py" {
            vec!["-3", "--version"]
        } else {
            vec!["--version"]
        };
        if let Ok(o) = std::process::Command::new(cand)
            .args(&args)
            .creation_flags(0x0800_0000)
            .output()
        {
            if o.status.success() {
                return Some(PathBuf::from(cand));
            }
        }
    }
    let mut bases: Vec<PathBuf> = vec![
        PathBuf::from("C:\\"),
        PathBuf::from("D:\\tools"),
        PathBuf::from("D:\\app\\tools"),
    ];
    for env in ["LOCALAPPDATA", "PROGRAMFILES"] {
        if let Ok(v) = std::env::var(env) {
            bases.push(PathBuf::from(&v).join("Programs").join("Python"));
            bases.push(PathBuf::from(v));
        }
    }
    for b in bases {
        let Ok(rd) = fs::read_dir(&b) else {
            continue;
        };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.to_ascii_lowercase().starts_with("python") {
                let p = e.path().join("python.exe");
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// 登记 exePath(写内存 + 落盘 settings.json)。
fn register(app: &AppHandle, state: &AppState, exe: &Path) -> Result<(), String> {
    let exe_s = exe.to_string_lossy().into_owned();
    state.settings.write().unwrap().exe_path = Some(exe_s);
    let snap = state.settings.read().unwrap().clone();
    crate::settings::save(app, &snap).map_err(|e| e.to_string())
}

async fn install(
    app: &AppHandle,
    state: &AppState,
    root: Option<String>,
) -> Result<InstallOut, String> {
    let root: PathBuf = root
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_root);
    let root_s = root.to_string_lossy().into_owned();
    let exe = root.join("bin").join("basalt.exe");

    // 幂等:盘上已有 → 只登记路径。
    if exe.is_file() {
        register(app, state, &exe)?;
        return Ok(InstallOut {
            ok: true,
            root: root_s,
            tag: None,
            message: "basalt 已在盘上,路径已登记".into(),
        });
    }

    let s = state.settings.read().unwrap().clone();
    let mut out = install_into(root.clone(), &|st, p, m| {
        emit_ev(app, INSTALL_EVENT, st, p, m)
    })
    .await?;
    out.root = root_s;

    if out.ok {
        register(app, state, &exe)?;
        // config 已在盘上 → 顺带把服务拉起来;否则留给「加载模型」写 config。
        let cfg = s
            .config_path
            .clone()
            .filter(|_| crate::settings::path_ok(&s.config_path));
        out.message = match cfg {
            Some(cfg) => {
                emit_ev(app, INSTALL_EVENT, "start", None, "启动服务…");
                match service::spawn_serve(&exe.to_string_lossy(), &cfg) {
                    Ok(pid) => {
                        *state.svc.spawned.lock().unwrap() = Some(pid);
                        "装好:服务已拉起,模型加载中——看服务卡进度条".to_string()
                    }
                    Err(_) => "装好:下一步去下面「模型」选文件夹加载模型".to_string(),
                }
            }
            None => "装好:下一步去下面「模型」选文件夹加载模型".to_string(),
        };
    }
    Ok(out)
}

/// 纯流程(不碰 settings/服务):查 release → 下载 → 解压 → 拷文件 → venv → pip。
/// ev 收 (stage, percent, message);测试里换成 println。
async fn install_into(
    root: PathBuf,
    ev: &(dyn Fn(&str, Option<f64>, String) + Sync),
) -> Result<InstallOut, String> {
    let root_s = root.to_string_lossy().into_owned();
    let done = |ok: bool, tag: Option<String>, message: String| InstallOut {
        ok,
        root: root_s.clone(),
        tag,
        message,
    };

    // ① 查 release。
    ev("check", None, "查询 GitHub releases…".to_string());
    let Some(info) = fetch_latest_release().await? else {
        return Ok(done(false, None, "GitHub 上没有 release".into()));
    };
    let tag = info.tag.clone();

    // ② 下载。
    let staging = std::env::temp_dir().join(format!(
        "basalt-install-{}",
        tag.trim_start_matches('v')
    ));
    let zip_path = staging.join(&info.asset_name);
    let size = info.asset_size.unwrap_or(0);
    // 暂存里已有同名同尺寸 zip(手工预置/上次留下的)→ 跳过下载。
    let staged =
        size > 0 && fs::metadata(&zip_path).map(|m| m.len() == size).unwrap_or(false);
    if staged {
        ev(
            "download",
            None,
            format!("暂存里已有同尺寸 {}，跳过下载", info.asset_name),
        );
    } else {
        let _ = fs::remove_dir_all(&staging);
        fs::create_dir_all(&staging).map_err(|e| format!("建暂存目录失败：{e}"))?;
        ev(
            "download",
            Some(0.0),
            format!("下载 {}({:.1} MB)…", info.asset_name, size as f64 / 1_048_576.0),
        );
        download(&info.asset_url, &zip_path, &|s, p, m| ev(s, p, m)).await?;
    }

    // ③ 解压。
    ev("extract", None, "解压…".to_string());
    let extracted = staging.join("extracted");
    fs::create_dir_all(&extracted).map_err(|e| e.to_string())?;
    extract_zip(&zip_path, &extracted)?;
    let Some(src) = package_root(&extracted) else {
        let _ = fs::remove_dir_all(&staging);
        return Ok(done(false, Some(tag), "包里没找到 bin/ 目录".into()));
    };

    // ④ 拷文件。
    ev("copy", None, "写 bin/serve/tools…".to_string());
    fs::create_dir_all(&root).map_err(|e| format!("mkdir {}: {e}", root.display()))?;
    for part in ["bin", "serve", "tools"] {
        copy_dir_over(&src.join(part), &root.join(part))?;
    }
    if src.join("data").is_dir() {
        copy_dir_over(&src.join("data"), &root.join("data"))?;
    }
    if src.join("requirements.txt").is_file() {
        let _ = fs::copy(src.join("requirements.txt"), root.join("requirements.txt"));
    }
    let _ = fs::remove_dir_all(&staging);

    // ⑤ venv:release 包不带 Python 环境 → 建一个(要系统 Python)。
    ev("venv", None, "创建 Python venv…".to_string());
    let Some(py) = find_python() else {
        return Ok(done(
            false,
            Some(tag),
            "机器上没有 Python:先装 Python 3.10+(如 winget install Python.Python.3.12);文件已写盘,点安装继续".into(),
        ));
    };
    let venv = std::process::Command::new(&py)
        .arg("-m")
        .arg("venv")
        .arg(root.join(".venv"))
        .output()
        .map_err(|e| format!("venv 创建启动失败：{e}"))?;
    if !venv.status.success() {
        return Ok(done(
            false,
            Some(tag),
            format!("venv 创建失败:{}", String::from_utf8_lossy(&venv.stderr).trim()),
        ));
    }

    // ⑥ pip 依赖(首装是真装,不是空转)。
    ev(
        "pip",
        None,
        "安装 Python 依赖(首次几分钟)…".to_string(),
    );
    if !sync_deps(&root) {
        return Ok(done(
            false,
            Some(tag),
            "pip 依赖安装失败(网络/requirements);文件已在盘上,点安装继续".into(),
        ));
    }

    Ok(done(true, Some(tag), "文件与依赖就绪".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 诊断探针:API(可能限流)→ atom 兜底,看最终拿到什么。
    #[tokio::test]
    async fn probe_fetch() {
        match fetch_latest_release().await {
            Ok(Some(i)) => println!(
                "OK tag={} size={:?} url={}",
                i.tag, i.asset_size, i.asset_url
            ),
            Ok(None) => println!("NONE"),
            Err(e) => println!("ERR {e}"),
        }
    }

    /// 首装 e2e(手动跑:`cargo test e2e_install -- --ignored --nocapture`):
    /// 真下载真解压真建 venv 真 pip,装进 D:\tmp\basalt-test,不碰活的服务。
    #[tokio::test]
    #[ignore]
    async fn e2e_install() {
        let root = PathBuf::from("D:\\tmp\\basalt-test");
        let _ = fs::remove_dir_all(&root);
        let out = install_into(root.clone(), &|s, p, m| {
            println!("[{s}{:?}] {m}", p.map(|x| x as u32))
        })
        .await
        .unwrap();
        println!("OUT ok={} tag={:?} msg={}", out.ok, out.tag, out.message);
        assert!(out.ok, "install_into failed: {}", out.message);
        assert!(root.join("bin").join("basalt.exe").is_file());
        assert!(root.join(".venv").join("Scripts").join("python.exe").is_file());
        assert!(root.join("requirements.txt").is_file());
    }
}
