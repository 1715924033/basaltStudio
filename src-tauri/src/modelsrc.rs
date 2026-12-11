//! 模型来源管理（请求 16）：推荐目录 + 文件夹校验 + basalt 转换 + 写进配置。
//!
//! - `model_catalog`      读 `<basalt 根>\docs\models\models.json`，附本机实测的
//!                        pack 体积表（hf-mirror 2026-12-11 量得）；
//! - `model_check_folder` 校验用户挑的文件夹：现成 `.basalt` / HF checkpoint
//!                        （分片 + tokenizer 逐一对账）/ gguf；
//! - `model_convert`      转换器 staging：当前 `tools\` 或 `.update-backup\prev\tools`
//!                        整树拷到 `<root>\.studio\tools`（convert.py 的 sys.path 依赖
//!                        tools/ 相对布局，且备份树可能被用户删掉，所以先搬出来），
//!                        然后 `venv python convert.py --checkpoint … --out …`，
//!                        输出按行经 `studio://convert` 事件流给前端；
//! - `model_add`          config v2 `models[]` 加一条（首次写 .bak），服务重启后生效。

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, State};

use crate::settings::Settings;
use crate::AppState;

// ---------------------------------------------------------------- 目录

#[derive(Debug, Deserialize)]
struct CatalogFile {
    models: Vec<CatalogModel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "maxContext")]
    pub max_context: u32,
    pub input: Vec<String>,
    #[serde(rename = "maxGpus")]
    pub max_gpus: u32,
    #[serde(rename = "expertsInRam")]
    pub experts_in_ram: bool,
    pub pack: Option<String>,
    pub guide: Option<String>,
    /// HF pack 仓库体积（GiB，2026-12-11 经 hf-mirror 实测）；区间 = 最小~最大量化文件。
    #[serde(default)]
    pub pack_gib_min: Option<f64>,
    #[serde(default)]
    pub pack_gib_max: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogOut {
    pub root: String,
    /// 转换器是否已 staging（`.studio\tools\convert\convert.py` 在位）。
    pub tools_ready: bool,
    pub entries: Vec<CatalogModel>,
}

/// basalt 根目录：exe 在 `<root>\bin\basalt.exe`，上跳两级。
fn basalt_root(s: &Settings) -> Option<PathBuf> {
    let exe = s.exe_path.as_deref()?.trim();
    if exe.is_empty() {
        return None;
    }
    let p = Path::new(exe);
    let root = p.parent().and_then(Path::parent)?;
    Some(root.to_path_buf())
}

/// pack 体积表（GiB）：键 = 目录 id。量不到 pack 的（GLM-5.3 自转）为 None。
fn pack_size(id: &str) -> (Option<f64>, Option<f64>) {
    let t: &[(&str, f64, f64)] = &[
        ("Qwen3.8-Flash-Next", 65.6, 179.0),
        ("DeepSeek-V4.1-Flash", 242.0, 399.0),
        ("Qwen3.8-27B", 19.7, 19.7),
        ("Qwen4-35B-A3B", 32.0, 57.6),
        ("Qwen3.6-35B-A3B", 21.1, 21.1),
        ("Hy4-flash", 147.8, 147.8),
        ("Inkling-2-Mini", 18.3, 18.3),
        ("ERNIE-5.5-Flash", 155.3, 155.3),
        ("Gemma-4-12B", 13.4, 13.4),
        ("Gemma-4-26B-A4B", 17.2, 17.2),
        ("Gemma-4-31B", 24.3, 24.3),
    ];
    t.iter()
        .find(|(k, _, _)| *k == id)
        .map(|(_, lo, hi)| (Some(*lo), Some(*hi)))
        .unwrap_or((None, None))
}

#[tauri::command]
pub fn model_catalog(state: State<'_, AppState>) -> Result<CatalogOut, String> {
    let s = state.settings.read().unwrap().clone();
    let root = basalt_root(&s).ok_or("basalt.exe 路径未设置（设置页）")?;
    let path = root
        .join("docs")
        .join("models")
        .join("models.json");
    let text =
        fs::read_to_string(&path).map_err(|e| format!("读 {}: {e}", path.display()))?;
    let file: CatalogFile =
        serde_json::from_str(&text).map_err(|e| format!("解析 models.json：{e}"))?;
    let tools_ready = root
        .join(".studio")
        .join("tools")
        .join("convert")
        .join("convert.py")
        .exists();
    let entries = file
        .models
        .into_iter()
        .map(|m| {
            let (lo, hi) = pack_size(&m.id);
            CatalogModel {
                pack_gib_min: lo,
                pack_gib_max: hi,
                ..m
            }
        })
        .collect();
    Ok(CatalogOut {
        root: root.display().to_string(),
        tools_ready,
        entries,
    })
}

// ---------------------------------------------------------------- 文件夹校验

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BasaltFile {
    pub name: String,
    pub size_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShardReport {
    pub expected: usize,
    pub present: usize,
    pub missing: Vec<String>,
    pub total_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenizerReport {
    /// tiktoken | tokenizer.json | vocab+merges | none
    pub kind: String,
    pub found: Vec<String>,
    pub missing: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderCheck {
    pub dir: String,
    /// basalt | checkpoint | gguf | unknown
    pub kind: String,
    pub basalt: Vec<BasaltFile>,
    pub arch: Option<String>,
    pub model_name: Option<String>,
    pub quant: Option<String>,
    pub shards: ShardReport,
    pub tokenizer: TokenizerReport,
    pub notes: Vec<String>,
    pub errors: Vec<String>,
}

#[tauri::command]
pub fn model_check_folder(path: String) -> Result<FolderCheck, String> {
    let dir = PathBuf::from(path.trim());
    if !dir.is_dir() {
        return Err(format!("目录不存在：{}", dir.display()));
    }
    let mut files: Vec<(String, u64)> = Vec::new();
    let mut subdirs: Vec<String> = Vec::new();
    for ent in fs::read_dir(&dir).map_err(|e| format!("读目录：{e}"))? {
        let ent = ent.map_err(|e| e.to_string())?;
        let name = ent.file_name().to_string_lossy().into_owned();
        let is_dir = ent.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            subdirs.push(name);
        } else {
            let size = ent.metadata().map(|m| m.len()).unwrap_or(0);
            files.push((name, size));
        }
    }
    let find = |n: &str| files.iter().find(|(f, _)| f.eq_ignore_ascii_case(n));
    let lower = |n: &str| n.to_ascii_lowercase();

    // 现成 .basalt
    let basalt: Vec<BasaltFile> = files
        .iter()
        .filter(|(n, _)| lower(n).ends_with(".basalt"))
        .map(|(n, s)| BasaltFile {
            name: n.clone(),
            size_bytes: *s,
        })
        .collect();

    // config.json → arch / name / 量化
    let mut arch: Option<String> = None;
    let mut model_name: Option<String> = None;
    let mut quant: Option<String> = None;
    let cfg = dir.join("config.json");
    if let Ok(text) = fs::read_to_string(&cfg) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            arch = v
                .get("architectures")
                .and_then(|a| a.get(0))
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            model_name = v
                .get("name")
                .or_else(|| v.get("_name_or_path"))
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            quant = v
                .get("quantization_config")
                .and_then(|q| q.get("quant_method").and_then(|m| m.as_str()).map(str::to_string));
        }
    }
    if quant.is_none() && find("hf_quant_config.json").is_some() {
        if let Ok(text) = fs::read_to_string(dir.join("hf_quant_config.json")) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                quant = v
                    .get("quant_method")
                    .or_else(|| v.get("quantizer"))
                    .or_else(|| v.get("compression"))
                    .and_then(|x| x.as_str())
                    .map(str::to_string);
            }
        }
    }

    // 分片：index → weight_map 去重；或单文件；或 gguf
    let mut shard_names: Vec<String> = Vec::new();
    let index = dir.join("model.safetensors.index.json");
    if let Ok(text) = fs::read_to_string(&index) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(map) = v.get("weight_map").and_then(|m| m.as_object()) {
                let mut seen = BTreeSet::new();
                for f in map.values() {
                    if let Some(s) = f.as_str() {
                        if seen.insert(s.to_string()) {
                            shard_names.push(s.to_string());
                        }
                    }
                }
            }
        }
    }
    let gguf: Vec<(String, u64)> = files
        .iter()
        .filter(|(n, _)| lower(n).ends_with(".gguf"))
        .cloned()
        .collect();
    if shard_names.is_empty() && find("model.safetensors").is_some() {
        shard_names.push("model.safetensors".to_string());
    }

    let mut shards = ShardReport {
        expected: 0,
        present: 0,
        missing: Vec::new(),
        total_bytes: 0,
    };
    if !shard_names.is_empty() {
        shards.expected = shard_names.len();
        for s in &shard_names {
            match find(s) {
                Some((_, size)) => {
                    shards.present += 1;
                    shards.total_bytes += *size;
                }
                None => shards.missing.push(s.clone()),
            }
        }
    } else if !gguf.is_empty() {
        shards.expected = gguf.len();
        shards.present = gguf.len();
        shards.total_bytes = gguf.iter().map(|(_, s)| *s).sum();
    }

    // tokenizer：tiktoken > tokenizer.json > vocab+merges
    let (tkind, tfound, tmissing) = if find("tiktoken.model").is_some() {
        ("tiktoken".to_string(), vec!["tiktoken.model".to_string()], Vec::new())
    } else if find("tokenizer.json").is_some() {
        ("tokenizer.json".to_string(), vec!["tokenizer.json".to_string()], Vec::new())
    } else if find("vocab.json").is_some() && find("merges.txt").is_some() {
        (
            "vocab+merges".to_string(),
            vec!["vocab.json".to_string(), "merges.txt".to_string()],
            Vec::new(),
        )
    } else if find("vocab.json").is_some() || find("merges.txt").is_some() {
        let mut found = Vec::new();
        let mut missing = Vec::new();
        for n in ["vocab.json", "merges.txt"] {
            if find(n).is_some() {
                found.push(n.to_string());
            } else {
                missing.push(n.to_string());
            }
        }
        ("vocab+merges".to_string(), found, missing)
    } else {
        (
            "none".to_string(),
            Vec::new(),
            vec![
                "tokenizer.json".to_string(),
                "tiktoken.model".to_string(),
                "vocab.json + merges.txt".to_string(),
            ],
        )
    };
    let tokenizer = TokenizerReport {
        kind: tkind,
        found: tfound,
        missing: tmissing,
    };

    // 附注
    let mut notes: Vec<String> = Vec::new();
    if find("generation_config.json").is_some() {
        notes.push("generation_config.json 在位".to_string());
    }
    if find("README.md").is_some() {
        notes.push("README.md 在位".to_string());
    }
    if subdirs.iter().any(|d| d.eq_ignore_ascii_case("ngram_embedding")) {
        notes.push("ngram_embedding/ 在位（NVFP4 ngram 表）".to_string());
    }

    // 定性 + 缺什么
    let has_weights = !shard_names.is_empty() || !gguf.is_empty();
    let kind = if has_weights {
        if !gguf.is_empty() && shard_names.is_empty() {
            "gguf"
        } else {
            "checkpoint"
        }
    } else if !basalt.is_empty() {
        "basalt"
    } else {
        "unknown"
    };
    let mut errors: Vec<String> = Vec::new();
    match kind {
        "checkpoint" | "gguf" => {
            if !cfg.exists() {
                errors.push("config.json 缺失".to_string());
            }
            if !shards.missing.is_empty() {
                errors.push(format!("缺 {} 个分片文件", shards.missing.len()));
            }
            if tokenizer.kind == "none" {
                errors.push(
                    "没找到 tokenizer 文件（tokenizer.json / tiktoken.model / vocab.json+merges.txt）"
                        .to_string(),
                );
            }
        }
        "basalt" => {
            if !basalt.is_empty() && basalt.iter().all(|b| b.size_bytes == 0) {
                errors.push(".basalt 文件全是 0 字节".to_string());
            }
        }
        _ => {
            errors.push(
                "不是认识的模型目录：没有 config.json、没有 .safetensors/.gguf、也没有 .basalt"
                    .to_string(),
            )
        }
    }

    Ok(FolderCheck {
        dir: dir.display().to_string(),
        kind: kind.to_string(),
        basalt,
        arch,
        model_name,
        quant,
        shards,
        tokenizer,
        notes,
        errors,
    })
}

// ---------------------------------------------------------------- 转换

/// 转换进程控制（取消用 taskkill 收树；python --workers 会派生子进程）。
#[derive(Default)]
pub struct ConvertCtl {
    pub pid: Mutex<Option<u32>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertStarted {
    pub pid: u32,
    pub out_path: String,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConvertEvent {
    /// out | err | done
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub out_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secs: Option<f64>,
    pub ts: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 整树拷贝（staging 用；跳过符号链接之外的怪东西即可）。
fn copy_tree(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("mkdir {}：{e}", dst.display()))?;
    for ent in fs::read_dir(src).map_err(|e| format!("读 {}：{e}", src.display()))? {
        let ent = ent.map_err(|e| e.to_string())?;
        let target = dst.join(ent.file_name());
        let ft = ent.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() {
            copy_tree(&ent.path(), &target)?;
        } else if ft.is_file() {
            fs::copy(ent.path(), &target)
                .map_err(|e| format!("copy {}：{e}", ent.path().display()))?;
        }
    }
    Ok(())
}

/// 转换器 staging：`<root>\.studio\tools`。当前 tools/ 没有 convert.py 时（0.7.3
/// release 只带瘦身 tools/），从 `.update-backup\prev\tools` 搬——备份树可能被
/// 用户清掉，所以第一次转换前就整树拷出来，之后升级也不丢。
pub fn ensure_convert_tools(root: &Path) -> Result<PathBuf, String> {
    let dest = root.join(".studio").join("tools");
    if dest.join("convert").join("convert.py").exists() {
        return Ok(dest);
    }
    let mut src: Option<PathBuf> = None;
    for cand in [
        root.join("tools"),
        root.join(".update-backup").join("prev").join("tools"),
    ] {
        if cand.join("convert").join("convert.py").exists() {
            src = Some(cand);
            break;
        }
    }
    let Some(src) = src else {
        return Err(format!(
            "找不到 convert.py（查过 {} 和 {}）",
            root.join("tools").join("convert").display(),
            root.join(".update-backup")
                .join("prev")
                .join("tools")
                .join("convert")
                .display()
        ));
    };
    copy_tree(&src, &dest)?;
    Ok(dest)
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn sanitize_name(raw: &str) -> String {
    let s = raw.trim();
    let s = if s.len() > 7 && s.to_ascii_lowercase().ends_with(".basalt") {
        &s[..s.len() - 7]
    } else {
        s
    };
    let mut out: String = s
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if out.is_empty() {
        out = "model".to_string();
    }
    out
}

#[tauri::command]
pub async fn model_convert(
    state: State<'_, AppState>,
    conv: State<'_, ConvertCtl>,
    dir: String,
    out_name: Option<String>,
    alias: Option<String>,
) -> Result<ConvertStarted, String> {
    let s = state.settings.read().unwrap().clone();
    let root = basalt_root(&s).ok_or("basalt.exe 路径未设置（设置页）")?;
    let dir = PathBuf::from(dir.trim());
    if !dir.is_dir() {
        return Err(format!("checkpoint 目录不存在：{}", dir.display()));
    }
    let tools = ensure_convert_tools(&root)?;
    let python = root.join(".venv").join("Scripts").join("python.exe");
    if !python.exists() {
        return Err(format!("venv python 不存在：{}", python.display()));
    }
    let script = tools.join("convert").join("convert.py");

    // 输出：<配置文件目录>\models\<名字>.basalt
    let config_dir = s
        .config_path
        .as_deref()
        .and_then(|c| Path::new(c).parent())
        .map(Path::to_path_buf)
        .ok_or("配置文件路径未设置（设置页）")?;
    let folder_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "model".to_string());
    let name = sanitize_name(out_name.as_deref().unwrap_or(&folder_name));
    let out_dir = config_dir.join("models");
    fs::create_dir_all(&out_dir).map_err(|e| format!("mkdir {}：{e}", out_dir.display()))?;
    let out_path = out_dir.join(format!("{name}.basalt"));

    let mut cmd = Command::new(&python);
    cmd.arg(&script)
        .arg("--checkpoint")
        .arg(&dir)
        .arg("--out")
        .arg(&out_path);
    if let Some(a) = alias
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
    {
        cmd.arg("--name");
        cmd.arg(a);
    }
    cmd.arg("--force");
    cmd.current_dir(tools.join("convert"));
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("拉起 convert.py：{e}"))?;
    let pid = child.id();
    *conv.pid.lock().unwrap() = Some(pid);

    let app = state.app.clone();
    let out_path_str = out_path.display().to_string();
    let out_path_thread = out_path_str.clone();
    let started = Instant::now();
    std::thread::spawn(move || {
        let so = child.stdout.take();
        let se = child.stderr.take();
        let app_out = app.clone();
        let app_err = app.clone();
        let h_out = std::thread::spawn(move || {
            use std::io::BufRead;
            if let Some(so) = so {
                for line in std::io::BufReader::new(so).lines() {
                    let Ok(line) = line else { break };
                    let _ = app_out.emit(
                        "studio://convert",
                        ConvertEvent {
                            kind: "out",
                            line: Some(line),
                            ts: now_ms(),
                            ..Default::default()
                        },
                    );
                }
            }
        });
        let h_err = std::thread::spawn(move || {
            use std::io::BufRead;
            if let Some(se) = se {
                for line in std::io::BufReader::new(se).lines() {
                    let Ok(line) = line else { break };
                    let _ = app_err.emit(
                        "studio://convert",
                        ConvertEvent {
                            kind: "err",
                            line: Some(line),
                            ts: now_ms(),
                            ..Default::default()
                        },
                    );
                }
            }
        });
        let status = child.wait();
        let _ = h_out.join();
        let _ = h_err.join();
        let ok = status.as_ref().map(|s| s.success()).unwrap_or(false);
        let exit_code = status.ok().and_then(|s| s.code());
        let size = fs::metadata(&out_path_thread).map(|m| m.len()).ok();
        let secs = started.elapsed().as_secs_f64();
        let _ = app.emit(
            "studio://convert",
            ConvertEvent {
                kind: "done",
                ok: Some(ok),
                exit_code,
                out_path: Some(out_path_thread),
                size_bytes: size,
                secs: Some(secs),
                ts: now_ms(),
                ..Default::default()
            },
        );
    });
    Ok(ConvertStarted {
        pid,
        out_path: out_path_str,
    })
}

#[tauri::command]
pub fn model_convert_cancel(conv: State<'_, ConvertCtl>) -> Result<bool, String> {
    let pid = *conv.pid.lock().unwrap();
    let Some(pid) = pid else {
        return Ok(false);
    };
    let out = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .output();
    match out {
        Ok(o) if o.status.success() => Ok(true),
        _ => Ok(false),
    }
}

// ---------------------------------------------------------------- 写进配置

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelAddOut {
    pub config_path: String,
    pub models: usize,
    /// 同路径条目已存在 = 就地更新（alias/vision），不是新增。
    pub replaced: bool,
}

#[tauri::command]
pub fn model_add(
    state: State<'_, AppState>,
    path: String,
    alias: Option<String>,
    vision: Option<String>,
    max_context: Option<u32>,
) -> Result<ModelAddOut, String> {
    let s = state.settings.read().unwrap().clone();
    let cfg_path = PathBuf::from(
        s.config_path
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .ok_or("配置文件路径未设置（设置页）")?,
    );
    if !cfg_path.exists() {
        return Err(format!("配置文件不存在：{}", cfg_path.display()));
    }
    let text =
        fs::read_to_string(&cfg_path).map_err(|e| format!("读配置：{e}"))?;
    let mut v: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析配置：{e}"))?;
    let models = v
        .get_mut("models")
        .and_then(|m| m.as_array_mut())
        .ok_or("配置里没有 models[]（需要 v2 格式）")?;

    let p = Path::new(path.trim());
    if !p.is_file() {
        return Err(format!("文件不存在：{}", p.display()));
    }
    // 相对配置文件目录（引擎按配置文件目录 join）；不在目录下就写绝对路径。
    let rel = cfg_path
        .parent()
        .and_then(|cd| p.strip_prefix(cd).ok())
        .map(|r| r.display().to_string().replace('/', "\\"))
        .unwrap_or_else(|| p.display().to_string().replace('/', "\\"));
    let alias = alias
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            p.file_stem()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "model".to_string())
        });

    // alias 撞车检查（同路径条目不算）
    let alias_taken = models.iter().any(|m| {
        m.get("alias").and_then(|a| a.as_str()) == Some(alias.as_str())
            && m.get("model").and_then(|a| a.as_str()) != Some(rel.as_str())
    });
    if alias_taken {
        return Err(format!("alias 已被占用：{alias}"));
    }

    // 同路径 → 就地更新；否则追加
    let cfg_dir = cfg_path.parent().map(Path::to_path_buf);
    let pos = models.iter().position(|m| {
        m.get("model")
            .and_then(|a| a.as_str())
            .is_some_and(|s| {
                let joined = cfg_dir
                    .as_ref()
                    .map(|d| d.join(s))
                    .unwrap_or_else(|| PathBuf::from(s));
                joined == p
            })
    });
    let mut replaced = false;
    if let Some(pos) = pos {
        let entry = models[pos].as_object_mut().ok_or("models[] 条目不是对象")?;
        entry.insert("alias".into(), alias.clone().into());
        entry.insert("model".into(), rel.clone().into());
        if let Some(vv) = vision.filter(|v| !v.is_empty()) {
            entry.insert("vision".into(), vv.into());
        }
        if let Some(mc) = max_context {
            entry.insert("max-context".into(), (mc as i64).into());
        }
        replaced = true;
    } else {
        let mut entry = serde_json::Map::new();
        entry.insert("alias".into(), alias.clone().into());
        entry.insert("model".into(), rel.clone().into());
        if let Some(vv) = vision.filter(|v| !v.is_empty()) {
            entry.insert("vision".into(), vv.into());
        }
        if let Some(mc) = max_context {
            entry.insert("max-context".into(), (mc as i64).into());
        }
        models.push(serde_json::Value::Object(entry));
    }

    // 首次写前备份
    let bak = {
        let mut p = cfg_path.clone();
        p.set_extension("json.bak");
        p
    };
    if !bak.exists() {
        fs::copy(&cfg_path, &bak).map_err(|e| format!("备份配置：{e}"))?;
    }
    let count = models.len();
    let text_out =
        serde_json::to_string_pretty(&v).map_err(|e| e.to_string())? + "\n";
    fs::write(&cfg_path, text_out).map_err(|e| format!("写配置：{e}"))?;

    Ok(ModelAddOut {
        config_path: cfg_path.display().to_string(),
        models: count,
        replaced,
    })
}