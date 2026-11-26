use crate::models::{configure_tokio_cmd_no_window, ProgressEvent, SeparateVocalsResponse};
use anyhow::{anyhow, Context, Result};
use std::path::Path;
use std::process::Stdio;
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

const HDEMUCS_SEPARATE_SCRIPT: &str = r#"
import gc, json, os, sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

if "TORCH_HOME" not in os.environ and os.path.isdir(r"D:\huggingface_cache"):
    torch_cache = os.path.join(r"D:\huggingface_cache", "torch")
    os.makedirs(torch_cache, exist_ok=True)
    os.environ["TORCH_HOME"] = torch_cache

import numpy as np
import soundfile as sf
import torch
from torchaudio.pipelines import HDEMUCS_HIGH_MUSDB_PLUS

in_wav, out_no_vocals, out_vocals = sys.argv[1], sys.argv[2], sys.argv[3]
sr = HDEMUCS_HIGH_MUSDB_PLUS.sample_rate

wav_np, file_sr = sf.read(in_wav, dtype="float32", always_2d=True)
if wav_np.shape[1] == 1:
    wav_np = np.repeat(wav_np, 2, axis=1)
elif wav_np.shape[1] > 2:
    wav_np = wav_np[:, :2]

mix_t = torch.from_numpy(wav_np.T.copy()).float()  # (2, T)
total_len = mix_t.shape[1]
if total_len == 0:
    raise RuntimeError("Input audio is empty.")

device = "cuda" if torch.cuda.is_available() else "cpu"
print(json.dumps({"type": "prog", "done": 0, "total": 100, "msg": f"Đang nạp model tách giọng HDemucs lên {device.upper()}..."}), flush=True)
model = HDEMUCS_HIGH_MUSDB_PLUS.get_model().to(device)
model.eval()

chunk_len = sr * 10  # 10s chunks (~650MB VRAM max on RTX 2050)
overlap = sr * 1     # 1s crossfade overlap
step = max(sr, chunk_len - overlap)

starts = list(range(0, max(1, total_len - chunk_len + 1), step))
if starts[-1] + chunk_len < total_len:
    starts.append(max(0, total_len - chunk_len))

acc_no_voc = np.zeros((2, total_len), dtype=np.float32)
acc_voc = np.zeros((2, total_len), dtype=np.float32)
acc_weight = np.zeros((1, total_len), dtype=np.float32)

num_chunks = len(starts)
with torch.inference_mode():
    for idx, st in enumerate(starts):
        en = min(total_len, st + chunk_len)
        seg = mix_t[:, st:en]
        orig_len = seg.shape[1]
        if orig_len < 4096:
            seg = torch.nn.functional.pad(seg, (0, 4096 - orig_len))
        inp = seg.unsqueeze(0).to(device)
        out = model(inp)[0, :, :, :orig_len].detach().cpu().numpy()  # (4, 2, L)
        no_voc_chunk = out[0] + out[1] + out[2]  # drums + bass + other
        voc_chunk = out[3]                       # vocals

        w = np.ones((1, orig_len), dtype=np.float32)
        fade_in = min(overlap, orig_len // 3)
        fade_out = min(overlap, orig_len // 3)
        if idx > 0 and fade_in > 0:
            w[0, :fade_in] = np.linspace(0.0, 1.0, fade_in, dtype=np.float32)
        if idx + 1 < num_chunks and fade_out > 0:
            w[0, -fade_out:] = np.linspace(1.0, 0.0, fade_out, dtype=np.float32)

        acc_no_voc[:, st:en] += no_voc_chunk * w
        acc_voc[:, st:en] += voc_chunk * w
        acc_weight[:, st:en] += w

        del inp, out
        pct = int(((idx + 1) / num_chunks) * 95)
        print(json.dumps({"type": "prog", "done": idx + 1, "total": num_chunks, "msg": f"HDemucs đang tách giọng Trung ({idx + 1}/{num_chunks} đoạn, {pct}%)..."}), flush=True)

safe_w = np.maximum(acc_weight, 1e-6)
no_voc_final = np.clip((acc_no_voc / safe_w).T, -0.99, 0.99)
voc_final = np.clip((acc_voc / safe_w).T, -0.99, 0.99)

sf.write(out_no_vocals, no_voc_final, sr, subtype="PCM_16")
sf.write(out_vocals, voc_final, sr, subtype="PCM_16")

del model
gc.collect()
if torch.cuda.is_available():
    torch.cuda.synchronize()
    torch.cuda.empty_cache()

print(json.dumps({"type": "prog", "done": num_chunks, "total": num_chunks, "msg": "Đã tách xong giọng gốc & giải phóng 100% VRAM!"}), flush=True)
"#;

pub async fn extract_44k_stereo_wav(input_media: &Path, out_wav: &Path) -> Result<()> {
    if let Some(parent) = out_wav.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let ffmpeg_bin = crate::models::resolve_tool_bin("ffmpeg");
    let mut cmd = Command::new(&ffmpeg_bin);
    configure_tokio_cmd_no_window(&mut cmd);
    cmd.arg("-y")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(input_media)
        .arg("-vn")
        .arg("-ac")
        .arg("2")
        .arg("-ar")
        .arg("44100")
        .arg("-c:a")
        .arg("pcm_s16le")
        .arg(out_wav);

    let out = cmd
        .output()
        .await
        .context("Failed to execute ffmpeg for 44.1kHz stereo audio extraction")?;
    if !out.status.success() {
        return Err(anyhow!(
            "FFmpeg 44.1kHz audio extraction failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(())
}

pub async fn separate_vocals_hdemucs<F, L>(
    media_path: &Path,
    work_dir: &Path,
    on_progress: F,
    on_log: L,
) -> Result<SeparateVocalsResponse>
where
    F: Fn(ProgressEvent) + Send + Sync + 'static,
    L: Fn(String) + Send + Sync + 'static,
{
    let t0 = Instant::now();
    tokio::fs::create_dir_all(work_dir).await?;

    let orig_stereo = work_dir.join("orig_44k_stereo.wav");
    let no_vocals_path = work_dir.join("no_vocals_game_sfx.wav");
    let vocals_path = work_dir.join("isolated_vocals_orig.wav");

    on_log("Đang trích xuất âm thanh 44.1kHz stereo để tách giọng Trung...".to_string());
    extract_44k_stereo_wav(media_path, &orig_stereo).await?;

    let python_bin = crate::models::resolve_python_bin();
    let mut cmd = Command::new(&python_bin);
    configure_tokio_cmd_no_window(&mut cmd);
    crate::models::apply_runtime_env_to_cmd(&mut cmd);
    cmd.env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8");
    if std::env::var_os("TORCH_HOME").is_none() && Path::new(r"D:\huggingface_cache").is_dir() {
        cmd.env("TORCH_HOME", r"D:\huggingface_cache\torch");
    }
    cmd.arg("-u")
        .arg("-c")
        .arg(HDEMUCS_SEPARATE_SCRIPT)
        .arg(&orig_stereo)
        .arg(&no_vocals_path)
        .arg(&vocals_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .context("Failed to spawn HDemucs vocal separation Python worker")?;

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();

    let err_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        let mut buf = String::new();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.trim().is_empty() {
                buf.push_str(&line);
                buf.push('\n');
            }
        }
        buf
    });

    let mut lines = BufReader::new(stdout).lines();
    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if val.get("type").and_then(|v| v.as_str()) == Some("prog") {
                let done = val.get("done").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let total = val.get("total").and_then(|v| v.as_u64()).unwrap_or(100) as usize;
                let msg = val
                    .get("msg")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                on_progress(ProgressEvent {
                    stage: "hdemucs".to_string(),
                    done,
                    total,
                    message: msg.clone(),
                });
                on_log(msg);
            }
        } else {
            on_log(trimmed.to_string());
        }
    }

    let status = child.wait().await?;
    let stderr_txt = err_task.await.unwrap_or_default();
    if !status.success() {
        return Err(anyhow!("HDemucs separation failed ({status}): {stderr_txt}"));
    }

    let elapsed_sec = (t0.elapsed().as_secs_f64() * 100.0).round() / 100.0;
    Ok(SeparateVocalsResponse {
        no_vocals_path: no_vocals_path.to_string_lossy().to_string(),
        vocals_path: vocals_path.to_string_lossy().to_string(),
        elapsed_sec,
    })
}
