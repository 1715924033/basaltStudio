//! 服务启停（M1 ①）：`basalt.exe serve --config` 拉起引擎链
//! （basalt.exe serve → venv python → serve.server → C++ engine），
//! 停止用 taskkill /T /F 收整棵树。根进程 = `basalt.exe serve --config`（C++ 引擎
//! 子进程是 `basalt.exe --serve`，用带空格的 " serve " 区分）：app 拉起时记它的
//! pid；手动启动的用 sysinfo 找（cmdline 或端口监听者上走父链）。

use std::path::Path;
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use sysinfo::System;
use tauri::State;

use crate::AppState;

/// 本次 app 实例拉起的根进程 pid（停止时用；None = 手动启动的或已停）。
#[derive(Default)]
pub struct ServiceCtl {
    pub spawned: Mutex<Option<u32>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStartOut {
    /// 本次是否真的拉起了进程。
    pub started: bool,
    /// 启动前就已在跑（/health 有应答，含加载中）。
    pub already: bool,
    pub pid: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStopOut {
    pub stopped: bool,
    pub pid: Option<u32>,
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 无控制台窗口 + 独立进程组（以后 CTRL_BREAK 优雅停用得上）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// 端口上的监听进程（netstat -ano 解析；sysinfo 不查网络表）。
fn listener_pid(port: u16) -> Option<u32> {
    let out = Command::new("netstat").args(["-ano", "-p", "TCP"]).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 5
            && cols[0].eq_ignore_ascii_case("TCP")
            && cols[1].ends_with(&format!(":{port}"))
            && cols[3].eq_ignore_ascii_case("LISTENING")
        {
            return cols[4].parse().ok();
        }
    }
    None
}

/// 找根进程（链根：basalt.exe serve → serve.server → C++ engine），两条路：
/// ① cmdline 可得：找含 " serve " 的 basalt.exe——注意 C++ 引擎进程是
///   `basalt.exe --serve --model …`，裸 contains("serve") 会误中它，taskkill
///   只收掉引擎、serve 层还活着端口不落；用带空格的 " serve " 排除 "--serve"。
/// ② Windows 上 cmd() 可能为空：端口监听者 → 沿父进程链上走，最顶的 basalt.exe = 根。
pub(crate) fn find_root(port: u16) -> Option<u32> {
    let mut sys = System::new();
    sys.refresh_processes();
    for (pid, proc) in sys.processes() {
        let name = proc.name();
        if !name.eq_ignore_ascii_case("basalt.exe") && !name.eq_ignore_ascii_case("basalt") {
            continue;
        }
        if proc.cmd().join(" ").contains(" serve ") {
            return Some(pid.as_u32());
        }
    }
    let mut cur = listener_pid(port)?;
    let mut root: Option<u32> = None;
    for _ in 0..10 {
        let Some(proc) = sys.process(sysinfo::Pid::from_u32(cur)) else { break };
        let name = proc.name();
        if name.eq_ignore_ascii_case("basalt.exe") || name.eq_ignore_ascii_case("basalt") {
            root = Some(cur);
        }
        let Some(parent) = proc.parent() else { break };
        let ppid = parent.as_u32();
        if ppid == 0 || ppid == cur {
            break;
        }
        cur = ppid;
    }
    root
}

fn pid_alive(pid: u32) -> bool {
    let mut sys = System::new();
    sys.refresh_processes();
    sys.process(sysinfo::Pid::from_u32(pid)).is_some()
}

/// taskkill 整棵树 + 等端口落。Err = taskkill 没跑起来;Ok(false) = 树收了但
/// 端口还应答(收的不是真根)。service_stop 与升级流程共用。
pub(crate) async fn kill_tree(base: &str, root: u32) -> Result<bool, String> {
    Command::new("taskkill")
        .args(["/PID", &root.to_string(), "/T", "/F"])
        .output()
        .map_err(|e| format!("taskkill 失败：{e}"))?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build()
        .map_err(|e| e.to_string())?;
    for _ in 0..16 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if client.get(format!("{base}/health")).send().await.is_err() {
            break;
        }
    }
    // 真落了吗？最后探一次：还有应答 = 收的不是真根。
    let stopped = match client.get(format!("{base}/health")).send().await {
        Ok(resp) => !resp.status().is_success(),
        Err(_) => true,
    };
    Ok(stopped)
}

/// 拉起 basalt.exe serve --config(无窗口),返回根 pid。启动与升级流程共用。
pub(crate) fn spawn_serve(exe: &str, config: &str) -> Result<u32, String> {
    let mut cmd = Command::new(exe);
    cmd.args(["serve", "--config", config]);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
    let child = cmd.spawn().map_err(|e| format!("拉起失败：{e}"))?;
    Ok(child.id())
}

#[tauri::command]
pub async fn service_start(state: State<'_, AppState>) -> Result<ServiceStartOut, String> {
    let s = state.settings.read().unwrap().clone();
    let base = format!("http://{}:{}", s.host, s.port);

    // 判活：/health 有应答 = 已在跑（serve 层先起监听，模型在后台加载）。
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    if let Ok(resp) = client.get(format!("{base}/health")).send().await {
        if resp.status().is_success() {
            return Ok(ServiceStartOut {
                started: false,
                already: true,
                pid: find_root(s.port),
            });
        }
    }

    let exe = s
        .exe_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or("basalt.exe 路径未设置（设置页）")?;
    if !Path::new(exe).exists() {
        return Err(format!("basalt.exe 不存在：{exe}"));
    }
    let config = s
        .config_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or("basalt_config.json 路径未设置（设置页）")?;

    let pid = spawn_serve(exe, config)?;
    *state.svc.spawned.lock().unwrap() = Some(pid);
    Ok(ServiceStartOut {
        started: true,
        already: false,
        pid: Some(pid),
    })
}

#[tauri::command]
pub async fn service_stop(state: State<'_, AppState>) -> Result<ServiceStopOut, String> {
    let s = state.settings.read().unwrap().clone();
    // 根进程：优先 app 拉起时记的 pid（还活着的话）；否则 find_root（cmdline / 监听者上走）。
    let root = {
        let recorded = *state.svc.spawned.lock().unwrap();
        recorded.filter(|p| pid_alive(*p)).or_else(|| find_root(s.port))
    };
    let Some(root) = root else {
        return Ok(ServiceStopOut {
            stopped: false,
            pid: None,
        });
    };

    // 收整棵树：taskkill /T /F（serve.server + C++ engine，显存由系统回收），等端口落。
    let base = format!("http://{}:{}", s.host, s.port);
    let stopped = kill_tree(&base, root).await?;
    *state.svc.spawned.lock().unwrap() = None;
    Ok(ServiceStopOut {
        stopped,
        pid: Some(root),
    })
}