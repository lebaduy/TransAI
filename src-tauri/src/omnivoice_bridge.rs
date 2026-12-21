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
    speaker: &'a str,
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
        if self.child.is_some() && self.health().await.is_some() {
            return Ok(());
        }
        if self.child.is_none() && self.health().await.is_some() {
            // An orphaned sidecar from a previous app session is still holding the port
            // (with dead stdout/stderr pipes or an older script). Shut it down cleanly first.
            let url = format!("{}/shutdown", self.base_url);
            let _ = self.client.post(url).timeout(Duration::from_secs(2)).send().await;
            for _ in 0..20 {
                if self.health().await.is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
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
                        speaker: s.speaker.as_deref().unwrap_or(""),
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
            "sync_mode": cfg.sync_mode,
            "tts_engine": cfg.tts_engine,
            "voice_presets": cfg.voice_presets,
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
            "sync_mode": cfg.sync_mode,
            "tts_engine": cfg.tts_engine,
            "voice_presets": cfg.voice_presets,
            "segment": {
                "id": seg.id,
                "start": seg.start_sec,
                "end": seg.end_sec,
                "next_start": neighbor.next_start.max(seg.end_sec + 0.05),
                "prev_sub_start": neighbor.prev_sub_start,
                "prev_sub_end": neighbor.prev_sub_end,
                "prev_voice_end": neighbor.prev_voice_end,
                "text": txt,
                "speaker": seg.speaker.as_deref().unwrap_or(""),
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

fn has_separating_punct_end(text: &str) -> bool {
    let t = text.trim_end_matches(|c: char| {
        c.is_whitespace() || c == '"' || c == '\'' || c == ')' || c == ']' || c == '”'
    });
    t.ends_with('.')
        || t.ends_with(',')
        || t.ends_with('!')
        || t.ends_with('?')
        || t.ends_with(';')
        || t.ends_with(':')
        || t.ends_with('…')
        || t.ends_with('。')
        || t.ends_with('，')
        || t.ends_with('！')
        || t.ends_with('？')
        || t.ends_with('；')
        || t.ends_with('：')
}

fn starts_with_uppercase(text: &str) -> bool {
    let trimmed = text.trim_start_matches(|c: char| {
        c.is_whitespace() || c == '"' || c == '\'' || c == '(' || c == '[' || c == '“'
    });
    trimmed
        .chars()
        .next()
        .map(|c| c.is_uppercase())
        .unwrap_or(false)
}

/// Group consecutive subtitle segments belonging to the same spoken sentence into a single
/// continuous OmniVoice segment so TTS stays synced to video speech.
/// Only merges when `prev` has NO trailing separating punctuation, `cur` starts with lowercase,
/// and the gap is tight (`<= 0.35s`); otherwise splits into separate audio clips.
/// Returns `(grouped_segments, follower_to_lead_id_map)`.
pub fn build_sentence_voice_segments(
    all_segments: &[SrtSegment],
) -> (Vec<SrtSegment>, std::collections::HashMap<usize, usize>) {
    let mut active: Vec<SrtSegment> = all_segments
        .iter()
        .filter(|s| {
            !s.hide_voice
                && (!s.translated_text.trim().is_empty() || !s.original_text.trim().is_empty())
        })
        .cloned()
        .collect();
    active.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    let mut grouped: Vec<SrtSegment> = Vec::new();
    let mut follower_to_lead = std::collections::HashMap::new();
    let mut last_end_in_group = 0.0_f64;
    let mut last_text_in_group = String::new();

    for seg in active {
        let cur_txt = if seg.translated_text.trim().is_empty() {
            seg.original_text.trim()
        } else {
            seg.translated_text.trim()
        }
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

        if cur_txt.is_empty() {
            continue;
        }

        let can_merge = if let Some(prev_group) = grouped.last() {
            let same_spk = prev_group
                .speaker
                .as_deref()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case(seg.speaker.as_deref().unwrap_or("").trim());
            let gap = seg.start_sec - last_end_in_group;
            let new_span = seg.end_sec - prev_group.start_sec;
            let combined_chars = prev_group.translated_text.chars().count() + 2 + cur_txt.chars().count();
            same_spk
                && gap <= 0.25
                && !has_separating_punct_end(&last_text_in_group)
                && !starts_with_uppercase(&cur_txt)
                && combined_chars <= 115
                && new_span <= 6.5
        } else {
            false
        };

        if can_merge {
            if let Some(prev_group) = grouped.last_mut() {
                let gap = seg.start_sec - last_end_in_group;
                if gap >= 0.08 && !has_separating_punct_end(&last_text_in_group) {
                    prev_group.translated_text.push_str(", ");
                } else {
                    prev_group.translated_text.push(' ');
                }
                prev_group.translated_text.push_str(&cur_txt);
                prev_group.end_sec = prev_group.end_sec.max(seg.end_sec);
                follower_to_lead.insert(seg.id, prev_group.id);
                last_end_in_group = seg.end_sec;
                last_text_in_group = cur_txt;
            }
        } else {
            let mut lead = seg.clone();
            lead.translated_text = cur_txt.clone();
            last_end_in_group = lead.end_sec;
            last_text_in_group = cur_txt;
            grouped.push(lead);
        }
    }

    (grouped, follower_to_lead)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_sentence_voice_groups_merges_same_sentence_and_splits_next() {
        let segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 0.0,
                end_sec: 1.4,
                original_text: "1".into(),
                translated_text: "Những pha xử lý thần sầu".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 1.45,
                end_sec: 2.5,
                original_text: "2".into(),
                translated_text: "của cao thủ".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 3,
                start_sec: 2.55,
                end_sec: 3.9,
                original_text: "3".into(),
                translated_text: "mà Hào Thiên gặp phải".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 4,
                start_sec: 3.95, // starts with uppercase even without period on #3 -> MUST SPLIT
                end_sec: 5.5,
                original_text: "4".into(),
                translated_text: "Cao thủ né đạn súng ngắm,".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 5,
                start_sec: 5.55, // #4 ended with comma -> MUST SPLIT
                end_sec: 6.8,
                original_text: "5".into(),
                translated_text: "rồi bắn trả ngay".into(),
                ..Default::default()
            },
        ];

        let (grouped, followers) = build_sentence_voice_segments(&segs);
        assert_eq!(grouped.len(), 3);
        assert_eq!(grouped[0].id, 1);
        assert_eq!(grouped[0].end_sec, 3.9);
        assert_eq!(
            grouped[0].translated_text,
            "Những pha xử lý thần sầu của cao thủ mà Hào Thiên gặp phải"
        );
        assert_eq!(followers.get(&2), Some(&1));
        assert_eq!(followers.get(&3), Some(&1));
        assert!(!followers.contains_key(&4));
        assert!(!followers.contains_key(&5));
        assert_eq!(grouped[1].id, 4);
        assert_eq!(grouped[2].id, 5);
    }
}
