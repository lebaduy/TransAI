#!/usr/bin/env python3
"""
OmniVoice FP16 HTTP Sidecar Server for RTX 2050 (4GB VRAM)
==========================================================
Managed by the Rust/Tauri backend. Keeps OmniVoice strictly in float16 (~1.8GB VRAM),
uses Sorted-Batch=8 inference with automatic OOM sub-batch fallback, caches VoiceClonePrompt,
guards ASR fallback onto CPU, and post-processes FFmpeg atempo across a thread pool.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import gc
import glob
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import warnings

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

warnings.filterwarnings("ignore")

os.environ["PYTHONHASHSEED"] = "0"
os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"
if "HF_HOME" not in os.environ and os.path.isdir(r"D:\huggingface_cache"):
    os.environ["HF_HOME"] = r"D:\huggingface_cache"

if importlib.util.find_spec("omnivoice") is None:
    repo_dir = os.environ.get("OMNIVOICE_REPO_DIR", r"D:\ommi_voice\OmniVoice")
    if os.path.isdir(repo_dir) and repo_dir not in sys.path:
        sys.path.insert(0, repo_dir)

import librosa
import numpy as np
import soundfile as sf
import torch

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
TARGET_SR = 24000

_print_lock = threading.Lock()
_model_lock = threading.Lock()

_omni_model = None
_loaded_model_id = None
_prompt_cache_key = None
_prompt_cache_val = None
_vieneu_model = None
_vieneu_ref_cache = (None, None)
_f5_model = None
_f5_ref_cache = (None, None, None, 0.0)
_server_instance = None


def emit_log(message: str) -> None:
    with _print_lock:
        print(f"[LOG] {message}", flush=True)


def emit_progress(done: int, total: int, message: str) -> None:
    payload = json.dumps({"done": done, "total": total, "message": message}, ensure_ascii=False)
    with _print_lock:
        print(f"[PROGRESS] {payload}", flush=True)


_VI_LETTER_MAP = {
    "A": "a", "B": "bê", "C": "xê", "D": "đê", "E": "e", "F": "ép",
    "G": "giê", "H": "hát", "I": "i", "J": "gi", "K": "ca", "L": "lờ",
    "M": "mờ", "N": "nờ", "O": "o", "P": "pê", "Q": "quy", "R": "rờ",
    "S": "ét", "T": "tê", "U": "u", "V": "vê", "W": "đắp liu", "X": "ích",
    "Y": "i", "Z": "dét",
}


def _spell_acronym_vi(match: re.Match) -> str:
    word = match.group(0)
    return " ".join(_VI_LETTER_MAP.get(ch, ch) for ch in word)


def _normalize_vi_tts(text: str, tts_engine: str = "omnivoice") -> str:
    text = re.sub(r"[*_#~`]+", " ", text)
    text = re.sub(r"[\[\]{}【】「」『』]", " ", text)
    text = re.sub(r"(?i)(^|(?<=[\s\d]))(BDK|BTK)\b", " viên hạ gục", text)
    text = re.sub(r"\bADS\b", "mở ngắm", text, flags=re.IGNORECASE)
    text = re.sub(r"\bTTK\b", "thời gian hạ gục", text, flags=re.IGNORECASE)
    text = re.sub(r"\bRPM\b", "viên một phút", text, flags=re.IGNORECASE)
    text = re.sub(r"\bFPS\b", "ép pê ét", text, flags=re.IGNORECASE)
    text = re.sub(r"\b[A-Z]{2,6}\b", _spell_acronym_vi, text)
    text = re.sub(
        r"(\d+(?:[.,]\d+)?)\s*[xX×]\s*(\d+(?:[.,]\d+)?)\s*(mm|cm|m)\b",
        lambda m: (
            f"{m.group(1)} nhân {m.group(2)} "
            + {"mm": "mi li mét", "cm": "xen ti mét", "m": "mét"}[m.group(3).lower()]
        ),
        text,
        flags=re.IGNORECASE,
    )
    text = re.sub(r"(?i)\bx(\d+)\b", r"nhân \1", text)
    text = re.sub(r"(\d+(?:[.,]\d+)?)\s*m/s\b", r"\1 mét trên giây", text, flags=re.IGNORECASE)
    text = re.sub(r"(\d+(?:[.,]\d+)?)\s*km/h\b", r"\1 ki lô mét trên giờ", text, flags=re.IGNORECASE)
    text = re.sub(r"(\d+(?:[.,]\d+)?)\s*mm\b", r"\1 mi li mét", text, flags=re.IGNORECASE)
    text = re.sub(r"(^|[\s(\[\"'])\+(\d+)", r"\1cộng \2", text)
    text = re.sub(r"(^|[\s(\[\"'])\.(\d+)", r"\1chấm \2", text)
    text = re.sub(r"(\d+)\.(\d+)", r"\1 chấm \2", text)
    if (tts_engine or "omnivoice").strip().lower() == "omnivoice":
        text = re.sub(r"(\d+),(\d+)", r"\1 phảy \2", text)
        text = re.sub(r"(?i)\bphẩy\b", "phảy", text)
    else:
        text = re.sub(r"(\d+),(\d+)", r"\1 phẩy \2", text)
    text = re.sub(r"(\d+)\s*%", r"\1 phần trăm", text)
    text = re.sub(r"(\d+)\s*[kK]\b", r"\1 nghìn", text)
    text = re.sub(r"(\d+)\s*ms\b", r"\1 mi li giây", text, flags=re.IGNORECASE)
    text = re.sub(r"(\d+)\s*m\b", r"\1 mét", text)
    text = re.sub(r"\s*/\s*", ", ", text)
    text = re.sub(r"[!?.,;:]{2,}", lambda m: m.group(0)[0], text)
    text = re.sub(r"\s+", " ", text).strip()
    if text and text[-1] not in ".!?…,:;":
        text += "."
    return text


def _clean_text(text: str, lang: str | None = "vi", tts_engine: str = "omnivoice") -> str:
    text = re.sub(r"<[^>]+>", "", text or "")
    text = re.sub(r"[\u200b-\u200f\ufeff]", "", text)
    text = (
        text.replace("“", '"')
        .replace("”", '"')
        .replace("‘", "'")
        .replace("’", "'")
        .replace("–", "-")
        .replace("—", "-")
    )
    cleaned = re.sub(r"\s+", " ", text).strip()
    if not cleaned:
        return ""
    if lang is None or lang.lower() in ("vi", "vie", "vietnamese"):
        cleaned = _normalize_vi_tts(cleaned, tts_engine=tts_engine)
    elif lang != "raw" and cleaned[-1] not in ".!?…,:;":
        cleaned += "."
    return cleaned


def _vram_stats() -> tuple[float, float]:
    if not torch.cuda.is_available():
        return 0.0, 0.0
    alloc = torch.cuda.memory_allocated() / (1024 ** 3)
    resv = torch.cuda.memory_reserved() / (1024 ** 3)
    return round(alloc, 3), round(resv, 3)


def unload_model_locked() -> dict:
    global _omni_model, _loaded_model_id, _prompt_cache_key, _prompt_cache_val, _vieneu_model, _vieneu_ref_cache, _f5_model, _f5_ref_cache
    if _omni_model is not None:
        if getattr(_omni_model, "_asr_pipe", None) is not None:
            _omni_model._asr_pipe = None
        del _omni_model
        _omni_model = None
    if _vieneu_model is not None:
        try:
            _vieneu_model.close()
        except Exception:
            pass
        del _vieneu_model
        _vieneu_model = None
    if _f5_model is not None:
        del _f5_model
        _f5_model = None
    try:
        import f5_tts.infer.utils_infer as _f5_ui
        if getattr(_f5_ui, "asr_pipe", None) is not None:
            _f5_ui.asr_pipe = None
    except Exception:
        pass
    _vieneu_ref_cache = (None, None)
    _f5_ref_cache = (None, None, None, 0.0)
    _loaded_model_id = None
    _prompt_cache_key = None
    _prompt_cache_val = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.synchronize()
        torch.cuda.empty_cache()
    alloc, resv = _vram_stats()
    emit_log(f"Unloaded OmniVoice from VRAM (allocated={alloc:.2f}GB, reserved={resv:.2f}GB)")
    return {"ok": True, "model_loaded": False, "vram_allocated_gb": alloc, "vram_reserved_gb": resv}


def ensure_model_loaded_locked(model_id: str = "k2-fsa/OmniVoice"):
    global _omni_model, _loaded_model_id
    if _omni_model is not None and _loaded_model_id == model_id:
        return _omni_model

    if _omni_model is not None:
        unload_model_locked()

    from omnivoice import OmniVoice

    emit_log(f"Loading {model_id} in float16 (RTX 2050 4GB mode)...")
    t0 = time.time()

    try:
        model = OmniVoice.from_pretrained(model_id, dtype=torch.float16, load_asr=False)
    except TypeError:
        model = OmniVoice.from_pretrained(model_id, torch_dtype=torch.float16, load_asr=False)

    if torch.cuda.is_available():
        model = model.to("cuda").half()
    model.eval()

    # Keep Whisper ASR off CUDA if ref_text is ever omitted so 4GB VRAM never overflows.
    model._asr_device = "cpu"
    if getattr(model, "_asr_pipe", None) is not None:
        model._asr_pipe = None

    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    _omni_model = model
    _loaded_model_id = model_id
    alloc, resv = _vram_stats()
    emit_log(
        f"Loaded {model_id} in {time.time() - t0:.1f}s | VRAM allocated={alloc:.2f}GB, reserved={resv:.2f}GB"
    )
    return _omni_model


def get_voice_clone_prompt_locked(model, ref_audio_path: str, ref_text: str):
    global _prompt_cache_key, _prompt_cache_val
    abs_ref = os.path.abspath(ref_audio_path)
    if not os.path.isfile(abs_ref):
        raise FileNotFoundError(f"Reference audio not found: {abs_ref}")

    mtime = os.path.getmtime(abs_ref)
    clean_ref_txt = _clean_text(ref_text, lang="raw") if ref_text else ""
    cache_key = (abs_ref, mtime, clean_ref_txt)

    if _prompt_cache_key == cache_key and _prompt_cache_val is not None:
        return _prompt_cache_val

    emit_log(f"Encoding VoiceClonePrompt from {os.path.basename(abs_ref)}...")
    with torch.inference_mode():
        if torch.cuda.is_available():
            with torch.amp.autocast("cuda", dtype=torch.float16):
                prompt = model.create_voice_clone_prompt(
                    ref_audio=abs_ref,
                    ref_text=clean_ref_txt if clean_ref_txt else None,
                    preprocess_prompt=True,
                )
        else:
            prompt = model.create_voice_clone_prompt(
                ref_audio=abs_ref,
                ref_text=clean_ref_txt if clean_ref_txt else None,
                preprocess_prompt=True,
            )

    if getattr(model, "_asr_pipe", None) is not None:
        model._asr_pipe = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    _prompt_cache_key = cache_key
    _prompt_cache_val = prompt
    return prompt


def trim_reference_audio(
    audio_path: str,
    out_dir: str,
    auto_trim: bool = True,
    start_sec: float = 0.0,
    end_sec: float = 7.5,
) -> dict:
    raw_paths = [p.strip() for p in str(audio_path or "").split("|") if p.strip()]
    valid_paths = [p for p in raw_paths if os.path.isfile(p)]
    if not valid_paths:
        raise FileNotFoundError(f"Audio file not found: {audio_path}")

    os.makedirs(out_dir, exist_ok=True)
    ref_clean = os.path.join(out_dir, "ref_clean.wav")

    if len(valid_paths) == 1:
        single_p = valid_paths[0]
        y_full, _ = librosa.load(single_p, sr=TARGET_SR, mono=True)
        total_dur = len(y_full) / float(TARGET_SR)
        if total_dur < 1.5:
            raise ValueError("Reference audio is too short (< 1.5s).")

        if auto_trim:
            _, idx = librosa.effects.trim(y_full, top_db=30)
            start_sample = int(idx[0])
            min_end = min(len(y_full), start_sample + int(5.5 * TARGET_SR))
            max_end = min(len(y_full), start_sample + int(8.5 * TARGET_SR))
            if max_end > min_end + 480:
                segment = y_full[min_end:max_end]
                rms = librosa.feature.rms(y=segment, frame_length=480, hop_length=240)[0]
                end_sample = min_end + int(np.argmin(rms)) * 240
            else:
                end_sample = max_end
        else:
            s_val = max(0.0, float(start_sec))
            e_val = min(total_dur, float(end_sec))
            if e_val - s_val < 1.5 or e_val - s_val > 11.0:
                raise ValueError("Manual trim window must be between 1.5s and 11.0s.")
            start_sample = int(s_val * TARGET_SR)
            end_sample = int(e_val * TARGET_SR)

        y_cut = y_full[start_sample:end_sample]
        sf.write(ref_clean, y_cut, TARGET_SR, subtype="PCM_16")
        dur = len(y_cut) / float(TARGET_SR)
        msg = (
            f"Đã cắt mẫu: {start_sample / TARGET_SR:.2f}s - {end_sample / TARGET_SR:.2f}s "
            f"(Dài {dur:.2f}s / tổng {total_dur:.2f}s)"
        )
        emit_log(msg)
        return {
            "ok": True,
            "ref_clean_path": ref_clean,
            "duration_sec": round(dur, 3),
            "total_duration_sec": round(total_dur, 3),
            "message": msg,
        }

    # Multi-file reference merging: extract cleanest speech from each file, normalize RMS, stitch with 0.22s pause
    per_clip_max = max(2.2, min(4.2, 11.0 / len(valid_paths)))
    pause_arr = np.zeros(int(0.22 * TARGET_SR), dtype=np.float32)
    merged_pieces = []
    used_names = []
    total_src_dur = 0.0

    for p in valid_paths:
        try:
            y_full, _ = librosa.load(p, sr=TARGET_SR, mono=True)
            total_src_dur += len(y_full) / float(TARGET_SR)
            _, idx = librosa.effects.trim(y_full, top_db=34)
            s_i = int(idx[0])
            e_i = min(int(idx[1]), s_i + int(per_clip_max * TARGET_SR))
            if e_i - s_i < int(0.6 * TARGET_SR):
                continue
            clip = y_full[s_i:e_i].astype(np.float32)
            clip = _normalize_loudness(clip, TARGET_SR, target_rms=0.11, peak_ceiling=0.88)
            if merged_pieces:
                merged_pieces.append(pause_arr)
            merged_pieces.append(clip)
            used_names.append(os.path.basename(p))
        except Exception as exc:
            emit_log(f"Bỏ qua file mẫu lỗi {os.path.basename(p)}: {exc}")

    if not merged_pieces:
        raise ValueError("Không trích được giọng sạch từ các file mẫu đã chọn.")

    y_merged = np.concatenate(merged_pieces).astype(np.float32)
    max_samples = int(12.0 * TARGET_SR)
    if y_merged.size > max_samples:
        y_merged = y_merged[:max_samples]
    sf.write(ref_clean, y_merged, TARGET_SR, subtype="PCM_16")
    dur = len(y_merged) / float(TARGET_SR)
    msg = f"Đã gộp {len(used_names)} file mẫu ({dur:.2f}s): {', '.join(used_names)}"
    emit_log(msg)
    return {
        "ok": True,
        "ref_clean_path": ref_clean,
        "duration_sec": round(dur, 3),
        "total_duration_sec": round(total_src_dur, 3),
        "message": msg,
    }


_ffmpeg_bin_cache: str | None = None
_ffmpeg_rubberband_cache: bool | None = None


def _resolve_ffmpeg_bin() -> str | None:
    global _ffmpeg_bin_cache
    if _ffmpeg_bin_cache and os.path.isfile(_ffmpeg_bin_cache):
        return _ffmpeg_bin_cache

    found = shutil.which("ffmpeg")
    if found and os.path.isfile(found):
        _ffmpeg_bin_cache = found
        return found

    local_app = os.environ.get("LOCALAPPDATA", "")
    candidates = []
    if local_app:
        candidates.append(os.path.join(local_app, "Microsoft", "WinGet", "Links", "ffmpeg.exe"))
        candidates.extend(
            glob.glob(
                os.path.join(local_app, "Microsoft", "WinGet", "Packages", "Gyan.FFmpeg*", "**", "bin", "ffmpeg.exe"),
                recursive=True,
            )
        )
    for c in candidates:
        if os.path.isfile(c):
            _ffmpeg_bin_cache = c
            return c
    return None


def _ffmpeg_has_rubberband() -> bool:
    global _ffmpeg_rubberband_cache
    if _ffmpeg_rubberband_cache is not None:
        return _ffmpeg_rubberband_cache
    ffmpeg_bin = _resolve_ffmpeg_bin()
    if not ffmpeg_bin:
        _ffmpeg_rubberband_cache = False
        return False
    try:
        res = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-filters"],
            capture_output=True,
            text=True,
            timeout=5,
            creationflags=CREATE_NO_WINDOW,
        )
        _ffmpeg_rubberband_cache = "rubberband" in (res.stdout or "")
    except Exception:
        _ffmpeg_rubberband_cache = False
    return _ffmpeg_rubberband_cache


def _time_stretch_ffmpeg(arr: np.ndarray, sr: int, factor: float, out_dir: str, seg_id: int) -> np.ndarray:
    """High-quality speech time-stretch using rubberband with speech-optimized params.

    Strategy (priority order):
    1. rubberband with formant=preserved, transients=smooth, window=long, pitchscale=1.0
       — preserves natural timbre up to ~1.45x without audible artefacts.
    2. For >1.45x: multi-pass rubberband (chain two gentle passes) to avoid ringing.
    3. atempo fallback only if rubberband unavailable.
    4. librosa time_stretch as last resort.
    """
    if abs(factor - 1.0) <= 0.02:
        return arr

    factor = max(0.70, min(2.80, float(factor)))
    ffmpeg_bin = _resolve_ffmpeg_bin()
    if not ffmpeg_bin:
        return librosa.effects.time_stretch(arr.astype(np.float32), rate=factor).astype(np.float32)

    tmp_in = os.path.join(out_dir, f"__tmp_in_{seg_id}.wav")
    tmp_out = os.path.join(out_dir, f"__tmp_out_{seg_id}.wav")
    try:
        sf.write(tmp_in, arr, sr, subtype="PCM_16")

        if factor > 1.28 and _ffmpeg_has_rubberband():
            try:
                rb_filter = f"rubberband=tempo={factor:.4f}:formant=preserved:transients=crisp"
                subprocess.run(
                    [
                        ffmpeg_bin, "-y", "-loglevel", "error",
                        "-i", tmp_in,
                        "-filter:a", rb_filter,
                        tmp_out,
                    ],
                    check=True,
                    creationflags=CREATE_NO_WINDOW,
                )
                y_rb, _ = sf.read(tmp_out, dtype="float32")
                stretched_rb = np.squeeze(y_rb).astype(np.float32)
                if stretched_rb.size >= 240:
                    return stretched_rb
            except Exception as rb_exc:
                emit_log(f"Rubberband fallback to atempo for #{seg_id}: {rb_exc}")

        # WSOLA atempo (warm, crisp consonants, never smears short syllables)
        filters = []
        rem = factor
        while rem > 2.0:
            filters.append("atempo=2.0")
            rem /= 2.0
        while rem < 0.5:
            filters.append("atempo=0.5")
            rem /= 0.5
        filters.append(f"atempo={rem:.4f}")

        subprocess.run(
            [
                ffmpeg_bin, "-y", "-loglevel", "error",
                "-i", tmp_in,
                "-filter:a", ",".join(filters),
                tmp_out,
            ],
            check=True,
            creationflags=CREATE_NO_WINDOW,
        )
        y_stretched, _ = sf.read(tmp_out, dtype="float32")
        stretched = np.squeeze(y_stretched).astype(np.float32)
        if stretched.size >= 240:
            return stretched
    except Exception as exc:
        emit_log(f"Warning: FFmpeg time-stretch failed for #{seg_id}, falling back to librosa: {exc}")
    finally:
        for tmp_p in (tmp_in, tmp_out):
            if os.path.exists(tmp_p):
                try:
                    os.remove(tmp_p)
                except OSError:
                    pass

    return librosa.effects.time_stretch(arr.astype(np.float32), rate=factor).astype(np.float32)


def _compact_internal_pauses(
    arr: np.ndarray,
    sr: int,
    max_pause_sec: float = 0.24,
    silence_db: float = 45.0,
) -> np.ndarray:
    if arr.size < int(sr * 0.60):
        return arr
    try:
        intervals = librosa.effects.split(arr, top_db=silence_db, frame_length=512, hop_length=128)
    except Exception:
        return arr
    if len(intervals) <= 1:
        return arr

    max_gap_samples = max(480, int(max_pause_sec * sr))
    keep_pause_thresh = int(0.42 * sr)
    fade_samples = min(int(0.012 * sr), 288)
    pad_head = int(0.025 * sr)
    pad_tail = int(0.095 * sr)

    pieces = []
    first_s = int(intervals[0][0])
    head_s = max(0, first_s - pad_head)
    if head_s < first_s:
        pieces.append(arr[head_s:first_s])

    for idx, (s, e) in enumerate(intervals):
        s_i = int(s)
        e_i = int(e)
        if idx > 0:
            prev_e = int(intervals[idx - 1][1])
            gap = s_i - prev_e
            if gap > keep_pause_thresh:
                pad_len = max_gap_samples
                lead = min(fade_samples, gap // 2)
                tail = min(fade_samples, gap // 2)
                pieces.append(arr[prev_e : prev_e + lead])
                rem = max(0, pad_len - lead - tail)
                if rem > 0:
                    pieces.append(np.zeros(rem, dtype=np.float32))
                if tail > 0:
                    pieces.append(arr[s_i - tail : s_i])
            elif gap > 0:
                pieces.append(arr[prev_e:s_i])
        pieces.append(arr[s_i:e_i])

    last_e = int(intervals[-1][1])
    tail_e = min(arr.size, last_e + pad_tail)
    if tail_e > last_e:
        pieces.append(arr[last_e:tail_e])

    out = np.concatenate(pieces).astype(np.float32)
    return out if out.size >= 240 else arr


def _normalize_loudness(
    arr: np.ndarray,
    sr: int,
    target_rms: float = 0.105,
    peak_ceiling: float = 0.89,
) -> np.ndarray:
    out = np.nan_to_num(np.atleast_1d(np.squeeze(arr)).astype(np.float32), nan=0.0, posinf=0.0, neginf=0.0)
    if out.size == 0:
        return np.zeros(240, dtype=np.float32)

    out = out - float(np.mean(out))
    active = out[np.abs(out) > 0.008]
    rms = float(np.sqrt(np.mean(np.square(active)))) if active.size >= 120 else float(np.sqrt(np.mean(np.square(out))))
    if rms > 1e-4:
        gain = min(target_rms / rms, 5.5)
        out = out * gain

    peak = float(np.max(np.abs(out)))
    if peak > peak_ceiling:
        out = out * (peak_ceiling / peak)

    fade_in = min(int(0.004 * sr), out.size // 8)
    fade_out = min(int(0.008 * sr), out.size // 8)
    if fade_in > 0:
        ramp_in = 0.5 * (1.0 - np.cos(np.pi * np.linspace(0.0, 1.0, fade_in, dtype=np.float32)))
        out[:fade_in] *= ramp_in
    if fade_out > 0:
        ramp_out = 0.5 * (1.0 - np.cos(np.pi * np.linspace(0.0, 1.0, fade_out, dtype=np.float32)))
        out[-fade_out:] *= ramp_out[::-1]

    return np.clip(out, -0.95, 0.95).astype(np.float32)


def _count_spoken_words(text: str) -> int:
    tokens = re.findall(r"[0-9A-Za-zÀ-ỹ]+", text or "")
    return max(1, len(tokens))


def _compute_short_target_duration(
    wc: int,
    speed: float = 1.0,
    linear_est: float | None = None,
) -> float:
    spd = max(0.80, min(1.45, float(speed or 1.0)))
    min_dur = max(0.30, (wc * 0.18 + 0.10) / spd)
    max_dur = max(0.46, (wc * 0.27 + 0.18) / spd)
    default_dur = (wc * 0.23 + 0.14) / spd
    raw = (linear_est / spd) if (linear_est is not None and linear_est > 0.05) else default_dur
    return round(max(min_dur, min(max_dur, raw)), 3)


def _count_energy_bursts(vec: np.ndarray, sr: int) -> int:
    vec = np.asarray(vec, dtype=np.float32).reshape(-1)
    hop = max(1, int(sr * 0.010))
    n = len(vec) // hop
    if n == 0:
        return 0
    env = np.sqrt((vec[: n * hop].reshape(n, hop) ** 2).mean(axis=1))
    peak = float(env.max())
    if peak <= 1e-6:
        return 0
    on = env > peak * (10.0 ** (-26.0 / 20.0))
    min_gap = 7  # 70ms at 10ms hop
    min_len = 5  # 50ms at 10ms hop
    bursts = []
    start = None
    last_on = None
    for idx_f, active in enumerate(on):
        if active:
            if start is None:
                start = idx_f
            elif idx_f - last_on > min_gap:
                bursts.append((start, last_on))
                start = idx_f
            last_on = idx_f
    if start is not None and last_on is not None:
        bursts.append((start, last_on))
    return sum(1 for a, b in bursts if (b - a + 1) >= min_len)


def _resampled_rms_envelope(seg: np.ndarray, n_bins: int = 32) -> np.ndarray:
    arr = np.asarray(seg, dtype=np.float32).reshape(-1)
    if arr.size < n_bins:
        return np.zeros(n_bins, dtype=np.float32)
    step = arr.size // n_bins
    trim_len = step * n_bins
    rms = np.sqrt(np.mean(arr[:trim_len].reshape(n_bins, step) ** 2, axis=1) + 1e-12)
    norm = float(np.linalg.norm(rms))
    return (rms / norm).astype(np.float32) if norm > 1e-8 else np.zeros(n_bins, dtype=np.float32)


def _mfcc_cosine_similarity(seg1: np.ndarray, seg2: np.ndarray, sr: int) -> float:
    try:
        if min(seg1.size, seg2.size) < 1024:
            return 0.0
        m1 = librosa.feature.mfcc(y=seg1.astype(np.float32), sr=sr, n_mfcc=13, n_fft=512, hop_length=160)
        m2 = librosa.feature.mfcc(y=seg2.astype(np.float32), sr=sr, n_mfcc=13, n_fft=512, hop_length=160)
        if m1.shape[1] < 2 or m2.shape[1] < 2:
            return 0.0
        target_t = 24
        x_old1 = np.linspace(0.0, 1.0, m1.shape[1])
        x_old2 = np.linspace(0.0, 1.0, m2.shape[1])
        x_new = np.linspace(0.0, 1.0, target_t)
        v1 = np.concatenate([np.interp(x_new, x_old1, row) for row in m1])
        v2 = np.concatenate([np.interp(x_new, x_old2, row) for row in m2])
        v1 = v1 - np.mean(v1)
        v2 = v2 - np.mean(v2)
        denom = float(np.linalg.norm(v1) * np.linalg.norm(v2))
        return float(np.dot(v1, v2) / denom) if denom > 1e-8 else 0.0
    except Exception:
        return 0.0


def _find_duplicate_split_point(
    vec: np.ndarray,
    sr: int,
    wc: int,
    speed: float = 1.0,
) -> int | None:
    if wc > 5 or vec is None or vec.size < int(sr * 0.45):
        return None
    try:
        intervals = librosa.effects.split(vec, top_db=30, frame_length=512, hop_length=128)
    except Exception:
        return None
    if len(intervals) < 2:
        return None

    min_gap_samples = int(0.06 * sr)
    min_half_samples = int(max(0.18, wc * 0.11 / max(0.8, float(speed or 1.0))) * sr)

    for k in range(len(intervals) - 1):
        gap_start = int(intervals[k][1])
        gap_end = int(intervals[k + 1][0])
        if gap_end - gap_start < min_gap_samples:
            continue
        p1_start = int(intervals[0][0])
        p2_end = int(intervals[-1][1])
        if gap_start - p1_start < min_half_samples or p2_end - gap_end < min_half_samples:
            continue

        part1 = vec[p1_start:gap_start]
        part2 = vec[gap_end:p2_end]
        ratio = len(part2) / max(1, len(part1))
        if not (0.55 <= ratio <= 1.85):
            continue

        env1 = _resampled_rms_envelope(part1, 32)
        env2 = _resampled_rms_envelope(part2, 32)
        env_sim = float(np.dot(env1, env2))
        mfcc_sim = _mfcc_cosine_similarity(part1, part2, sr)
        if env_sim >= 0.72 or (env_sim >= 0.55 and mfcc_sim >= 0.78):
            return min(len(vec), gap_start + int(0.03 * sr))

    return None


def _trim_duplicate_pass_if_needed(
    arr: np.ndarray,
    sr: int,
    norm_text: str,
    speed: float = 1.0,
) -> np.ndarray:
    wc = _count_spoken_words(norm_text)
    if wc > 5 or arr is None:
        return arr
    vec = np.atleast_1d(np.squeeze(np.asarray(arr, dtype=np.float32)))
    if vec.size < int(sr * 0.45):
        return vec
    split_pt = _find_duplicate_split_point(vec, sr, wc, speed=speed)
    if split_pt is not None and split_pt >= max(240, int(0.18 * sr)):
        emit_log(f"Anti-repeat trimmed duplicated tail at {split_pt / sr:.2f}s for {wc}-word cue: {norm_text}")
        return vec[:split_pt].astype(np.float32)
    return vec


def _validate_speech_audio(
    arr: np.ndarray,
    sr: int,
    norm_text: str,
    speed: float = 1.0,
) -> tuple[bool, str]:
    if arr is None or np.asarray(arr).size < 240:
        return False, "empty output"
    vec = np.atleast_1d(np.squeeze(np.asarray(arr, dtype=np.float32)))
    if not np.all(np.isfinite(vec)):
        return False, "non-finite NaN/Inf samples"
    peak = float(np.max(np.abs(vec)))
    if peak < 0.015:
        return False, f"near-silent peak={peak:.4f}"

    trimmed, _ = librosa.effects.trim(vec, top_db=50)
    if trimmed.size < 240:
        return False, "trimmed to silence"
    dur = trimmed.size / float(sr)
    active_rms = float(np.sqrt(np.mean(np.square(trimmed))))
    if active_rms < 0.004:
        return False, f"low active rms={active_rms:.4f}"

    wc = _count_spoken_words(norm_text)
    spd = max(0.8, float(speed or 1.0))
    min_dur = max(0.18, wc * 0.10 / spd)
    if dur < min_dur:
        return False, f"possible dropped word ({dur:.2f}s < {min_dur:.2f}s for {wc} words)"

    if wc <= 5:
        short_max_dur = (wc * 0.28 + 0.34) / max(0.85, min(spd, 1.35))
        if dur > short_max_dur:
            return False, f"short double-read suspected ({dur:.2f}s > {short_max_dur:.2f}s for {wc} words)"
        if _find_duplicate_split_point(trimmed, sr, wc, speed=spd) is not None:
            return False, f"duplicate repeated pass detected for {wc} words"
        bursts = _count_energy_bursts(trimmed, sr)
        if (wc <= 2 and bursts >= wc + 2) or (3 <= wc <= 5 and bursts >= wc + 3):
            return False, f"excessive bursts ({bursts} for {wc} words)"
    else:
        max_dur = max(5.0, wc * 0.95 + 2.2)
        if dur > max_dur:
            return False, f"hallucinated/too long ({dur:.2f}s > {max_dur:.2f}s for {wc} words)"
    return True, "ok"


def _prepare_clean_speech_array(raw_arr: np.ndarray, sr: int) -> tuple[np.ndarray, float]:
    arr = np.nan_to_num(
        np.atleast_1d(np.squeeze(raw_arr)).astype(np.float32),
        nan=0.0,
        posinf=0.0,
        neginf=0.0,
    )
    if arr.size >= 480:
        # Trim leading silence right to first voiced sample (0ms dead air),
        # keep 25ms tail release so final consonants/tones are never clipped.
        # Do NOT cut internal pauses so quiet 1-syllable words are never clipped.
        _, idx = librosa.effects.trim(arr, top_db=52)
        start_i = max(0, int(idx[0]))
        end_i = min(arr.size, int(idx[1]) + int(0.025 * sr))
        if end_i - start_i >= 240:
            arr = arr[start_i:end_i]
    if arr.size < 240:
        arr = np.pad(arr, (0, 240 - arr.size), mode="constant")
    return arr, len(arr) / float(sr)


def _schedule_and_postprocess_batch(
    raw_results: list[tuple[dict, np.ndarray]],
    sr: int,
    out_dir: str,
    max_speedup: float,
    base_speed: float,
    sync_mode: str = "voice_speedup",
    tts_engine: str = "omnivoice",
) -> dict[int, dict]:
    """
    Chronological Elastic Continuous Scheduler:
    - If previous voice ended early and left spare time (<= 2.2s gap), pulls the next segment earlier
      so dialogue flows naturally instead of unnecessarily speeding up lines & distorting voice timbre.
    - Uses formant-preserving rubberband only when extra spill still exceeds elastic window + soft spill,
      with gentle anti-distortion caps (<= 1.18x typical, <= 1.24x extreme).
    """
    if not raw_results:
        return {}

    MIN_BREATH_GAP = 0.045
    SCENE_BREAK_GAP = 2.20
    MAX_EARLY_PULL = 2.20
    SOFT_SPILL_ALLOWANCE = 0.0

    chrono = sorted(raw_results, key=lambda pair: (float(pair[0]["start"]), int(pair[0]["id"])))
    prepared = []
    for it, raw_arr in chrono:
        clean_arr, raw_dur = _prepare_clean_speech_array(raw_arr, sr)
        prepared.append((it, clean_arr, raw_dur))

    n = len(prepared)
    latest_avail_end = [0.0] * n
    for i in range(n - 1, -1, -1):
        it_i, _, raw_dur_i = prepared[i]
        s_i = float(it_i["start"])
        e_i = float(it_i["end"])
        if i == n - 1:
            next_s_ext = it_i.get("next_start")
            if next_s_ext is not None and float(next_s_ext) > s_i + 0.15:
                latest_avail_end[i] = max(e_i, float(next_s_ext) - 0.015)
            else:
                latest_avail_end[i] = max(e_i, s_i + raw_dur_i)
        else:
            it_next, _, _ = prepared[i + 1]
            s_next = float(it_next["start"])
            latest_avail_end[i] = max(s_i + 0.15, s_next - 0.015)

    scheduled_plans = []
    prev_voice_end = 0.0
    is_slowdown_mode = str(sync_mode or "voice_speedup").strip().lower() == "video_slowdown"
    eff_max_speed = min(max(1.0, float(max_speedup)), 2.20)

    for i, (it, clean_arr, raw_dur) in enumerate(prepared):
        seg_id = int(it["id"])
        s_i = max(0.0, float(it["start"]))
        e_i = max(s_i + 0.15, float(it["end"]))
        avail_end = latest_avail_end[i]

        if is_slowdown_mode:
            # Option 2 (Video Slowdown): keep voice at 1.0x natural speed at exact subtitle start
            voice_start = s_i
            pulled_by = 0.0
            applied_factor = 1.0
            elastic_window = max(0.15, raw_dur + 0.05)
        else:
            # Option 1 (Voice Speedup + Elastic Pull-Forward):
            # If previous segment left spare time, pull this segment earlier so dialogue flows
            # continuously and avoids unnecessary speedup/distortion.
            base_window = max(0.15, avail_end - s_i)
            prev_end_ref = (
                prev_voice_end
                if i > 0
                else (float(it["prev_voice_end"]) if it.get("prev_voice_end") is not None else 0.0)
            )
            pulled_by = 0.0
            voice_start = s_i
            if raw_dur > base_window:
                overflow = raw_dur - base_window
                earliest_start = max(0.0, prev_end_ref + MIN_BREATH_GAP)
                spare_before = max(0.0, s_i - earliest_start)
                pulled_by = min(spare_before, overflow, MAX_EARLY_PULL)
                voice_start = max(0.0, s_i - pulled_by)

            elastic_window = max(0.15, avail_end - voice_start)
            native_spd = float(it.get("native_speed", 1.0))
            applied_factor = 1.0
            if tts_engine in ("f5_tts", "vieneu_tts"):
                if raw_dur > elastic_window and elastic_window > 0.15:
                    needed = raw_dur / elastic_window
                    if needed > 1.02:
                        applied_factor = min(needed, max(eff_max_speed, 2.00))
                predicted_dur = min(elastic_window, raw_dur / applied_factor)
            else:
                # Native OmniVoice speed already rendered directly inside the model (no software stretch)
                applied_factor = native_spd
                predicted_dur = raw_dur
            prev_voice_end = voice_start + predicted_dur

        scheduled_plans.append((it, clean_arr, raw_dur, voice_start, pulled_by, applied_factor, elastic_window))

    def _finish_one(plan_tuple):
        it, clean_arr, raw_dur, voice_start, pulled_by, factor, elastic_win = plan_tuple
        seg_id = int(it["id"])
        s_i = float(it["start"])
        e_i = float(it["end"])
        target_dur = max(0.15, e_i - s_i)

        arr = clean_arr
        actual_factor = factor
        if tts_engine in ("f5_tts", "vieneu_tts") and not is_slowdown_mode and factor > 1.03:
            arr = _time_stretch_ffmpeg(arr, sr, factor, out_dir, seg_id)
        elif tts_engine not in ("f5_tts", "vieneu_tts"):
            actual_factor = float(it.get("native_speed", 1.0))

        arr = _normalize_loudness(arr, sr)
        final_dur = len(arr) / float(sr)
        wav_path = os.path.join(out_dir, f"line_{seg_id:04d}.wav")
        sf.write(wav_path, arr, sr, subtype="PCM_16")

        pull_note = f"KÉO SỚM -{pulled_by:.2f}s • " if pulled_by > 0.04 else ""
        spd_note = (
            f"TUA GỐC {actual_factor:.2f}x ({final_dur:.2f}s / khung {elastic_win:.2f}s)"
            if actual_factor > 1.02
            else f"TỰ NHIÊN ({final_dur:.2f}s / sub {target_dur:.2f}s)"
        )
        log_line = f"#{seg_id} [{s_i:.2f}s->{e_i:.2f}s @v={voice_start:.2f}s] | {pull_note}{spd_note} | {it['clean_text']}"
        return {
            "id": seg_id,
            "wav_path": wav_path,
            "raw_dur": round(raw_dur, 3),
            "final_dur": round(final_dur, 3),
            "target_dur": round(target_dur, 3),
            "applied_speedup": round(actual_factor, 3),
            "voice_start": round(voice_start, 3),
            "log": log_line,
        }

    results_by_id = {}
    workers = min(8, os.cpu_count() or 4)
    post_done = 0
    post_step = max(1, n // 6)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(_finish_one, plan): plan for plan in scheduled_plans}
        for fut in as_completed(futures):
            plan = futures[fut]
            it = plan[0]
            seg_id = int(it["id"])
            try:
                res = fut.result()
                results_by_id[res["id"]] = res
            except Exception as exc:
                emit_log(f"Warning: postprocess fallback on line #{seg_id}: {exc}")
                safe_arr = _normalize_loudness(plan[1], sr)
                wav_path = os.path.join(out_dir, f"line_{seg_id:04d}.wav")
                sf.write(wav_path, safe_arr, sr, subtype="PCM_16")
                dur = round(len(safe_arr) / float(sr), 3)
                results_by_id[seg_id] = {
                    "id": seg_id,
                    "wav_path": wav_path,
                    "raw_dur": dur,
                    "final_dur": dur,
                    "target_dur": round(max(0.15, float(it["end"]) - float(it["start"])), 3),
                    "applied_speedup": 1.0,
                    "voice_start": round(float(plan[3]), 3),
                    "log": f"#{seg_id} | FALLBACK ({dur:.2f}s) | {it['clean_text']}",
                }
            post_done += 1
            if post_done == n or post_done % post_step == 0:
                pct_post = 88 + round((post_done / n) * 9)
                emit_progress(
                    pct_post,
                    100,
                    f"Đang chuẩn hóa & kéo nối giọng {post_done}/{n} câu...",
                )

    return results_by_id


def _postprocess_segment(
    seg_id: int,
    start_sec: float,
    end_sec: float,
    text: str,
    raw_arr: np.ndarray,
    sr: int,
    out_dir: str,
    max_speedup: float,
    next_start_sec: float | None = None,
    base_speed: float = 1.0,
    prev_voice_end_sec: float | None = None,
    prev_sub_start_sec: float | None = None,
    prev_sub_end_sec: float | None = None,
) -> dict:
    item = {
        "id": seg_id,
        "start": start_sec,
        "end": end_sec,
        "next_start": next_start_sec,
        "prev_voice_end": prev_voice_end_sec,
        "prev_sub_start": prev_sub_start_sec,
        "prev_sub_end": prev_sub_end_sec,
        "clean_text": text,
    }
    res_map = _schedule_and_postprocess_batch([(item, raw_arr)], sr, out_dir, max_speedup, base_speed)
    return res_map[seg_id]


def _generate_chunk_safe(model, batch_items, vc_prompt, lang, base_speed: float, num_step: int):
    texts = [it["clean_text"] for it in batch_items]
    bsz = len(texts)
    langs = [lang] * bsz
    prompts = [vc_prompt] * bsz
    speeds = [float(it.get("native_speed", base_speed)) for it in batch_items]
    durations = [it.get("short_duration") for it in batch_items]

    def _run(sub_texts, sub_langs, sub_prompts, sub_speeds, sub_durs):
        gen_kwargs = dict(
            text=sub_texts,
            language=sub_langs,
            voice_clone_prompt=sub_prompts,
            speed=sub_speeds,
            num_step=int(num_step),
            pad_duration=0.0,
            fade_duration=0.01,
        )
        if any(d is not None for d in sub_durs):
            gen_kwargs["duration"] = sub_durs

        with torch.inference_mode():
            if torch.cuda.is_available():
                with torch.amp.autocast("cuda", dtype=torch.float16):
                    outs = model.generate(**gen_kwargs)
            else:
                outs = model.generate(**gen_kwargs)
        arrs = []
        for w in outs:
            a = (
                w.detach().cpu().float().numpy()
                if torch.is_tensor(w)
                else np.asarray(w, dtype=np.float32)
            )
            arrs.append(np.squeeze(a).astype(np.float32))
        del outs
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        return arrs

    try:
        return _run(texts, langs, prompts, speeds, durations)
    except torch.cuda.OutOfMemoryError:
        emit_log(f"CUDA OOM on batch_size={bsz}; retrying in sub-batches of 2...")
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        out_arrs = []
        sub_step = 2 if bsz > 2 else 1
        for i in range(0, bsz, sub_step):
            try:
                out_arrs.extend(
                    _run(
                        texts[i : i + sub_step],
                        langs[i : i + sub_step],
                        prompts[i : i + sub_step],
                        speeds[i : i + sub_step],
                        durations[i : i + sub_step],
                    )
                )
            except torch.cuda.OutOfMemoryError:
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                for j in range(i, min(i + sub_step, bsz)):
                    out_arrs.extend(_run([texts[j]], [langs[j]], [prompts[j]], [speeds[j]], [durations[j]]))
        return out_arrs


def _pack_length_similar_batches(sorted_items: list[dict], max_batch_size: int) -> list[list[dict]]:
    batches = []
    cur = []
    max_len = 0
    for it in sorted_items:
        # Isolate 1-5 word cues into solo batches so padding never triggers duplicate speech.
        if _count_spoken_words(it["clean_text"]) <= 5:
            if cur:
                batches.append(cur)
                cur = []
                max_len = 0
            batches.append([it])
            continue
        cur_len = len(it["clean_text"])
        if not cur:
            cur = [it]
            max_len = cur_len
        elif len(cur) < max_batch_size and max_len <= cur_len * 1.38 + 12:
            cur.append(it)
        else:
            batches.append(cur)
            cur = [it]
            max_len = cur_len
    if cur:
        batches.append(cur)
    return batches


def _ensure_f5_tts_locked():
    global _f5_model
    if _f5_model is not None:
        return _f5_model
    from f5_tts.api import F5TTS
    from huggingface_hub import hf_hub_download

    emit_log("Downloading/loading F5-TTS Vietnamese (hynt/F5-TTS-Vietnamese-ViVoice)...")
    ckpt_path = hf_hub_download(repo_id="hynt/F5-TTS-Vietnamese-ViVoice", filename="model_last.pt")
    vocab_path = hf_hub_download(repo_id="hynt/F5-TTS-Vietnamese-ViVoice", filename="config.json")
    _f5_model = F5TTS(model="F5TTS_Base", ckpt_file=ckpt_path, vocab_file=vocab_path)
    return _f5_model


def _get_f5_preprocessed_ref(abs_ref: str, ref_text: str) -> tuple[str, str, float]:
    global _f5_ref_cache
    import f5_tts.infer.utils_infer as _f5_ui

    mtime = os.path.getmtime(abs_ref)
    key = (abs_ref, mtime, ref_text or "")
    cached_key, proc_file, proc_txt, proc_dur = _f5_ref_cache
    if cached_key == key and proc_file and os.path.isfile(proc_file):
        return proc_file, proc_txt, proc_dur

    proc_file, proc_txt = _f5_ui.preprocess_ref_audio_text(abs_ref, ref_text or "", show_info=lambda *_a, **_k: None)
    if getattr(_f5_ui, "asr_pipe", None) is not None:
        _f5_ui.asr_pipe = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    info = sf.info(proc_file)
    proc_dur = float(info.frames) / max(1.0, float(info.samplerate))
    _f5_ref_cache = (key, proc_file, proc_txt, proc_dur)
    return proc_file, proc_txt, proc_dur


def _generate_f5_tts_batch(
    items: list[dict],
    ref_audio_path: str,
    ref_text: str,
    base_speed: float,
) -> tuple[list[tuple[dict, np.ndarray]], int]:
    from f5_tts.infer.utils_infer import infer_process
    from f5_tts.model.utils import seed_everything

    sr = TARGET_SR
    abs_ref = os.path.abspath(ref_audio_path) if ref_audio_path else ""
    if not abs_ref or not os.path.isfile(abs_ref):
        raise FileNotFoundError(f"Reference audio not found: {ref_audio_path}")

    with _model_lock:
        f5 = _ensure_f5_tts_locked()
        proc_ref_file, proc_ref_text, proc_ref_dur = _get_f5_preprocessed_ref(abs_ref, ref_text)
        raw_results = []
        total = len(items)
        for idx, it in enumerate(items, start=1):
            wc = _count_spoken_words(it["clean_text"])
            is_short = wc <= 5
            base_short_dur = _compute_short_target_duration(wc, speed=base_speed) if is_short else None

            def _run_f5(fix_d: float | None, seed_val: int) -> np.ndarray:
                seed_everything(seed_val)
                wav, out_sr, _ = infer_process(
                    proc_ref_file,
                    proc_ref_text,
                    it["clean_text"],
                    f5.ema_model,
                    f5.vocoder,
                    f5.mel_spec_type,
                    show_info=lambda *_a, **_k: None,
                    progress=None,
                    cross_fade_duration=0.0 if is_short else 0.15,
                    speed=float(base_speed),
                    fix_duration=fix_d,
                    device=f5.device,
                )
                a = np.nan_to_num(np.atleast_1d(np.squeeze(np.asarray(wav, dtype=np.float32))))
                if int(out_sr) != sr and a.size >= 16:
                    a = librosa.resample(a, orig_sr=int(out_sr), target_sr=sr).astype(np.float32)
                return a

            fix_d0 = (proc_ref_dur + base_short_dur) if is_short else None
            arr = _run_f5(fix_d0, 1024 + idx)
            ok, reason = _validate_speech_audio(arr, sr, it["clean_text"], speed=base_speed)
            if not ok:
                emit_log(f"F5-TTS anti-repeat retry #{it['id']} ({reason})...")
                best_arr = arr
                factors = [0.85, 0.75] if is_short else [1.0]
                for att, fac in enumerate(factors, start=1):
                    cand_fix = (proc_ref_dur + max(0.28, base_short_dur * fac)) if is_short else None
                    try:
                        cand = _run_f5(cand_fix, 4096 + idx * 17 + att)
                        cand_ok, _ = _validate_speech_audio(cand, sr, it["clean_text"], speed=base_speed)
                        if cand_ok:
                            best_arr = cand
                            emit_log(f"F5-TTS recovered #{it['id']} cleanly on attempt {att}.")
                            break
                        if is_short and len(cand) < len(best_arr) and float(np.max(np.abs(cand))) >= 0.02:
                            best_arr = cand
                    except Exception as rex:
                        emit_log(f"F5-TTS retry {att} error on #{it['id']}: {rex}")
                arr = best_arr

            arr = _trim_duplicate_pass_if_needed(arr, sr, it["clean_text"], speed=base_speed)
            raw_results.append((it, arr))
            if idx == total or idx % 3 == 0:
                pct = 15 + int((idx / max(1, total)) * 70)
                emit_progress(pct, 100, f"F5-TTS Tiếng Việt: {idx}/{total} câu...")
    return raw_results, sr


def _ensure_vieneu_tts_locked():
    global _vieneu_model
    if _vieneu_model is not None:
        return _vieneu_model
    from vieneu import Vieneu

    emit_log("Downloading/loading VieNeu-TTS v3 Turbo (Vietnamese voice cloning)...")
    _vieneu_model = Vieneu(mode="v3turbo", device="auto", dtype="auto", backend="auto", babble_retries=3)
    if getattr(_vieneu_model, "engine", None) is not None and hasattr(_vieneu_model.engine, "babble_retries"):
        _vieneu_model.engine.babble_retries = 3
    return _vieneu_model


def _generate_vieneu_tts_batch(
    items: list[dict],
    ref_audio_path: str,
    ref_text: str,
    base_speed: float,
) -> tuple[list[tuple[dict, np.ndarray]], int]:
    sr = TARGET_SR
    abs_ref = os.path.abspath(ref_audio_path) if ref_audio_path else ""
    if not abs_ref or not os.path.isfile(abs_ref):
        raise FileNotFoundError(f"Reference audio not found: {ref_audio_path}")

    with _model_lock:
        tts = _ensure_vieneu_tts_locked()
        out_sr = int(getattr(tts, "sample_rate", 48000) or 48000)

        def _run_vieneu(txt: str, **kw) -> np.ndarray:
            wav = tts.infer(text=txt, ref_audio=abs_ref, denoise=True, **kw)
            a = np.nan_to_num(np.atleast_1d(np.squeeze(np.asarray(wav, dtype=np.float32))))
            if out_sr != sr and a.size >= 16:
                a = librosa.resample(a, orig_sr=out_sr, target_sr=sr).astype(np.float32)
            return a

        raw_results = []
        total = len(items)
        for idx, it in enumerate(items, start=1):
            wc = _count_spoken_words(it["clean_text"])
            if wc <= 5:
                short_max_frames = min(300, max(8, int(round((wc * 0.25 + 0.26) * 12.5))))
                arr = _run_vieneu(
                    it["clean_text"],
                    temperature=0.55,
                    top_k=15,
                    top_p=0.85,
                    repetition_penalty=1.35,
                    max_new_frames=short_max_frames,
                    batch_size=1,
                )
                ok, reason = _validate_speech_audio(arr, sr, it["clean_text"], speed=base_speed)
                if not ok:
                    emit_log(f"VieNeu anti-repeat retry #{it['id']} ({reason})...")
                    best_arr = arr
                    for att, fac in enumerate([0.85, 0.72], start=1):
                        cand_frames = max(7, int(round(short_max_frames * fac)))
                        try:
                            cand = _run_vieneu(
                                it["clean_text"],
                                temperature=0.45,
                                top_k=12,
                                top_p=0.82,
                                repetition_penalty=1.45,
                                max_new_frames=cand_frames,
                                batch_size=1,
                            )
                            cand_ok, _ = _validate_speech_audio(cand, sr, it["clean_text"], speed=base_speed)
                            if cand_ok:
                                best_arr = cand
                                emit_log(f"VieNeu recovered #{it['id']} cleanly on attempt {att}.")
                                break
                            if len(cand) < len(best_arr) and float(np.max(np.abs(cand))) >= 0.02:
                                best_arr = cand
                        except Exception as rex:
                            emit_log(f"VieNeu retry {att} error on #{it['id']}: {rex}")
                    arr = best_arr
                arr = _trim_duplicate_pass_if_needed(arr, sr, it["clean_text"], speed=base_speed)
            else:
                arr = _run_vieneu(it["clean_text"])
                ok, reason = _validate_speech_audio(arr, sr, it["clean_text"], speed=base_speed)
                if not ok and ("empty" in reason or "silent" in reason or "dropped" in reason):
                    emit_log(f"VieNeu anti-drop retry #{it['id']} ({reason})...")
                    try:
                        cand = _run_vieneu(it["clean_text"], temperature=0.65)
                        cand_ok, _ = _validate_speech_audio(cand, sr, it["clean_text"], speed=base_speed)
                        if cand_ok or float(np.max(np.abs(cand))) > float(np.max(np.abs(arr))):
                            arr = cand
                    except Exception:
                        pass

            raw_results.append((it, arr))
            if idx == total or idx % 3 == 0:
                pct = 15 + int((idx / max(1, total)) * 70)
                emit_progress(pct, 100, f"VieNeu-TTS: {idx}/{total} câu...")
    return raw_results, sr


def handle_render_batch(payload: dict) -> dict:
    t_start = time.time()
    ref_audio_path = payload["ref_audio_path"]
    ref_text = payload.get("ref_text", "")
    lang_raw = (payload.get("language") or "vi").strip()
    lang = None if lang_raw.lower() in ("", "auto", "none") else lang_raw
    out_dir = payload["out_dir"]
    os.makedirs(out_dir, exist_ok=True)

    base_speed = float(payload.get("base_speed", 1.0))
    max_speedup = float(payload.get("max_speedup", 1.30))
    sync_mode = str(payload.get("sync_mode", "voice_speedup")).strip().lower()
    tts_engine = str(payload.get("tts_engine", "omnivoice")).strip().lower()
    num_step = max(16, int(payload.get("num_step", 16)))
    batch_size = max(1, min(4, int(payload.get("batch_size", 4))))
    model_id = payload.get("model_id", "k2-fsa/OmniVoice")

    raw_segments = payload.get("segments", [])
    valid_items = []
    for seg in raw_segments:
        cleaned = _clean_text(seg.get("text", ""), lang=lang, tts_engine=tts_engine)
        if not cleaned:
            continue
        start_val = float(seg["start"])
        end_val = float(seg["end"])
        next_start_val = seg.get("next_start")
        prev_voice_end_val = seg.get("prev_voice_end")
        prev_sub_start_val = seg.get("prev_sub_start")
        prev_sub_end_val = seg.get("prev_sub_end")
        valid_items.append(
            {
                "id": int(seg["id"]),
                "start": start_val,
                "end": end_val,
                "next_start": float(next_start_val) if next_start_val is not None else None,
                "prev_voice_end": float(prev_voice_end_val) if prev_voice_end_val is not None else None,
                "prev_sub_start": float(prev_sub_start_val) if prev_sub_start_val is not None else None,
                "prev_sub_end": float(prev_sub_end_val) if prev_sub_end_val is not None else None,
                "clean_text": cleaned,
            }
        )

    if not valid_items:
        return {"ok": True, "results": [], "elapsed_sec": 0.0}

    total = len(valid_items)
    if tts_engine == "f5_tts":
        emit_progress(10, 100, "Đang nạp F5-TTS Tiếng Việt (clone giọng mẫu)...")
        raw_results, sr = _generate_f5_tts_batch(valid_items, ref_audio_path, ref_text, base_speed)
    elif tts_engine == "vieneu_tts":
        emit_progress(10, 100, "Đang nạp VieNeu-TTS v3 Turbo (clone giọng Việt)...")
        raw_results, sr = _generate_vieneu_tts_batch(valid_items, ref_audio_path, ref_text, base_speed)
    else:
        sorted_items = sorted(valid_items, key=lambda x: len(x["clean_text"]), reverse=True)
        batches = _pack_length_similar_batches(sorted_items, batch_size)

        with _model_lock:
            emit_progress(10, 100, "Đang nạp OmniVoice FP16 & mã hóa giọng mẫu...")
        model = ensure_model_loaded_locked(model_id)
        vc_prompt = get_voice_clone_prompt_locked(model, ref_audio_path, ref_text)
        sr = int(getattr(model, "sampling_rate", TARGET_SR) or TARGET_SR)

        tok_cfg = getattr(getattr(model, "audio_tokenizer", None), "config", None)
        frame_rate = float(getattr(tok_cfg, "frame_rate", 25.0) or 25.0)
        eff_max_speed = min(max(1.0, float(max_speedup)), 1.32)
        is_slowdown_mode = sync_mode == "video_slowdown"
        ref_txt_str = getattr(vc_prompt, "ref_text", "") or ""
        ref_tok_len = int(vc_prompt.ref_audio_tokens.shape[-1]) if hasattr(vc_prompt, "ref_audio_tokens") else 0

        chrono_items = sorted(valid_items, key=lambda x: (float(x["start"]), int(x["id"])))
        prev_est_end = 0.0
        for idx_c, it in enumerate(chrono_items):
            s_i = max(0.0, float(it["start"]))
            e_i = max(s_i + 0.15, float(it["end"]))
            nxt_s = (
                float(chrono_items[idx_c + 1]["start"])
                if idx_c + 1 < len(chrono_items)
                else (float(it["next_start"]) if it.get("next_start") is not None else e_i)
            )
            base_win = max(0.25, max(e_i, nxt_s) - s_i - 0.02)
            wc_c = _count_spoken_words(it["clean_text"])
            is_short_cue = wc_c <= 5

            est_lin = None
            if getattr(model, "duration_estimator", None) is not None and ref_tok_len > 0:
                try:
                    est_lin = (
                        float(
                            model.duration_estimator.estimate_duration(
                                it["clean_text"],
                                ref_txt_str,
                                ref_tok_len,
                                low_threshold=None if is_short_cue else 50,
                            )
                        )
                        / frame_rate
                    )
                except TypeError:
                    try:
                        est_lin = (
                            float(
                                model.duration_estimator.estimate_duration(
                                    it["clean_text"], ref_txt_str, ref_tok_len
                                )
                            )
                            / frame_rate
                        )
                    except Exception:
                        est_lin = None
                except Exception:
                    est_lin = None

            if is_slowdown_mode:
                it["avail_win"] = base_win
                it["native_speed"] = float(base_speed)
                it["short_duration"] = (
                    _compute_short_target_duration(wc_c, speed=base_speed, linear_est=est_lin)
                    if is_short_cue
                    else None
                )
                continue

            if is_short_cue:
                short_dur = _compute_short_target_duration(wc_c, speed=base_speed, linear_est=est_lin)
                spare_before = max(0.0, s_i - (prev_est_end + 0.045)) if idx_c > 0 else 0.0
                pull_est = min(spare_before, max(0.0, short_dur - base_win), 2.2)
                elastic_est_win = base_win + pull_est
                it["avail_win"] = elastic_est_win
                if elastic_est_win >= 0.32 and short_dur > elastic_est_win:
                    short_dur = round(max(0.30, min(short_dur, elastic_est_win * 0.96)), 3)
                it["short_duration"] = short_dur
                it["native_speed"] = float(base_speed)
                prev_est_end = max(0.0, s_i - pull_est) + short_dur
                continue

            it["short_duration"] = None
            est_dur = est_lin if (est_lin is not None and est_lin > 0.1) else max(0.35, wc_c / 4.0)

            spare_before = max(0.0, s_i - (prev_est_end + 0.045)) if idx_c > 0 else 0.0
            pull_est = min(spare_before, max(0.0, est_dur - base_win), 2.2)
            elastic_est_win = base_win + pull_est
            it["avail_win"] = elastic_est_win

            if est_dur > elastic_est_win * 1.03:
                it["native_speed"] = round(
                    min(eff_max_speed, max(float(base_speed), est_dur / elastic_est_win)), 3
                )
            else:
                it["native_speed"] = float(base_speed)

            prev_est_end = max(0.0, s_i - pull_est) + (est_dur / max(0.5, it["native_speed"]))

        raw_results = []
        done_infer = 0
        total_batches = max(1, len(batches))
        for batch_idx, batch_items in enumerate(batches, start=1):
            pct_start = 14 + round((done_infer / total) * 72)
            emit_progress(
                pct_start,
                100,
                f"OmniVoice FP16: đang đọc batch {batch_idx}/{total_batches} ({done_infer + 1}..{min(total, done_infer + len(batch_items))}/{total} câu)...",
            )
            try:
                batch_arrs = _generate_chunk_safe(
                    model, batch_items, vc_prompt, lang, base_speed, num_step
                )
            except Exception as exc:
                emit_log(f"Batch generate error ({exc}); retrying items solo...")
                batch_arrs = []
                for it in batch_items:
                    try:
                        batch_arrs.extend(
                            _generate_chunk_safe(model, [it], vc_prompt, lang, it.get("native_speed", base_speed), num_step + 4)
                        )
                    except Exception:
                        batch_arrs.append(np.zeros(int(sr * 0.25), dtype=np.float32))

            for it, arr in zip(batch_items, batch_arrs):
                cur_spd = float(it.get("native_speed", base_speed))
                wc_i = _count_spoken_words(it["clean_text"])
                ok, reason = _validate_speech_audio(arr, sr, it["clean_text"], speed=cur_spd)
                if not ok:
                    emit_log(
                        f"Anti-drop/repeat retry for #{it['id']} ({reason}): re-rendering solo..."
                    )
                    best_arr = arr
                    is_repeat_flag = (
                        "double-read" in reason or "duplicate" in reason or "bursts" in reason
                    )
                    retry_specs = (
                        [
                            (min(32, num_step + 6), cur_spd, 0.86),
                            (min(32, num_step + 6), cur_spd, 0.76),
                        ]
                        if (wc_i <= 5 and is_repeat_flag and it.get("short_duration") is not None)
                        else [
                            (min(40, num_step + 8), max(0.95, cur_spd * 0.90), 1.0),
                            (min(40, num_step + 10), 1.0, 1.0),
                        ]
                    )
                    for attempt, (step_try, spd_try, dur_scale) in enumerate(retry_specs, start=1):
                        try:
                            it_try = dict(it)
                            it_try["native_speed"] = spd_try
                            if it.get("short_duration") is not None and dur_scale != 1.0:
                                min_s_dur = max(0.28, wc_i * 0.16)
                                it_try["short_duration"] = round(
                                    max(min_s_dur, float(it["short_duration"]) * dur_scale), 3
                                )
                            retry_arrs = _generate_chunk_safe(
                                model, [it_try], vc_prompt, lang, spd_try, step_try
                            )
                            cand = retry_arrs[0]
                            cand_ok, cand_reason = _validate_speech_audio(
                                cand, sr, it["clean_text"], speed=spd_try
                            )
                            if cand_ok:
                                best_arr = cand
                                it["native_speed"] = spd_try
                                emit_log(f"Anti-drop/repeat recovered #{it['id']} on attempt {attempt}.")
                                break
                            if is_repeat_flag and wc_i <= 5:
                                if len(cand) < len(best_arr) and float(np.max(np.abs(np.nan_to_num(cand)))) >= 0.02:
                                    best_arr = cand
                            elif np.max(np.abs(np.nan_to_num(cand))) > np.max(np.abs(np.nan_to_num(best_arr))):
                                best_arr = cand
                            emit_log(
                                f"Retry attempt {attempt} on #{it['id']} still flagged ({cand_reason})."
                            )
                        except Exception as rex:
                            emit_log(f"Retry attempt {attempt} error on #{it['id']}: {rex}")
                    arr = best_arr

                arr = _trim_duplicate_pass_if_needed(arr, sr, it["clean_text"], speed=cur_spd)

                # Native speed-fit pass inside OmniVoice if active speech still overflows avail_win
                if not is_slowdown_mode and it.get("short_duration") is None:
                    _, active_dur = _prepare_clean_speech_array(arr, sr)
                    avail_w = float(it.get("avail_win", 2.0))
                    cur_s = float(it.get("native_speed", base_speed))
                    if active_dur > avail_w * 1.08 and cur_s < eff_max_speed - 0.03:
                        retry_spd = round(min(eff_max_speed, cur_s * (active_dur / avail_w)), 3)
                        try:
                            it_spd = dict(it)
                            it_spd["native_speed"] = retry_spd
                            spd_arrs = _generate_chunk_safe(model, [it_spd], vc_prompt, lang, retry_spd, num_step)
                            cand_s = spd_arrs[0]
                            cand_ok, _ = _validate_speech_audio(cand_s, sr, it["clean_text"], speed=retry_spd)
                            if cand_ok:
                                arr = cand_s
                                it["native_speed"] = retry_spd
                        except Exception:
                            pass

                raw_results.append((it, arr))
            done_infer += len(batch_items)
            pct_done = 14 + round((done_infer / total) * 72)
            emit_progress(
                pct_done,
                100,
                f"OmniVoice FP16 (batch={len(batch_items)}, steps={num_step}): {done_infer}/{total} câu",
            )

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    emit_progress(88, 100, "Đang lập lịch kéo nối giọng liên tục...")
    results_by_id = _schedule_and_postprocess_batch(
        raw_results, sr, out_dir, max_speedup, base_speed, sync_mode=sync_mode, tts_engine=tts_engine
    )

    ordered_results = [results_by_id[seg["id"]] for seg in valid_items if seg["id"] in results_by_id]
    elapsed = round(time.time() - t_start, 2)
    emit_log(f"Batch render complete: {len(ordered_results)}/{total} lines in {elapsed:.2f}s")
    return {"ok": True, "results": ordered_results, "elapsed_sec": elapsed}


def handle_render_single(payload: dict) -> dict:
    seg = payload["segment"]
    batch_payload = {
        "ref_audio_path": payload["ref_audio_path"],
        "ref_text": payload.get("ref_text", ""),
        "language": payload.get("language", "vi"),
        "out_dir": payload["out_dir"],
        "base_speed": payload.get("base_speed", 1.0),
        "max_speedup": payload.get("max_speedup", 1.30),
        "sync_mode": payload.get("sync_mode", "voice_speedup"),
        "tts_engine": payload.get("tts_engine", "omnivoice"),
        "num_step": max(18, int(payload.get("num_step", 18))),
        "batch_size": 1,
        "model_id": payload.get("model_id", "k2-fsa/OmniVoice"),
        "segments": [seg],
    }
    resp = handle_render_batch(batch_payload)
    if not resp["results"]:
        raise ValueError("Empty text for single line render.")
    return {"ok": True, "result": resp["results"][0], "elapsed_sec": resp["elapsed_sec"]}


class SidecarHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        # Suppress default HTTP stderr noise; structured logs go via emit_log.
        return

    def _send_json(self, code: int, data: dict) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.close_connection = True
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        if self.path == "/health":
            alloc, resv = _vram_stats()
            self._send_json(
                200,
                {
                    "ok": True,
                    "model_loaded": _omni_model is not None,
                    "loaded_model_id": _loaded_model_id,
                    "cuda_available": torch.cuda.is_available(),
                    "vram_allocated_gb": alloc,
                    "vram_reserved_gb": resv,
                },
            )
            return
        self._send_json(404, {"ok": False, "error": f"Unknown route: {self.path}"})

    def do_POST(self):
        try:
            payload = self._read_json()
            if self.path == "/load":
                with _model_lock:
                    ensure_model_loaded_locked(payload.get("model_id", "k2-fsa/OmniVoice"))
                    alloc, resv = _vram_stats()
                self._send_json(
                    200,
                    {"ok": True, "model_loaded": True, "vram_allocated_gb": alloc, "vram_reserved_gb": resv},
                )
            elif self.path == "/unload":
                with _model_lock:
                    res = unload_model_locked()
                self._send_json(200, res)
            elif self.path == "/trim_ref":
                res = trim_reference_audio(
                    audio_path=payload["audio_path"],
                    out_dir=payload["out_dir"],
                    auto_trim=bool(payload.get("auto_trim", True)),
                    start_sec=float(payload.get("start_sec", 0.0)),
                    end_sec=float(payload.get("end_sec", 7.5)),
                )
                self._send_json(200, res)
            elif self.path == "/render_batch":
                res = handle_render_batch(payload)
                self._send_json(200, res)
            elif self.path == "/render_single":
                res = handle_render_single(payload)
                self._send_json(200, res)
            elif self.path == "/shutdown":
                with _model_lock:
                    unload_model_locked()
                self._send_json(200, {"ok": True, "shutting_down": True})
                if _server_instance is not None:
                    threading.Thread(target=_server_instance.shutdown, daemon=True).start()
            else:
                self._send_json(404, {"ok": False, "error": f"Unknown route: {self.path}"})
        except Exception as exc:
            tb = traceback.format_exc()
            emit_log(f"Error on {self.path}: {exc}\n{tb}")
            self._send_json(500, {"ok": False, "error": str(exc), "traceback": tb})


def main():
    global _server_instance
    parser = argparse.ArgumentParser(description="OmniVoice FP16 HTTP Sidecar")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18765)
    args = parser.parse_args()

    _server_instance = ThreadingHTTPServer((args.host, args.port), SidecarHandler)
    emit_log(f"OmniVoice Sidecar listening on http://{args.host}:{args.port} (lazy FP16 mode)")
    try:
        _server_instance.serve_forever()
    finally:
        with _model_lock:
            unload_model_locked()
        _server_instance.server_close()


if __name__ == "__main__":
    main()
