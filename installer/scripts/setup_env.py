#!/usr/bin/env python3
r"""
Trình kiểm tra & cài đặt môi trường AI thông minh cho AI Dubbing Studio (OpenCut Edition).
Tự động quét các bản Python / Conda / Venv, FFmpeg, PyTorch CUDA, Whisper (faster-whisper),
OmniVoice, Mel-Band RoFormer (audio-separator) và Demucs có sẵn trên máy:
thứ gì đã có sẽ BỎ QUA, chỉ cài phần còn thiếu và giữ nguyên PyTorch CUDA.
Cuối cùng lưu đường dẫn chuẩn vào %LOCALAPPDATA%\AIDubbingStudio\runtime_env.json.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

PROBE_SNIPPET = r"""
import importlib.util, json, os, sys
repo = sys.argv[1] if len(sys.argv) > 1 else ""
if repo and os.path.isdir(repo) and repo not in sys.path:
    sys.path.insert(0, repo)

def has(mod):
    try:
        return importlib.util.find_spec(mod) is not None
    except Exception:
        return False

torch_ok = has("torch")
cuda_ok = False
if torch_ok:
    try:
        import torch
        cuda_ok = bool(torch.cuda.is_available())
    except Exception:
        cuda_ok = False

is_env = (sys.prefix != getattr(sys, "base_prefix", sys.prefix)) or ("CONDA_PREFIX" in os.environ) or ("\\envs\\" in sys.prefix.lower())
print(json.dumps({
    "exe": sys.executable,
    "ver": [sys.version_info.major, sys.version_info.minor],
    "is_env": bool(is_env),
    "torch": torch_ok,
    "cuda": cuda_ok,
    "torchaudio": has("torchaudio"),
    "faster_whisper": has("faster_whisper"),
    "omnivoice": has("omnivoice"),
    "audio_separator": has("audio_separator"),
    "demucs": has("demucs"),
    "scipy": has("scipy"),
    "librosa": has("librosa"),
    "soundfile": has("soundfile"),
    "numpy": has("numpy"),
}))
"""


def local_app_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA", "").strip()
    root = Path(base) if base else Path.home() / "AppData" / "Local"
    return root / "AIDubbingStudio"


def has_nvidia_gpu() -> bool:
    try:
        res = subprocess.run(["nvidia-smi"], capture_output=True, text=True, timeout=8)
        return res.returncode == 0
    except Exception:
        return False


def find_ffmpeg_dir() -> str:
    local = os.environ.get("LOCALAPPDATA", "")
    candidates: list[Path] = []
    which_ff = shutil.which("ffmpeg")
    if which_ff:
        candidates.append(Path(which_ff))
    if local:
        candidates.append(Path(local) / "Microsoft" / "WinGet" / "Links" / "ffmpeg.exe")
        winget_pkgs = Path(local) / "Microsoft" / "WinGet" / "Packages"
        if winget_pkgs.is_dir():
            for match in glob.glob(str(winget_pkgs / "Gyan.FFmpeg*" / "**" / "bin" / "ffmpeg.exe"), recursive=True):
                candidates.append(Path(match))
    for fixed in (r"C:\ffmpeg\bin\ffmpeg.exe", r"D:\ffmpeg\bin\ffmpeg.exe"):
        candidates.append(Path(fixed))

    for exe in candidates:
        if exe.is_file() and exe.with_name("ffprobe.exe").is_file():
            return str(exe.parent.resolve())
    for exe in candidates:
        if exe.is_file():
            return str(exe.parent.resolve())
    return ""


def find_omnivoice_repo_dir() -> str:
    candidates = [
        os.environ.get("OMNIVOICE_REPO_DIR", "").strip(),
        r"C:\OmniVoice",
        r"D:\OmniVoice",
        r"D:\ommi_voice\OmniVoice",
        r"C:\ommi_voice\OmniVoice",
        str(Path.home() / "OmniVoice"),
        str(Path.home() / "ommi_voice" / "OmniVoice"),
    ]
    for cand in candidates:
        if not cand:
            continue
        p = Path(cand)
        if (p / "omnivoice" / "__init__.py").is_file():
            return str(p.resolve())
    return ""


def find_hf_cache_dir() -> str:
    env_hf = os.environ.get("HF_HOME", "").strip()
    if env_hf and Path(env_hf).is_dir():
        return str(Path(env_hf).resolve())
    for cand in (r"D:\huggingface_cache", str(Path.home() / ".cache" / "huggingface")):
        if Path(cand).is_dir():
            return str(Path(cand).resolve())
    default_hf = Path.home() / ".cache" / "huggingface"
    default_hf.mkdir(parents=True, exist_ok=True)
    return str(default_hf.resolve())


def collect_python_candidates(repo_dir: str) -> list[str]:
    raw: list[str] = []
    for key in ("DUBSTUDIO_PYTHON",):
        v = os.environ.get(key, "").strip()
        if v:
            raw.append(v)

    rt_cfg = local_app_dir() / "runtime_env.json"
    if rt_cfg.is_file():
        try:
            saved = json.loads(rt_cfg.read_text(encoding="utf-8"))
            if saved.get("python_bin"):
                raw.append(saved["python_bin"])
        except Exception:
            pass

    raw.append(str(local_app_dir() / "venv" / "Scripts" / "python.exe"))
    raw.append(sys.executable)

    try:
        out = subprocess.run(["py", "-0p"], capture_output=True, text=True, timeout=6)
        if out.returncode == 0:
            for line in out.stdout.splitlines():
                parts = line.strip().split()
                if parts and parts[-1].lower().endswith("python.exe"):
                    raw.append(parts[-1])
    except Exception:
        pass

    local = os.environ.get("LOCALAPPDATA", "")
    home = str(Path.home())
    patterns = [
        rf"{local}\Programs\Python\Python31*\python.exe" if local else "",
        r"C:\Python31*\python.exe",
        rf"{home}\miniconda3\python.exe",
        rf"{home}\miniconda3\envs\*\python.exe",
        rf"{home}\anaconda3\python.exe",
        rf"{home}\anaconda3\envs\*\python.exe",
        rf"{local}\miniconda3\envs\*\python.exe" if local else "",
    ]
    if repo_dir:
        rp = Path(repo_dir)
        raw.extend([
            str(rp / ".venv" / "Scripts" / "python.exe"),
            str(rp / "venv" / "Scripts" / "python.exe"),
            str(rp.parent / ".venv" / "Scripts" / "python.exe"),
            str(rp.parent / "venv" / "Scripts" / "python.exe"),
        ])

    for pat in patterns:
        if pat:
            raw.extend(glob.glob(pat))

    seen: set[str] = set()
    cleaned: list[str] = []
    for item in raw:
        if not item:
            continue
        p = Path(item)
        if not p.is_file():
            continue
        norm = str(p.resolve())
        low = norm.lower()
        if "windowsapps" in low:
            continue
        if low not in seen:
            seen.add(low)
            cleaned.append(norm)
    return cleaned


def probe_python(py_exe: str, repo_dir: str) -> dict | None:
    try:
        res = subprocess.run(
            [py_exe, "-c", PROBE_SNIPPET, repo_dir],
            capture_output=True,
            text=True,
            timeout=60,
        )
        if res.returncode != 0 or not res.stdout.strip():
            return None
        info = json.loads(res.stdout.strip().splitlines()[-1])
        major, minor = info.get("ver", [0, 0])
        if major != 3 or minor < 10 or minor > 13:
            return None
        return info
    except Exception:
        return None


def score_candidate(info: dict, nvidia_ok: bool) -> int:
    score = 0
    if info.get("omnivoice"):
        score += 120
    if info.get("faster_whisper"):
        score += 90
    if info.get("torch"):
        score += 70 if (info.get("cuda") or not nvidia_ok) else 30
    if info.get("audio_separator"):
        score += 40
    if info.get("torchaudio"):
        score += 20
    if info.get("demucs"):
        score += 15
    for dep in ("scipy", "librosa", "soundfile", "numpy"):
        if info.get(dep):
            score += 8
    if info.get("is_env"):
        score += 5
    ver = info.get("ver", [3, 0])
    if ver in ([3, 11], [3, 12]):
        score += 4
    return score


def run_pip(py_exe: str, args: list[str]) -> int:
    cmd = [py_exe, "-m", "pip", *args]
    print(f"  > {' '.join(cmd)}")
    proc = subprocess.run(cmd)
    return proc.returncode


def main() -> int:
    parser = argparse.ArgumentParser(description="AI Dubbing Studio conditional environment installer")
    parser.add_argument("--dry-run", action="store_true", help="Chi kiem tra va in bao cao, khong cai dat hay ghi file")
    args = parser.parse_args()

    print("=" * 68)
    print("  AI DUBBING STUDIO - KIỂM TRA & CÀI ĐẶT MÔI TRƯỜNG AI THÔNG MINH")
    print("=" * 68)

    nvidia_ok = has_nvidia_gpu()
    print(f"[GPU] NVIDIA CUDA Driver: {'CÓ' if nvidia_ok else 'KHÔNG (chế độ CPU)'}")

    ffmpeg_dir = find_ffmpeg_dir()
    if ffmpeg_dir:
        print(f"[ĐÃ CÓ SẴN] FFmpeg tại: {ffmpeg_dir} — Bỏ qua!")
    else:
        print("[CHƯA THẤY] FFmpeg trong PATH / WinGet — Hãy chạy qua 1_Cai_Moi_Truong_AI.bat để cài Gyan.FFmpeg.")

    repo_dir = find_omnivoice_repo_dir()
    if repo_dir:
        print(f"[ĐÃ CÓ SẴN] Thư mục mã nguồn OmniVoice: {repo_dir}")

    hf_home = find_hf_cache_dir()
    if hf_home:
        hub = Path(hf_home) / "hub"
        uvr = Path(hf_home) / "uvr_models"
        has_w_weights = hub.is_dir() and any("whisper" in p.name.lower() for p in hub.iterdir())
        has_o_weights = hub.is_dir() and any("omnivoice" in p.name.lower() for p in hub.iterdir())
        has_r_weights = uvr.is_dir() and any("roformer" in p.name.lower() for p in uvr.iterdir())
        print(
            f"[CACHE AI] {hf_home} "
            f"(Whisper: {'Có' if has_w_weights else 'Tải lần đầu'}, "
            f"OmniVoice: {'Có' if has_o_weights else 'Tải lần đầu'}, "
            f"RoFormer: {'Có' if has_r_weights else 'Tải lần đầu'})"
        )

    candidates = collect_python_candidates(repo_dir)
    if not candidates:
        print("[LỖI] Không tìm thấy Python 3.10–3.13 trên máy!")
        return 1

    probed: list[dict] = []
    for py in candidates:
        info = probe_python(py, repo_dir)
        if info:
            probed.append(info)

    if not probed:
        print("[LỖI] Không có bản Python 3.10–3.13 nào khả dụng.")
        return 1

    probed.sort(key=lambda d: score_candidate(d, nvidia_ok), reverse=True)
    best = probed[0]
    ver_str = f"{best['ver'][0]}.{best['ver'][1]}"
    print(f"\n[PYTHON ĐƯỢC CHỌN] {best['exe']} (Python {ver_str}, {'venv/conda' if best['is_env'] else 'system'})")

    need_torch = (not best["torch"]) or (not best["torchaudio"])
    need_whisper = not best["faster_whisper"]
    need_omnivoice = not best["omnivoice"]
    need_roformer = not best.get("audio_separator")
    need_demucs = not best.get("demucs")
    need_audio_libs = [pkg for pkg in ("numpy", "scipy", "soundfile", "librosa") if not best.get(pkg)]

    print("\n--- TỔNG HỢP KIỂM TRA THÀNH PHẦN ---")
    if not need_torch:
        cuda_note = "CUDA GPU" if best["cuda"] else "CPU"
        print(f"  [ĐÃ CÓ SẴN] PyTorch & Torchaudio ({cuda_note}) — Bỏ qua không cài lại!")
        if nvidia_ok and not best["cuda"]:
            print("  [LƯU Ý] Máy có GPU NVIDIA nhưng PyTorch hiện tại là bản CPU; giữ nguyên để tránh xung đột.")
    else:
        print("  [CẦN CÀI] PyTorch & Torchaudio")

    if not need_whisper:
        print("  [ĐÃ CÓ SẴN] Whisper (faster-whisper) — Bỏ qua không cài lại!")
    else:
        print("  [CẦN CÀI] faster-whisper")

    if not need_omnivoice:
        print("  [ĐÃ CÓ SẴN] OmniVoice — Bỏ qua không cài lại!")
    else:
        print("  [CẦN CÀI] omnivoice")

    if not need_roformer:
        print("  [ĐÃ CÓ SẴN] Mel-Band RoFormer (audio-separator) — Bỏ qua không cài lại!")
    else:
        print("  [CẦN CÀI] Mel-Band RoFormer (audio-separator CUDA-safe)")

    if not need_demucs:
        print("  [ĐÃ CÓ SẴN] Demucs v4 (htdemucs_ft dự phòng) — Bỏ qua không cài lại!")
    else:
        print("  [CẦN CÀI] demucs")

    if not need_audio_libs:
        print("  [ĐÃ CÓ SẴN] Thư viện Studio DSP (numpy, scipy, soundfile, librosa) — Bỏ qua!")
    else:
        print(f"  [CẦN CÀI] Thư viện audio bổ sung: {', '.join(need_audio_libs)}")

    nothing_missing = (
        (not need_torch)
        and (not need_whisper)
        and (not need_omnivoice)
        and (not need_roformer)
        and (not need_demucs)
        and (not need_audio_libs)
    )

    target_python = best["exe"]
    if not nothing_missing and not best["is_env"]:
        venv_dir = local_app_dir() / "venv"
        target_python = str(venv_dir / "Scripts" / "python.exe")

    if args.dry_run:
        missing_count = (
            (1 if need_torch else 0)
            + (1 if need_whisper else 0)
            + (1 if need_omnivoice else 0)
            + (1 if need_roformer else 0)
            + (1 if need_demucs else 0)
            + len(need_audio_libs)
        )
        print("\n[DRY-RUN] Chế độ kiểm tra hoàn tất — không tải/cài thêm gì.")
        print(f"[DRY-RUN] Số nhóm gói cần cài thêm: {missing_count}")
        print(f"[DRY-RUN] Target Python: {target_python}")
        return 0

    if not nothing_missing:
        if not best["is_env"]:
            venv_dir = local_app_dir() / "venv"
            venv_py = venv_dir / "Scripts" / "python.exe"
            if not venv_py.is_file():
                print(f"\n[TẠO VENV] Tạo môi trường riêng kế thừa gói sẵn (--system-site-packages) tại: {venv_dir}")
                subprocess.run([best["exe"], "-m", "venv", "--system-site-packages", str(venv_dir)], check=True)
            target_python = str(venv_py)

        run_pip(target_python, ["install", "--upgrade", "pip"])

        if need_torch:
            print("\n[ĐANG CÀI] PyTorch & Torchaudio...")
            if nvidia_ok:
                rc_torch = run_pip(
                    target_python,
                    ["install", "torch", "torchaudio", "--index-url", "https://download.pytorch.org/whl/cu128"],
                )
                if rc_torch != 0:
                    rc_torch = run_pip(
                        target_python,
                        ["install", "torch", "torchaudio", "--index-url", "https://download.pytorch.org/whl/cu124"],
                    )
            else:
                rc_torch = run_pip(target_python, ["install", "torch", "torchaudio"])
            if rc_torch != 0:
                print("[CẢNH BÁO] Lỗi cài PyTorch.")

        if need_audio_libs:
            print(f"\n[ĐANG CÀI] {', '.join(need_audio_libs)}...")
            run_pip(target_python, ["install", "--upgrade-strategy", "only-if-needed", *need_audio_libs])

        if need_whisper:
            print("\n[ĐANG CÀI] faster-whisper...")
            run_pip(target_python, ["install", "--upgrade-strategy", "only-if-needed", "faster-whisper"])

        if need_omnivoice:
            print("\n[ĐANG CÀI] omnivoice...")
            rc = run_pip(target_python, ["install", "--upgrade-strategy", "only-if-needed", "omnivoice"])
            if rc != 0:
                print("  -> Thử cài OmniVoice từ GitHub k2-fsa/OmniVoice...")
                run_pip(
                    target_python,
                    ["install", "--upgrade-strategy", "only-if-needed", "git+https://github.com/k2-fsa/OmniVoice.git"],
                )

        if need_demucs:
            print("\n[ĐANG CÀI] Demucs v4 (htdemucs_ft)...")
            run_pip(target_python, ["install", "--upgrade-strategy", "only-if-needed", "demucs"])

        if need_roformer:
            print("\n[ĐANG CÀI] Mel-Band RoFormer (audio-separator CUDA-safe)...")
            run_pip(
                target_python,
                [
                    "install",
                    "--upgrade-strategy",
                    "only-if-needed",
                    "ml_collections",
                    "absl-py",
                    "six",
                    "audioread",
                    "pydub",
                    "onnxruntime",
                    "huggingface-hub",
                    "requests",
                    "tqdm",
                ],
            )
            # Install audio-separator & rotary-embedding-torch with --no-deps so CUDA torch is NEVER overwritten!
            run_pip(
                target_python,
                [
                    "install",
                    "--no-deps",
                    "audio-separator",
                    "beartype==0.18.5",
                    "rotary-embedding-torch==0.6.5",
                    "samplerate==0.1.0",
                    "resampy",
                    "einops>=0.6.1",
                ],
            )
    else:
        print("\n[HOÀN HẢO] Máy bạn đã có đủ toàn bộ thư viện AI — Không cần tải thêm bất kỳ gói Python nào!")

    app_dir = local_app_dir()
    app_dir.mkdir(parents=True, exist_ok=True)
    cfg_path = app_dir / "runtime_env.json"
    cfg_data = {
        "python_bin": target_python,
        "omnivoice_repo_dir": repo_dir,
        "ffmpeg_dir": ffmpeg_dir,
        "hf_home": hf_home,
    }
    cfg_path.write_text(json.dumps(cfg_data, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n[ĐÃ LƯU CẤU HÌNH] {cfg_path}")
    print("Bạn đã sẵn sàng mở Bước 2 (2_Cai_Dat_AI_Dubbing_Studio_Setup.exe)!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
