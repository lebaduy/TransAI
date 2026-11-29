use crate::models::{
    apply_runtime_env_to_cmd, configure_tokio_cmd_no_window, resolve_python_bin, OmniRenderConfig,
    ProgressEvent, RenderLineResult, SrtSegment, TrimRefResponse,
};
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

const SIDECAR_PORT: u16 = 18765;

#[derive(Debug, Clone, Deserialize)]
pub struct SidecarHealth {
    pub ok: bool,
    pub model_loaded: bool,
    pub vram_allocated_gb: f64,
    pub vram_reserved_gb: f64,
}

#[derive(Debug, Serialize)]
struct BatchSegmentPayload<'a> {
    id: usize,
    start: f64,
    end: f64,
    next_start: f64,
    prev_sub_start: f64,
    prev_sub_end: f64,
    prev_voice_end: f64,
    text: &'a str,
}

#[derive(Debug, Clone, Copy)]
pub struct NeighborWindow {
    pub prev_voice_end: f64,
    pub prev_sub_start: f64,
    pub prev_sub_end: f64,
    pub next_start: f64,
}

pub fn compute_neighbor_window_map(
    all_segments: &[SrtSegment],
) -> std::collections::HashMap<usize, NeighborWindow> {
    let mut active: Vec<&SrtSegment> = all_segments
        .iter()
        .filter(|s| {
            !s.hide_voice
                && (!s.translated_text.trim().is_empty() || !s.original_text.trim().is_empty())
        })
        .collect();
    active.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    let mut map = std::collections::HashMap::with_capacity(active.len());
    let mut running_prev_end = 0.0_f64;

    for (idx, seg) in active.iter().enumerate() {
        let next_start = if idx + 1 < active.len() {
            active[idx + 1].start_sec.max(seg.end_sec + 0.05)
        } else {
            seg.end_sec + 1.5
        };

        let (prev_sub_start, prev_sub_end, prev_voice_end) = if idx > 0 {
            let p = active[idx - 1];
            (p.start_sec.max(0.0), p.end_sec.max(p.start_sec), running_prev_end)
        } else {
            (0.0, 0.0, 0.0)
        };

        map.insert(
            seg.id,
            NeighborWindow {
                prev_voice_end,
                prev_sub_start,
                prev_sub_end,
                next_start,
            },
        );

        let cur_start = seg.voice_start_sec.unwrap_or(seg.start_sec).max(0.0);
        let cur_dur = seg
            .final_dur
            .unwrap_or_else(|| (seg.end_sec - seg.start_sec).max(0.15));
        running_prev_end = (cur_start + cur_dur).max(running_prev_end);
    }
    map
}

pub fn compute_next_start_map(all_segments: &[SrtSegment]) -> std::collections::HashMap<usize, f64> {
    compute_neighbor_window_map(all_segments)
        .into_iter()
        .map(|(id, w)| (id, w.next_start))
        .collect()
}

pub struct OmniVoiceBridge {
    child: Option<Child>,
    client: reqwest::Client,
    base_url: String,
}

impl Default for OmniVoiceBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl OmniVoiceBridge {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3600))
            .build()
            .expect("Failed to create HTTP client for OmniVoice sidecar");
        Self {
            child: None,
            client,
            base_url: format!("http://127.0.0.1:{SIDECAR_PORT}"),
        }
    }

    fn resolve_sidecar_script(app: &AppHandle) -> Result<PathBuf> {
        let mut candidates = Vec::new();
        if let Ok(res_dir) = app.path().resource_dir() {
            candidates.push(res_dir.join("sidecar").join("omnivoice_server.py"));
            candidates.push(res_dir.join("_up_").join("sidecar").join("omnivoice_server.py"));
            candidates.push(res_dir.join("omnivoice_server.py"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("sidecar").join("omnivoice_server.py"));
                candidates.push(dir.join("_up_").join("sidecar").join("omnivoice_server.py"));
                candidates.push(dir.join("resources").join("sidecar").join("omnivoice_server.py"));
                candidates.push(dir.join("omnivoice_server.py"));
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("sidecar").join("omnivoice_server.py"));
            candidates.push(cwd.join("..").join("sidecar").join("omnivoice_server.py"));
        }
        candidates.push(PathBuf::from(r"d:\ai-dubbing-studio\sidecar\omnivoice_server.py"));

        for path in candidates {
            if path.is_file() {
                return Ok(path);
            }
        }
        Err(anyhow!(
            "Không tìm thấy script sidecar/omnivoice_server.py trong thư mục cài đặt hoặc workspace."
        ))
    }

    pub async fn health(&self) -> Option<SidecarHealth> {
        let url = format!("{}/health", self.base_url);
        let resp = self
            .client
            .get(url)
            .timeout(Duration::from_secs(2))
            .send()
            .await
            .ok()?;
        resp.json::<SidecarHealth>().await.ok()
    }

    pub async fn ensure_running(&mut self, app: &AppHandle) -> Result<()> {
        if self.health().await.is_some() {
            return Ok(());
        }

        if let Some(mut old) = self.child.take() {
            let _ = old.kill().await;
            let _ = old.wait().await;
        }

        let script = Self::resolve_sidecar_script(app)?;
        let python_bin = resolve_python_bin();

        let mut cmd = Command::new(&python_bin);
        configure_tokio_cmd_no_window(&mut cmd);
        apply_runtime_env_to_cmd(&mut cmd);
        cmd.env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .arg("-u")
            .arg(&script)
            .arg("--port")
            .arg(SIDECAR_PORT.to_string())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .with_context(|| format!("Failed to launch OmniVoice sidecar: {}", script.display()))?;

        if let Some(stdout) = child.stdout.take() {
            let app_clone = app.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(json_str) = line.strip_prefix("[PROGRESS] ") {
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(json_str) {
                            let evt = ProgressEvent {
                                stage: "omnivoice".to_string(),
                                done: v.get("done").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
                                total: v.get("total").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
                                message: v
                                    .get("message")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            };
                            let _ = app_clone.emit("dub://progress", evt);
                        }
                    } else {
                        let _ = app_clone.emit("dub://log", line);
                    }
                }
            });
        }

        if let Some(stderr) = child.stderr.take() {
            let app_clone = app.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if !line.trim().is_empty() {
                        let _ = app_clone.emit("dub://log", format!("[Sidecar] {line}"));
                    }
                }
            });
        }

        self.child = Some(child);

        for _ in 0..80 {
            if self.health().await.is_some() {
                return Ok(());
            }
            if let Some(ref mut c) = self.child {
                if let Ok(Some(status)) = c.try_wait() {
                    return Err(anyhow!(
                        "OmniVoice sidecar exited prematurely with status: {status}"
                    ));
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        Err(anyhow!("Timed out waiting for OmniVoice sidecar /health"))
    }

    pub async fn trim_ref_audio(
        &mut self,
        app: &AppHandle,
        audio_path: &str,
        out_dir: &Path,
        auto_trim: bool,
        start_sec: f64,
        end_sec: f64,
    ) -> Result<TrimRefResponse> {
        self.ensure_running(app).await?;
        let url = format!("{}/trim_ref", self.base_url);
        let body = serde_json::json!({
            "audio_path": audio_path,
            "out_dir": out_dir.to_string_lossy(),
            "auto_trim": auto_trim,
            "start_sec": start_sec,
            "end_sec": end_sec,
        });
        let resp = self.client.post(url).json(&body).send().await?;
        let status = resp.status();
        if !status.is_success() {
            let err_txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("trim_ref failed ({status}): {err_txt}"));
        }
        Ok(resp.json::<TrimRefResponse>().await?)
    }

    pub async fn render_batch(
        &mut self,
        app: &AppHandle,
        segments: &[SrtSegment],
        all_segments: &[SrtSegment],
        cfg: &OmniRenderConfig,
        out_dir: &Path,
    ) -> Result<(Vec<RenderLineResult>, f64)> {
        self.ensure_running(app).await?;
        let url = format!("{}/render_batch", self.base_url);
        let neighbor_map = compute_neighbor_window_map(if all_segments.is_empty() {
            segments
        } else {
            all_segments
        });
        let payload_segs: Vec<BatchSegmentPayload<'_>> = segments
            .iter()
            .filter_map(|s| {
                let txt = if s.translated_text.trim().is_empty() {
                    s.original_text.trim()
                } else {
                    s.translated_text.trim()
                };
                if txt.is_empty() {
                    None
                } else {
                    let nw = neighbor_map.get(&s.id).copied().unwrap_or(NeighborWindow {
                        prev_voice_end: 0.0,
                        prev_sub_start: 0.0,
                        prev_sub_end: 0.0,
                        next_start: s.end_sec + 1.5,
                    });
                    Some(BatchSegmentPayload {
                        id: s.id,
                        start: s.start_sec,
                        end: s.end_sec,
                        next_start: nw.next_start,
                        prev_sub_start: nw.prev_sub_start,
                        prev_sub_end: nw.prev_sub_end,
                        prev_voice_end: nw.prev_voice_end,
                        text: txt,
                    })
                }
            })
            .collect();

        let body = serde_json::json!({
            "ref_audio_path": cfg.ref_audio_path,
            "ref_text": cfg.ref_text,
            "language": cfg.language,
            "out_dir": out_dir.to_string_lossy(),
            "base_speed": cfg.base_speed,
            "max_speedup": cfg.max_speedup,
            "num_step": cfg.num_step,
            "batch_size": cfg.batch_size,
            "segments": payload_segs,
        });

        let resp = self.client.post(url).json(&body).send().await?;
        let status = resp.status();
        let val: serde_json::Value = resp.json().await?;
        if !status.is_success() {
            return Err(anyhow!("render_batch failed ({status}): {val}"));
        }
        let results: Vec<RenderLineResult> = serde_json::from_value(val["results"].clone())?;
        let elapsed = val["elapsed_sec"].as_f64().unwrap_or(0.0);
        Ok((results, elapsed))
    }

    pub async fn render_single(
        &mut self,
        app: &AppHandle,
        seg: &SrtSegment,
        neighbor: NeighborWindow,
        cfg: &OmniRenderConfig,
        out_dir: &Path,
    ) -> Result<(RenderLineResult, f64)> {
        self.ensure_running(app).await?;
        let url = format!("{}/render_single", self.base_url);
        let txt = if seg.translated_text.trim().is_empty() {
            seg.original_text.trim()
        } else {
            seg.translated_text.trim()
        };

        let body = serde_json::json!({
            "ref_audio_path": cfg.ref_audio_path,
            "ref_text": cfg.ref_text,
            "language": cfg.language,
            "out_dir": out_dir.to_string_lossy(),
            "base_speed": cfg.base_speed,
            "max_speedup": cfg.max_speedup,
            "num_step": cfg.num_step,
            "segment": {
                "id": seg.id,
                "start": seg.start_sec,
                "end": seg.end_sec,
                "next_start": neighbor.next_start.max(seg.end_sec + 0.05),
                "prev_sub_start": neighbor.prev_sub_start,
                "prev_sub_end": neighbor.prev_sub_end,
                "prev_voice_end": neighbor.prev_voice_end,
                "text": txt,
            }
        });

        let resp = self.client.post(url).json(&body).send().await?;
        let status = resp.status();
        let val: serde_json::Value = resp.json().await?;
        if !status.is_success() {
            return Err(anyhow!("render_single failed ({status}): {val}"));
        }
        let result: RenderLineResult = serde_json::from_value(val["result"].clone())?;
        let elapsed = val["elapsed_sec"].as_f64().unwrap_or(0.0);
        Ok((result, elapsed))
    }

    pub async fn unload_and_stop(&mut self) -> Result<()> {
        if self.health().await.is_some() {
            let _ = self
                .client
                .post(format!("{}/unload", self.base_url))
                .timeout(Duration::from_secs(5))
                .send()
                .await;
            let _ = self
                .client
                .post(format!("{}/shutdown", self.base_url))
                .timeout(Duration::from_secs(5))
                .send()
                .await;
        }
        if let Some(mut child) = self.child.take() {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        Ok(())
    }
}
