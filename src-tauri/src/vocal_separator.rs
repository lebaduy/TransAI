use crate::models::{configure_tokio_cmd_no_window, ProgressEvent, SeparateVocalsResponse};
use anyhow::{anyhow, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

/// Unified local AI vocal/SFX separation worker supporting:
/// - `roformer`: Mel-Band RoFormer (`vocals_mel_band_roformer.ckpt`, SOTA clarity on RTX 2050 FP16)
/// - `demucs_ft`: Demucs `htdemucs_ft` 4-model ensemble with shift averaging
/// - `hdemucs`: torchaudio `HDEMUCS_HIGH_MUSDB_PLUS` with per-chunk normalization
/// All engines run through `postprocess_studio_stems()` for bass preservation, hiss suppression,
/// speech-pause transparency gating, and soft-limited clarity restoration.
const VOCAL_SEPARATE_SCRIPT: &str = r#"
import gc, io, json, logging, os, re, shutil, sys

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

in_wav, out_no_vocals, out_vocals, engine, model_dir = (
    sys.argv[1],
    sys.argv[2],
    sys.argv[3],
    sys.argv[4],
    sys.argv[5],
)

def prog(done, total, msg):
    print(json.dumps({"type": "prog", "done": int(done), "total": int(total), "msg": str(msg)}), flush=True)

def load_stereo_mix(path):
    wav_np, file_sr = sf.read(path, dtype="float32", always_2d=True)
    if wav_np.shape[1] == 1:
        wav_np = np.repeat(wav_np, 2, axis=1)
    elif wav_np.shape[1] > 2:
        wav_np = wav_np[:, :2]
    mix = wav_np.T.copy()
    if mix.shape[1] == 0:
        raise RuntimeError("Input audio is empty.")
    return mix, int(file_sr)

def smooth_envelope_mask(audio_2ch, sr, threshold_db=-42.0, soft_knee_db=8.0):
    """Smooth speech-activity mask [0..1] with attack/release hold so silence passes raw audio untouched."""
    from scipy.ndimage import maximum_filter1d, uniform_filter1d

    mono_abs = np.max(np.abs(audio_2ch), axis=0)
    win_rms = max(64, int(sr * 0.025))
    energy = uniform_filter1d(mono_abs * mono_abs, size=win_rms, mode="nearest")
    env = np.sqrt(np.maximum(energy, 1e-12))

    # Hangover hold (~80ms) prevents cutting tail consonants, then smooth transition (~45ms).
    hold_len = max(128, int(sr * 0.080))
    held = maximum_filter1d(env, size=hold_len, mode="nearest")
    smooth_len = max(64, int(sr * 0.045))
    smooth_env = uniform_filter1d(held, size=smooth_len, mode="nearest")

    env_db = 20.0 * np.log10(np.maximum(smooth_env, 1e-8))
    mask = np.clip((env_db - (threshold_db - soft_knee_db)) / soft_knee_db, 0.0, 1.0)
    return mask.astype(np.float32)[None, :]

def postprocess_studio_stems(mix, raw_other, raw_vocals, sr):
    """
    Studio DSP polish:
    1. Filter predicted vocals to [80Hz..13.5kHz] zero-phase (removes LF rumble & HF neural static).
    2. Gate silent gaps between Chinese sentences -> restores 100% original game audio in pauses.
    3. Re-inject original sub-bass (<85Hz) into no_vocals so gunshots/impacts stay full & punchy.
    4. Restore audible game-SFX loudness (+5.5 dB max makeup) behind a soft-knee peak limiter.
    """
    from scipy.signal import butter, sosfiltfilt

    n = min(mix.shape[1], raw_other.shape[1], raw_vocals.shape[1])
    mix = mix[:, :n]
    raw_other = raw_other[:, :n]
    raw_vocals = raw_vocals[:, :n]

    nyq = sr * 0.5
    hi_cut = min(13500.0, nyq - 500.0)
    sos_bp = butter(4, [80.0 / nyq, hi_cut / nyq], btype="bandpass", output="sos")
    voc_clean = sosfiltfilt(sos_bp, raw_vocals, axis=1).astype(np.float32)

    gate = smooth_envelope_mask(voc_clean, sr, threshold_db=-42.0, soft_knee_db=8.0)
    voc_final = voc_clean * gate

    # Blend separated background only where voice is active; keep original mix verbatim in silence.
    no_voc_blend = gate * raw_other + (1.0 - gate) * mix

    # Preserve original sub-bass (<85Hz) cleanly via phase-linear crossover.
    sos_lp = butter(4, 85.0 / nyq, btype="lowpass", output="sos")
    sos_hp = butter(4, 85.0 / nyq, btype="highpass", output="sos")
    no_voc_low = sosfiltfilt(sos_lp, mix, axis=1).astype(np.float32)
    no_voc_hi = sosfiltfilt(sos_hp, no_voc_blend, axis=1).astype(np.float32)
    no_voc_clean = no_voc_low + no_voc_hi

    # Gentle clarity/loudness restoration for game SFX when quiet after stripping loud voice.
    rms = float(np.sqrt(np.mean(no_voc_clean * no_voc_clean)))
    if rms > 1e-5:
        target_rms = 10.0 ** (-16.5 / 20.0)  # -16.5 dBFS
        gain = min(1.88, max(1.0, target_rms / rms))  # up to +5.5 dB
        no_voc_clean = no_voc_clean * np.float32(gain)

    # Transparent soft-knee limiter above 0.80 so gunshots never hard-clip.
    thresh = np.float32(0.80)
    mag = np.abs(no_voc_clean)
    over = np.maximum(mag - thresh, 0.0)
    limited = np.where(
        mag > thresh,
        np.sign(no_voc_clean) * (thresh + np.float32(0.17) * np.tanh(over / np.float32(0.17))),
        no_voc_clean,
    )

    # Clean isolated vocals peak normalize (-1 dBFS) for voice cloning & audition.
    voc_peak = float(np.max(np.abs(voc_final)))
    if voc_peak > 1e-4:
        voc_scale = min(1.8, 0.89 / voc_peak)
        voc_out = voc_final * np.float32(voc_scale)
    else:
        voc_out = voc_final

    return np.clip(limited, -0.98, 0.98), np.clip(voc_out, -0.98, 0.98)

def run_roformer(mix, sr):
    # Ensure pickles/configs work smoothly on PyTorch >=2.6
    _orig_load = torch.load
    def _load_full(*a, **k):
        k.setdefault("weights_only", False)
        return _orig_load(*a, **k)
    torch.load = _load_full

    from audio_separator.separator import Separator

    os.makedirs(model_dir, exist_ok=True)
    tmp_dir = os.path.join(os.path.dirname(os.path.abspath(out_vocals)), "_roformer_tmp")
    shutil.rmtree(tmp_dir, ignore_errors=True)
    os.makedirs(tmp_dir, exist_ok=True)

    try:
        prog(5, 100, "Đang nạp model Mel-Band RoFormer lên GPU...")

        # Intercept tqdm percentage updates on stderr so UI progress updates smoothly.
        real_stderr = sys.stderr
        last_pct = [-1]
        class TqdmBridge(io.TextIOBase):
            def write(self, s):
                m = re.findall(r"(\d{1,3})%\|", s)
                if m:
                    p = int(m[-1])
                    if p != last_pct[0] and p >= last_pct[0]:
                        last_pct[0] = p
                        mapped = 12 + int(p * 0.78)
                        prog(mapped, 100, f"Mel-Band RoFormer đang tách giọng Trung ({p}%)...")
                return real_stderr.write(s)
            def flush(self):
                return real_stderr.flush()

        sys.stderr = TqdmBridge()
        try:
            sep = Separator(
                log_level=logging.WARNING,
                model_file_dir=model_dir,
                output_dir=tmp_dir,
                output_format="WAV",
                normalization_threshold=1.0,
                sample_rate=sr,
                use_soundfile=True,
                use_autocast=torch.cuda.is_available(),
                mdxc_params={"segment_size": 256, "override_model_segment_size": False, "batch_size": 1, "overlap": 4},
            )
            sep.load_model(model_filename="vocals_mel_band_roformer.ckpt")
            prog(12, 100, "Mel-Band RoFormer đang tách giọng & âm nền sạch...")
            outputs = sep.separate(
                in_wav,
                custom_output_names={
                    "Vocals": "stem_vocals",
                    "vocals": "stem_vocals",
                    "Other": "stem_instrumental",
                    "other": "stem_instrumental",
                    "Instrumental": "stem_instrumental",
                    "instrumental": "stem_instrumental",
                    "No Vocals": "stem_instrumental",
                },
            )
        finally:
            sys.stderr = real_stderr

        voc_file = None
        other_file = None
        for f in outputs:
            full = f if os.path.isabs(f) else os.path.join(tmp_dir, f)
            stem_base = os.path.splitext(os.path.basename(full))[0].lower()
            # Check instrumental/other tags FIRST; never match bare "_vocals" from model checkpoint names!
            if (
                stem_base == "stem_instrumental"
                or "(other)" in stem_base
                or "(instrumental)" in stem_base
                or "(no_vocals)" in stem_base
                or "(no vocals)" in stem_base
            ):
                other_file = full
            elif stem_base == "stem_vocals" or "(vocals)" in stem_base:
                voc_file = full

        if not voc_file and not other_file:
            raise RuntimeError(f"RoFormer did not produce expected stems: {outputs}")

        if voc_file and os.path.isfile(voc_file):
            raw_voc, _ = load_stereo_mix(voc_file)
            if other_file and other_file != voc_file and os.path.isfile(other_file):
                raw_other, _ = load_stereo_mix(other_file)
            else:
                n = min(mix.shape[1], raw_voc.shape[1])
                raw_other = mix[:, :n] - raw_voc[:, :n]
        else:
            raw_other, _ = load_stereo_mix(other_file)
            n = min(mix.shape[1], raw_other.shape[1])
            raw_voc = mix[:, :n] - raw_other[:, :n]
        del sep
        return raw_other, raw_voc
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

def run_demucs_ft(mix, sr):
    _orig_load = torch.load
    def _load_full(*a, **k):
        k.setdefault("weights_only", False)
        return _orig_load(*a, **k)
    torch.load = _load_full

    from demucs.pretrained import get_model
    from demucs.apply import apply_model

    device = "cuda" if torch.cuda.is_available() else "cpu"
    prog(5, 100, f"Đang nạp model tách giọng Demucs htdemucs_ft lên {device.upper()}...")
    model = get_model("htdemucs_ft")
    model.eval()
    vocal_idx = list(model.sources).index("vocals")

    total_len = mix.shape[1]
    win = sr * 40
    ov = sr * 2
    step = win - ov
    starts = list(range(0, max(1, total_len - ov), step))
    n = len(starts)

    acc = np.zeros((2, total_len), dtype=np.float32)
    wsum = np.zeros((1, total_len), dtype=np.float32)

    with torch.inference_mode():
        for i, st in enumerate(starts):
            en = min(total_len, st + win)
            seg = mix[:, st:en]
            L = seg.shape[1]
            ref = seg.mean(0)
            mu, sd = float(ref.mean()), float(ref.std()) + 1e-8
            x = torch.from_numpy((seg - mu) / sd).float().unsqueeze(0)
            out = apply_model(model, x, device=device, shifts=1, split=True, overlap=0.25, progress=False)[0]
            voc = (out[vocal_idx] * sd + mu).cpu().numpy()[:, :L]
            w = np.ones((1, L), dtype=np.float32)
            fi = min(ov, L // 3)
            if i > 0 and fi > 0:
                w[0, :fi] = np.linspace(0.0, 1.0, fi, dtype=np.float32)
            if i + 1 < n and fi > 0:
                w[0, -fi:] = np.linspace(1.0, 0.0, fi, dtype=np.float32)
            acc[:, st:en] += voc * w
            wsum[:, st:en] += w
            del x, out
            if device == "cuda":
                torch.cuda.empty_cache()
            pct = 12 + int(((i + 1) / max(1, n)) * 78)
            prog(pct, 100, f"Demucs htdemucs_ft đang tách giọng Trung ({i + 1}/{n} đoạn)...")

    del model
    voc_raw = acc / np.maximum(wsum, 1e-6)
    other_raw = mix - voc_raw
    return other_raw, voc_raw

def run_hdemucs(mix, sr):
    from torchaudio.pipelines import HDEMUCS_HIGH_MUSDB_PLUS

    device = "cuda" if torch.cuda.is_available() else "cpu"
    prog(5, 100, f"Đang nạp model tách giọng HDemucs dự phòng lên {device.upper()}...")
    model = HDEMUCS_HIGH_MUSDB_PLUS.get_model().to(device)
    model.eval()

    total_len = mix.shape[1]
    win = sr * 15
    ov = sr * 2
    step = win - ov
    starts = list(range(0, max(1, total_len - ov), step))
    n = len(starts)

    acc = np.zeros((2, total_len), dtype=np.float32)
    wsum = np.zeros((1, total_len), dtype=np.float32)

    with torch.inference_mode():
        for i, st in enumerate(starts):
            en = min(total_len, st + win)
            seg = mix[:, st:en]
            L = seg.shape[1]
            ref = seg.mean(0)
            mu, sd = float(ref.mean()), float(ref.std()) + 1e-8
            seg_norm = seg - mu
            if abs(sd) > 1e-8:
                seg_norm = seg_norm / sd
            t_seg = torch.from_numpy(seg_norm).float()
            if L < 4096:
                t_seg = torch.nn.functional.pad(t_seg, (0, 4096 - L))
            inp = t_seg.unsqueeze(0).to(device)
            out = model(inp)[0, 3, :, :L].detach().cpu().numpy() * sd + mu
            w = np.ones((1, L), dtype=np.float32)
            fi = min(ov, L // 3)
            if i > 0 and fi > 0:
                w[0, :fi] = np.linspace(0.0, 1.0, fi, dtype=np.float32)
            if i + 1 < n and fi > 0:
                w[0, -fi:] = np.linspace(1.0, 0.0, fi, dtype=np.float32)
            acc[:, st:en] += out * w
            wsum[:, st:en] += w
            del inp, out
            pct = 12 + int(((i + 1) / max(1, n)) * 78)
            prog(pct, 100, f"HDemucs đang tách giọng Trung ({i + 1}/{n} đoạn)...")

    del model
    voc_raw = acc / np.maximum(wsum, 1e-6)
    other_raw = mix - voc_raw
    return other_raw, voc_raw

mix, sr = load_stereo_mix(in_wav)
if engine == "roformer":
    raw_other, raw_voc = run_roformer(mix, sr)
elif engine == "demucs_ft":
    raw_other, raw_voc = run_demucs_ft(mix, sr)
else:
    raw_other, raw_voc = run_hdemucs(mix, sr)

prog(93, 100, "Đang lọc nhiễu nền & tối ưu độ rõ âm thanh SFX...")
no_voc_final, voc_final = postprocess_studio_stems(mix, raw_other, raw_voc, sr)

sf.write(out_no_vocals, no_voc_final.T, sr, subtype="PCM_16")
sf.write(out_vocals, voc_final.T, sr, subtype="PCM_16")

gc.collect()
if torch.cuda.is_available():
    torch.cuda.synchronize()
    torch.cuda.empty_cache()

prog(100, 100, "Đã tách xong giọng Trung sạch nhiễu & giải phóng 100% VRAM!")
"#;

pub fn resolve_uvr_model_dir() -> PathBuf {
    let hf_cache = Path::new(r"D:\huggingface_cache");
    if hf_cache.is_dir() {
        return hf_cache.join("uvr_models");
    }
    crate::models::app_local_data_dir().join("uvr_models")
}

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

async fn run_separation_engine<F, L>(
    engine: &str,
    orig_stereo: &Path,
    no_vocals_path: &Path,
    vocals_path: &Path,
    model_dir: &Path,
    on_progress: &F,
    on_log: &L,
) -> Result<()>
where
    F: Fn(ProgressEvent) + Send + Sync + 'static,
    L: Fn(String) + Send + Sync + 'static,
{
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
        .arg(VOCAL_SEPARATE_SCRIPT)
        .arg(orig_stereo)
        .arg(no_vocals_path)
        .arg(vocals_path)
        .arg(engine)
        .arg(model_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .context("Failed to spawn vocal separation Python worker")?;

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
                    stage: engine.to_string(),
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
        let tail: String = stderr_txt
            .lines()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        return Err(anyhow!("{engine} separation failed ({status}): {tail}"));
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
    let model_dir = resolve_uvr_model_dir();

    on_log("Đang trích xuất âm thanh 44.1kHz stereo để tách giọng Trung...".to_string());
    extract_44k_stereo_wav(media_path, &orig_stereo).await?;

    // Tiered local AI separation: Mel-Band RoFormer -> Demucs htdemucs_ft -> normalized HDemucs.
    let engines = ["roformer", "demucs_ft", "hdemucs"];
    let mut last_err: Option<anyhow::Error> = None;

    for (idx, engine) in engines.iter().enumerate() {
        match run_separation_engine(
            engine,
            &orig_stereo,
            &no_vocals_path,
            &vocals_path,
            &model_dir,
            &on_progress,
            &on_log,
        )
        .await
        {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(e) => {
                if idx + 1 < engines.len() {
                    on_log(format!(
                        "Model {engine} không khả dụng ({e}). Chuyển sang {}...",
                        engines[idx + 1]
                    ));
                }
                last_err = Some(e);
            }
        }
    }

    if let Some(err) = last_err {
        return Err(err);
    }

    let elapsed_sec = (t0.elapsed().as_secs_f64() * 100.0).round() / 100.0;
    Ok(SeparateVocalsResponse {
        no_vocals_path: no_vocals_path.to_string_lossy().to_string(),
        vocals_path: vocals_path.to_string_lossy().to_string(),
        elapsed_sec,
    })
}
