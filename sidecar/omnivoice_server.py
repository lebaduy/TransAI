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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
import re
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
_server_instance = None


def emit_log(message: str) -> None:
    with _print_lock:
        print(f"[LOG] {message}", flush=True)


def emit_progress(done: int, total: int, message: str) -> None:
    payload = json.dumps({"done": done, "total": total, "message": message}, ensure_ascii=False)
    with _print_lock:
        print(f"[PROGRESS] {payload}", flush=True)


def _normalize_vi_tts(text: str) -> str:
    text = re.sub(r"(?i)(^|(?<=[\s\d]))(BDK|BTK)\b", " viên hạ gục", text)
    text = re.sub(r"\bADS\b", "mở ngắm", text, flags=re.IGNORECASE)
    text = re.sub(r"\bTTK\b", "thời gian hạ gục", text, flags=re.IGNORECASE)
    text = re.sub(r"\bRPM\b", "viên một phút", text, flags=re.IGNORECASE)
    text = re.sub(r"(^|[\s(\[\"'])\+(\d+)", r"\1cộng \2", text)
    text = re.sub(r"(^|[\s(\[\"'])\.(\d+)", r"\1chấm \2", text)
    text = re.sub(r"(\d+)\.(\d+)", r"\1 chấm \2", text)
    text = re.sub(r"(\d+),(\d+)", r"\1 phẩy \2", text)
    text = re.sub(r"(\d+)\s*%", r"\1 phần trăm", text)
    text = re.sub(r"(\d+)\s*[kK]\b", r"\1 nghìn", text)
    text = re.sub(r"(\d+)\s*ms\b", r"\1 mi li giây", text, flags=re.IGNORECASE)
    text = re.sub(r"(\d+)\s*m\b", r"\1 mét", text)
    return re.sub(r"\s+", " ", text).strip()


def _clean_text(text: str, lang: str | None = "vi") -> str:
    text = re.sub(r"<[^>]+>", "", text or "")
    text = re.sub(r"[\u200b-\u200f\ufeff]", "", text)
    text = (
        text.replace("“", '"')
        .replace("”", '"')
        .replace("’", "'")
        .replace("–", "-")
        .replace("—", "-")
    )
    cleaned = re.sub(r"\s+", " ", text).strip()
    if lang is None or lang.lower() in ("vi", "vie", "vietnamese"):
        cleaned = _normalize_vi_tts(cleaned)
    return cleaned


def _vram_stats() -> tuple[float, float]:
    if not torch.cuda.is_available():
        return 0.0, 0.0
    alloc = torch.cuda.memory_allocated() / (1024 ** 3)
    resv = torch.cuda.memory_reserved() / (1024 ** 3)
    return round(alloc, 3), round(resv, 3)


def unload_model_locked() -> dict:
    global _omni_model, _loaded_model_id, _prompt_cache_key, _prompt_cache_val
    if _omni_model is not None:
        if getattr(_omni_model, "_asr_pipe", None) is not None:
            _omni_model._asr_pipe = None
        del _omni_model
        _omni_model = None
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
    if not audio_path or not os.path.isfile(audio_path):
        raise FileNotFoundError(f"Audio file not found: {audio_path}")

    os.makedirs(out_dir, exist_ok=True)
    y_full, _ = librosa.load(audio_path, sr=TARGET_SR, mono=True)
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
    ref_clean = os.path.join(out_dir, "ref_clean.wav")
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


def _time_stretch_ffmpeg(arr: np.ndarray, sr: int, factor: float, out_dir: str, seg_id: int) -> np.ndarray:
    if factor <= 1.01:
        return arr

    tmp_in = os.path.join(out_dir, f"__tmp_in_{seg_id}.wav")
    tmp_out = os.path.join(out_dir, f"__tmp_out_{seg_id}.wav")
    try:
        sf.write(tmp_in, arr, sr, subtype="PCM_16")
        filters = []
        rem = float(factor)
        while rem > 2.0:
            filters.append("atempo=2.0")
            rem /= 2.0
        filters.append(f"atempo={rem:.4f}")

        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                tmp_in,
                "-filter:a",
                ",".join(filters),
                tmp_out,
            ],
            check=True,
            creationflags=CREATE_NO_WINDOW,
        )
        y_stretched, _ = sf.read(tmp_out, dtype="float32")
        return np.squeeze(y_stretched).astype(np.float32)
    finally:
        for tmp_p in (tmp_in, tmp_out):
            if os.path.exists(tmp_p):
                try:
                    os.remove(tmp_p)
                except OSError:
                    pass


def _postprocess_segment(
    seg_id: int,
    start_sec: float,
    end_sec: float,
    text: str,
    raw_arr: np.ndarray,
    sr: int,
    out_dir: str,
    max_speedup: float,
) -> dict:
    arr = np.atleast_1d(np.squeeze(raw_arr)).astype(np.float32)
    if arr.size >= 480:
        trimmed, _ = librosa.effects.trim(arr, top_db=35)
        if trimmed.size >= 240:
            arr = trimmed
    if arr.size < 240:
        arr = np.pad(arr, (0, 240 - arr.size), mode="constant")
    raw_dur = len(arr) / float(sr)
    target_dur = max(0.05, float(end_sec) - float(start_sec))

    applied_speedup = 1.0
    if raw_dur > target_dur and target_dur > 0.2 and max_speedup > 1.01:
        candidate = min(raw_dur / target_dur, float(max_speedup))
        if candidate > 1.01:
            try:
                arr = _time_stretch_ffmpeg(arr, sr, candidate, out_dir, seg_id)
                applied_speedup = candidate
            except Exception as exc:
                emit_log(f"Warning: atempo failed for line #{seg_id}, keeping raw audio: {exc}")

    final_dur = len(arr) / float(sr)
    wav_path = os.path.join(out_dir, f"line_{seg_id:04d}.wav")
    sf.write(wav_path, arr, sr, subtype="PCM_16")

    tag = (
        f"TUA {applied_speedup:.2f}x ({raw_dur:.2f}s -> {final_dur:.2f}s / {target_dur:.2f}s)"
        if applied_speedup > 1.01
        else f"GIỮ NGUYÊN ({final_dur:.2f}s / {target_dur:.2f}s)"
    )
    log_line = f"#{seg_id} [{start_sec:.2f}s->{end_sec:.2f}s] | {tag} | {text}"
    return {
        "id": seg_id,
        "wav_path": wav_path,
        "raw_dur": round(raw_dur, 3),
        "final_dur": round(final_dur, 3),
        "target_dur": round(target_dur, 3),
        "applied_speedup": round(applied_speedup, 3),
        "log": log_line,
    }


def _generate_chunk_safe(model, batch_items, vc_prompt, lang, base_speed: float, num_step: int):
    texts = [it["clean_text"] for it in batch_items]
    bsz = len(texts)
    langs = [lang] * bsz
    prompts = [vc_prompt] * bsz
    speeds = [float(base_speed)] * bsz

    def _run(sub_texts, sub_langs, sub_prompts, sub_speeds):
        with torch.inference_mode():
            if torch.cuda.is_available():
                with torch.amp.autocast("cuda", dtype=torch.float16):
                    outs = model.generate(
                        text=sub_texts,
                        language=sub_langs,
                        voice_clone_prompt=sub_prompts,
                        speed=sub_speeds,
                        num_step=int(num_step),
                    )
            else:
                outs = model.generate(
                    text=sub_texts,
                    language=sub_langs,
                    voice_clone_prompt=sub_prompts,
                    speed=sub_speeds,
                    num_step=int(num_step),
                )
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
        return _run(texts, langs, prompts, speeds)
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
                    )
                )
            except torch.cuda.OutOfMemoryError:
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                for j in range(i, min(i + sub_step, bsz)):
                    out_arrs.extend(_run([texts[j]], [langs[j]], [prompts[j]], [speeds[j]]))
        return out_arrs


def handle_render_batch(payload: dict) -> dict:
    t_start = time.time()
    ref_audio_path = payload["ref_audio_path"]
    ref_text = payload.get("ref_text", "")
    lang_raw = (payload.get("language") or "vi").strip()
    lang = None if lang_raw.lower() in ("", "auto", "none") else lang_raw
    out_dir = payload["out_dir"]
    os.makedirs(out_dir, exist_ok=True)

    base_speed = float(payload.get("base_speed", 1.0))
    max_speedup = float(payload.get("max_speedup", 1.35))
    num_step = int(payload.get("num_step", 10))
    batch_size = max(1, min(16, int(payload.get("batch_size", 8))))
    model_id = payload.get("model_id", "k2-fsa/OmniVoice")

    raw_segments = payload.get("segments", [])
    valid_items = []
    for seg in raw_segments:
        cleaned = _clean_text(seg.get("text", ""), lang=lang)
        if not cleaned:
            continue
        valid_items.append(
            {
                "id": int(seg["id"]),
                "start": float(seg["start"]),
                "end": float(seg["end"]),
                "clean_text": cleaned,
            }
        )

    if not valid_items:
        return {"ok": True, "results": [], "elapsed_sec": 0.0}

    # Sorted-Batch: group similar text lengths together descending to minimize padding waste.
    sorted_items = sorted(valid_items, key=lambda x: len(x["clean_text"]), reverse=True)
    total = len(sorted_items)

    with _model_lock:
        emit_progress(0, total, "Đang nạp OmniVoice FP16 & mã hóa giọng mẫu...")
        model = ensure_model_loaded_locked(model_id)
        vc_prompt = get_voice_clone_prompt_locked(model, ref_audio_path, ref_text)
        sr = int(getattr(model, "sampling_rate", TARGET_SR) or TARGET_SR)

        raw_results = []
        done_infer = 0
        for b_start in range(0, total, batch_size):
            batch_items = sorted_items[b_start : b_start + batch_size]
            batch_arrs = _generate_chunk_safe(
                model, batch_items, vc_prompt, lang, base_speed, num_step
            )
            for it, arr in zip(batch_items, batch_arrs):
                raw_results.append((it, arr))
            done_infer += len(batch_items)
            emit_progress(
                done_infer,
                total,
                f"OmniVoice FP16 (batch={len(batch_items)}, steps={num_step}): {done_infer}/{total} câu",
            )

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    emit_progress(total, total, "Đang chạy hậu xử lý FFmpeg atempo đa luồng...")
    workers = min(8, os.cpu_count() or 4)
    results_by_id = {}
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(
                _postprocess_segment,
                it["id"],
                it["start"],
                it["end"],
                it["clean_text"],
                arr,
                sr,
                out_dir,
                max_speedup,
            ): it["id"]
            for it, arr in raw_results
        }
        for fut in as_completed(futures):
            seg_id = futures[fut]
            try:
                res = fut.result()
                results_by_id[res["id"]] = res
            except Exception as exc:
                emit_log(f"Warning: postprocess error on line #{seg_id}: {exc}")

    ordered_results = [results_by_id[seg["id"]] for seg in valid_items if seg["id"] in results_by_id]
    elapsed = round(time.time() - t_start, 2)
    emit_log(f"Batch render complete: {len(ordered_results)} lines in {elapsed:.2f}s")
    return {"ok": True, "results": ordered_results, "elapsed_sec": elapsed}


def handle_render_single(payload: dict) -> dict:
    seg = payload["segment"]
    batch_payload = {
        "ref_audio_path": payload["ref_audio_path"],
        "ref_text": payload.get("ref_text", ""),
        "language": payload.get("language", "vi"),
        "out_dir": payload["out_dir"],
        "base_speed": payload.get("base_speed", 1.0),
        "max_speedup": payload.get("max_speedup", 1.35),
        "num_step": payload.get("num_step", 10),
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
