#!/usr/bin/env python3
r"""
YouTube & Bilibili Video Downloader Sidecar for CKH Studio.
Ported from D:\E\YTTOOL\Ytdl.py to run headlessly under Tauri.
"""

import argparse
import json
import os
from pathlib import Path
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

import yt_dlp
from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_DOWNLOAD_DIR = Path.home() / "Downloads" / "MediaStudio"


def emit_log(msg: str) -> None:
    print(f"[LOG] {msg}", flush=True)


def emit_progress(done: int, total: int, message: str) -> None:
    payload = json.dumps({"done": done, "total": total, "message": message}, ensure_ascii=False)
    print(f"[PROGRESS] {payload}", flush=True)


def extract_url(raw: str) -> str:
    txt = (raw or "").strip()
    m = re.search(r"https?://[^\s\"'<>]+", txt)
    if m:
        return m.group(0).rstrip(".,;!?)]}\"")
    return txt


def find_cookie_file(extra_dir: str = "", platform: str = ""):
    names = ["cookies.txt"]
    if platform == "BILIBILI":
        names.insert(0, "www.bilibili.com_cookies.txt")
    elif platform == "DOUYIN":
        names = ["douyin.com_cookies.txt", "www.douyin.com_cookies.txt", "cookies.txt"]
    else:
        names.extend(["www.bilibili.com_cookies.txt", "douyin.com_cookies.txt", "www.douyin.com_cookies.txt"])

    candidates = []
    if extra_dir:
        d = Path(extra_dir)
        for n in names:
            candidates.append(d / n)
    for folder in (BASE_DIR, BASE_DIR.parent, DEFAULT_DOWNLOAD_DIR, Path(r"D:\E\YTTOOL")):
        for n in names:
            candidates.append(folder / n)
    for p in candidates:
        if p.is_file():
            return p
    return None


def common_options(cookie_mode: str = "auto", url: str = "", ffmpeg_dir: str = "", out_dir: str = "") -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 30,
        "retries": 5,
        "fragment_retries": 5,
        "extractor_retries": 3,
        "concurrent_fragment_downloads": 4,
        "windowsfilenames": True,
    }
    low_url = (url or "").lower()
    plat = detect_platform(url)
    if plat == "BILIBILI":
        opts["http_headers"] = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            ),
            "Referer": "https://www.bilibili.com/",
        }
    elif plat == "DOUYIN":
        opts["http_headers"] = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            ),
            "Referer": "https://www.douyin.com/",
        }
    if cookie_mode == "auto":
        cookies = find_cookie_file(out_dir, plat)
        if cookies:
            opts["cookiefile"] = str(cookies)
    elif cookie_mode in ("chrome", "edge", "firefox"):
        opts["cookiesfrombrowser"] = (cookie_mode,)

    search_dirs = [Path(ffmpeg_dir)] if ffmpeg_dir else []
    search_dirs.extend([BASE_DIR, BASE_DIR.parent, Path(r"D:\E\YTTOOL"), Path(r"D:\E\YTTOOL\bin")])
    for folder in search_dirs:
        if folder and any((folder / name).is_file() for name in ("ffmpeg.exe", "ffmpeg")):
            opts["ffmpeg_location"] = str(folder)
            break
    return opts


def is_video_format(f: dict) -> bool:
    if not f.get("height") or f.get("has_drm"):
        return False
    vcodec = f.get("vcodec")
    acodec = f.get("acodec")
    if vcodec == "none":
        return False
    if vcodec is None and acodec not in (None, "none"):
        return False
    return True


def resolution_label(f: dict):
    h = int(f["height"])
    w = int(f.get("width") or 0)
    if not w:
        return f"{h}p", h

    long_side, short_side = max(w, h), min(w, h)
    tiers = (
        (4320, 7600, 4300),
        (2160, 3800, 2100),
        (1440, 2500, 1400),
        (1080, 1900, 1060),
        (720, 1260, 700),
        (480, 840, 460),
        (360, 630, 340),
        (240, 420, 230),
    )
    tier = short_side
    for p, min_long, min_short in tiers:
        if long_side >= min_long or short_side >= min_short:
            tier = p
            break
    if short_side == tier:
        return f"{tier}p", tier
    return f"{tier}p ({w}×{h})", tier


def video_formats(info: dict) -> list[dict]:
    grouped = {}
    for f in info.get("formats") or []:
        if not is_video_format(f):
            continue
        label, tier = resolution_label(f)
        fps = int(round(f.get("fps") or 30))
        entry = grouped.setdefault(label, {"label": label, "height": int(f["height"]), "tier": tier, "fps_set": set()})
        entry["fps_set"].add(fps)

    out = []
    for item in grouped.values():
        out.append({
            "label": item["label"],
            "height": item["height"],
            "tier": item["tier"],
            "fps_list": sorted(item["fps_set"], reverse=True),
        })
    out.sort(key=lambda x: (x["tier"], x["height"]), reverse=True)
    return out


def select_format(height: int, fps: int):
    def selector(ctx):
        formats = ctx.get("formats") or []
        videos = [
            f for f in formats
            if is_video_format(f)
            and int(f["height"]) == height
            and int(round(f.get("fps") or 30)) == fps
        ]
        if not videos:
            # Fallback to closest FPS for that height
            videos = [f for f in formats if is_video_format(f) and int(f["height"]) == height]
        if not videos:
            # Fallback to best video up to requested height
            videos = [f for f in formats if is_video_format(f)]
        audios = [
            f for f in formats
            if f.get("vcodec") in (None, "none")
            and f.get("acodec") not in (None, "none")
        ]
        for video in reversed(videos):
            is_combined = (
                video.get("acodec") not in (None, "none")
                or (video.get("vcodec") is None and video.get("acodec") is None)
            )
            if is_combined:
                yield video
                return
            if audios:
                audio = audios[-1]
                v_proto = video.get("protocol") or "https"
                a_proto = audio.get("protocol") or "https"
                yield {
                    "format_id": f"{video['format_id']}+{audio['format_id']}",
                    "ext": "mkv",
                    "requested_formats": [video, audio],
                    "protocol": f"{v_proto}+{a_proto}",
                }
                return
        raise yt_dlp.utils.DownloadError(
            "Không tìm thấy định dạng có âm thanh phù hợp. Hãy thử phân tích lại link."
        )

    return selector


class AACVideoPP(FFmpegPostProcessor):
    def run(self, info):
        source = Path(info["filepath"])
        target = source.with_suffix(".mp4")
        temporary = source.with_name(source.stem + ".aac-temp.mp4")
        emit_progress(92, 100, "Đang chuyển âm thanh AAC & đóng gói MP4...")
        try:
            self.run_ffmpeg(
                str(source),
                str(temporary),
                [
                    "-map", "0:v:0", "-map", "0:a:0?",
                    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                    "-movflags", "+faststart",
                ],
            )
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
        info["filepath"] = str(target)
        info["ext"] = "mp4"
        return ([str(source)] if source != target else []), info


def detect_platform(url: str) -> str:
    low = (url or "").lower()
    if "bilibili.com" in low or "b23.tv" in low:
        return "BILIBILI"
    if "douyin.com" in low or "iesdouyin.com" in low:
        return "DOUYIN"
    if "tiktok.com" in low:
        return "TIKTOK"
    if "youtube.com" in low or "youtu.be" in low:
        return "YOUTUBE"
    return "MEDIA"


def _run_ydl_with_cookie_fallback(url: str, cookie_mode: str, opts_fn):
    try:
        return opts_fn(cookie_mode)
    except Exception as first_exc:
        msg = str(first_exc).lower()
        if cookie_mode == "auto" and any(k in msg for k in ("cookie", "fresh cookies", "sign in", "login", "captcha", "403")):
            for browser in ("edge", "chrome", "firefox"):
                try:
                    emit_log(f"Thử lấy cookie từ {browser} cho {detect_platform(url)}...")
                    return opts_fn(browser)
                except Exception:
                    continue
        raise first_exc


def cmd_probe(args):
    clean_url = extract_url(args.url)
    emit_log(f"Đang phân tích link: {clean_url}")

    def _do(cm):
        opts = common_options(cm, clean_url, args.ffmpeg_dir, args.out_dir)
        with yt_dlp.YoutubeDL(opts) as ydl:
            return ydl.extract_info(clean_url, download=False)

    info = _run_ydl_with_cookie_fallback(clean_url, args.cookie_mode, _do)

    fmts = video_formats(info)
    result = {
        "ok": True,
        "title": info.get("title") or "Video",
        "uploader": info.get("uploader") or info.get("channel") or "",
        "duration_sec": float(info.get("duration") or 0.0),
        "platform": detect_platform(clean_url),
        "thumbnail": info.get("thumbnail") or "",
        "formats": fmts,
    }
    print(f"RESULT_JSON:{json.dumps(result, ensure_ascii=False)}", flush=True)


def cmd_download(args):
    clean_url = extract_url(args.url)
    out_dir = Path(args.out_dir) if args.out_dir else DEFAULT_DOWNLOAD_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    emit_progress(5, 100, "Đang kết nối tải video...")

    def hook(d):
        st = d.get("status")
        if st == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            pct = int(min(90, max(6, round((done / total) * 85) + 5))) if total > 0 else 25
            spd = d.get("_speed_str") or ""
            eta = d.get("_eta_str") or ""
            emit_progress(pct, 100, f"Đang tải video ({pct}%) {spd} ETA {eta}".strip())
        elif st == "finished":
            emit_progress(90, 100, "Tải xong luồng gốc, đang ghép/chuyển đổi...")

    def _do(cm):
        opts = common_options(cm, clean_url, args.ffmpeg_dir, str(out_dir))
        opts["outtmpl"] = str(out_dir / "%(title)s_[%(id)s]_%(height)sp_%(fps)sfps.%(ext)s")
        opts["format"] = select_format(args.height, args.fps)
        opts["progress_hooks"] = [hook]
        with yt_dlp.YoutubeDL(opts) as ydl:
            if args.output_mode == "mp4_aac":
                ydl.add_post_processor(AACVideoPP(ydl), when="post_process")
            info = ydl.extract_info(clean_url, download=True)
            req = info.get("requested_downloads") or []
            if req and req[0].get("filepath"):
                fp = req[0]["filepath"]
            else:
                fp = ydl.prepare_filename(info)
                if args.output_mode == "mp4_aac":
                    mp4_cand = str(Path(fp).with_suffix(".mp4"))
                    if os.path.isfile(mp4_cand):
                        fp = mp4_cand
            return fp, (info.get("title") or "Video")

    final_path, title = _run_ydl_with_cookie_fallback(clean_url, args.cookie_mode, _do)

    emit_progress(100, 100, "Tải video hoàn tất!")
    emit_log(f"Đã tải video: {final_path}")
    print(
        f"RESULT_JSON:{json.dumps({'ok': True, 'filepath': final_path, 'title': title}, ensure_ascii=False)}",
        flush=True,
    )


def main():
    parser = argparse.ArgumentParser(description="CKH Studio YouTube/Bilibili Downloader Sidecar")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe")
    p_probe.add_argument("--url", required=True)
    p_probe.add_argument("--cookie-mode", default="auto")
    p_probe.add_argument("--ffmpeg-dir", default="")
    p_probe.add_argument("--out-dir", default="")

    p_dl = sub.add_parser("download")
    p_dl.add_argument("--url", required=True)
    p_dl.add_argument("--out-dir", default="")
    p_dl.add_argument("--height", type=int, default=1080)
    p_dl.add_argument("--fps", type=int, default=60)
    p_dl.add_argument("--output-mode", default="mp4_aac")
    p_dl.add_argument("--cookie-mode", default="auto")
    p_dl.add_argument("--ffmpeg-dir", default="")

    args = parser.parse_args()
    try:
        if args.cmd == "probe":
            cmd_probe(args)
        elif args.cmd == "download":
            cmd_download(args)
    except Exception as exc:
        print(f"ERROR:{exc}", file=sys.stderr, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
