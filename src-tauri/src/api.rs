use reqwest::Client;
use std::path::PathBuf;
use std::time::Duration;

/// Basalt serve 层 HTTP 客户端。Rust 核心是唯一 API 消费者
/// （前端经 IPC 事件拿数据，绕开 WebView CORS —— 技术文档 §5.1/§5.3）。
#[derive(Clone)]
pub struct BasaltApi {
    client: Client,
    host: String,
    port: u16,
    api_key: Option<String>,
}

impl BasaltApi {
    pub fn new(s: &crate::settings::Settings) -> Self {
        // 无总超时（SSE 长连接）；单次 JSON 调用在 request 级加 10s。
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .build()
            .expect("reqwest client");
        Self {
            client,
            host: s.host.clone(),
            port: s.port,
            api_key: s.api_key.clone().filter(|k| !k.is_empty()),
        }
    }

    pub fn base(&self) -> String {
        format!("http://{}:{}", self.host, self.port)
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    pub fn prepare(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.api_key {
            Some(key) => builder.bearer_auth(key),
            None => builder,
        }
    }

    /// TCP 探活：端口是否在监听（不关心是不是 basalt，指纹由 /health 判断）。
    pub async fn probe(&self) -> bool {
        let addr = format!("{}:{}", self.host, self.port);
        matches!(
            tokio::time::timeout(
                Duration::from_millis(700),
                tokio::net::TcpStream::connect(&addr)
            )
            .await,
            Ok(Ok(_))
        )
    }

    pub async fn json(&self, path: &str) -> Result<serde_json::Value, String> {
        let resp = self
            .prepare(self.client.get(format!("{}{}", self.base(), path)))
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        let value: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
        if status.is_success() {
            Ok(value)
        } else {
            Err(format!(
                "HTTP {status}: {}",
                serde_json::to_string(&value).unwrap_or_default()
            ))
        }
    }

    /// SSE/流式 GET：调用方自行检查 status 并消费 bytes_stream。
    pub async fn stream(&self, path: &str) -> Result<reqwest::Response, String> {
        Ok(self
            .prepare(self.client.get(format!("{}{}", self.base(), path)))
            .send()
            .await
            .map_err(|e| e.to_string())?)
    }
}

/// `<config>.totals.json`：basalt_config.json → basalt_config.totals.json
/// （去掉 .json 再拼 .totals.json；无 .json 后缀则直接追加）。
/// 引擎更新检查:GitHub `releases/latest`(jesdga95/basalt)→ release JSON。
/// 404(无 release)→ Ok(None);前端拿不到就不显示这一行。总览引擎卡用。
#[tauri::command]
pub async fn engine_update() -> Result<Option<serde_json::Value>, String> {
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
    let v: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(Some(v))
}

pub fn totals_path(config_path: &str) -> PathBuf {
    let p = PathBuf::from(config_path);
    match p.file_name().map(|n| n.to_string_lossy().to_string()) {
        Some(name) if name.ends_with(".json") => {
            let stem = &name[..name.len() - ".json".len()];
            p.with_file_name(format!("{stem}.totals.json"))
        }
        _ => {
            let mut q = p.as_os_str().to_os_string();
            q.push(".totals.json");
            PathBuf::from(q)
        }
    }
}

/// 读跨重启的 token 累计文件（快照里的 `totals` 字段同源，此处作兜底/独立读取）。
pub fn read_totals(config_path: Option<&str>) -> Option<serde_json::Value> {
    let cfg = config_path?;
    let text = std::fs::read_to_string(totals_path(cfg)).ok()?;
    serde_json::from_str(&text).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totals_path_strips_json() {
        assert_eq!(
            totals_path(r"D:\modle\Qwen\basalt_config.json"),
            PathBuf::from(r"D:\modle\Qwen\basalt_config.totals.json")
        );
        assert_eq!(
            totals_path("/x/cfg"),
            PathBuf::from("/x/cfg.totals.json")
        );
    }
}