use crate::models::{configure_tokio_cmd_no_window, HardsubStyle, SrtSegment};
use anyhow::{anyhow, Context, Result};
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

pub fn format_srt_timestamp(sec: f64) -> String {
    let clamped = sec.max(0.0);
    let total_ms = (clamped * 1000.0).round() as u64;
    let ms = total_ms % 1000;
    let total_sec = total_ms / 1000;
    let s = total_sec % 60;
    let total_min = total_sec / 60;
    let m = total_min % 60;
    let h = total_min / 60;
    format!("{:02}:{:02}:{:02},{:03}", h, m, s, ms)
}

pub fn parse_srt_timestamp(raw: &str) -> Result<f64> {
    let clean = raw.trim().replace(',', ".");
    let parts: Vec<&str> = clean.split(':').collect();
    if parts.len() != 3 {
        return Err(anyhow!("Invalid SRT timestamp: {raw}"));
    }
    let h: f64 = parts[0].trim().parse()?;
    let m: f64 = parts[1].trim().parse()?;
    let s: f64 = parts[2].trim().parse()?;
    Ok(h * 3600.0 + m * 60.0 + s)
}

pub fn parse_srt_str(raw: &str) -> Vec<SrtSegment> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut segments = Vec::new();
    let mut next_id = 1usize;

    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        let Some(arrow_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let time_parts: Vec<&str> = lines[arrow_idx].split("-->").collect();
        if time_parts.len() != 2 {
            continue;
        }
        let Ok(start_sec) = parse_srt_timestamp(time_parts[0]) else {
            continue;
        };
        let end_token = time_parts[1].split_whitespace().next().unwrap_or("");
        let Ok(end_sec) = parse_srt_timestamp(end_token) else {
            continue;
        };
        if end_sec <= start_sec {
            continue;
        }

        let text = lines[arrow_idx + 1..].join(" ").trim().to_string();
        if text.is_empty() {
            continue;
        }

        let parsed_id = if arrow_idx > 0 {
            lines[0]
                .trim_start_matches('\u{feff}')
                .parse::<usize>()
                .unwrap_or(next_id)
        } else {
            next_id
        };

        segments.push(SrtSegment {
            id: parsed_id,
            start_sec: (start_sec * 1000.0).round() / 1000.0,
            end_sec: (end_sec * 1000.0).round() / 1000.0,
            original_text: text,
            translated_text: String::new(),
            wav_path: None,
            raw_dur: None,
            final_dur: None,
            applied_speedup: None,
            ..Default::default()
        });
        next_id = parsed_id + 1;
    }

    segments
}

pub fn segments_to_srt(segments: &[SrtSegment], use_translated: bool) -> String {
    let mut out = String::new();
    let mut out_idx = 1usize;
    for seg in segments {
        if seg.hide_sub {
            continue;
        }
        let text = if use_translated && !seg.translated_text.trim().is_empty() {
            seg.translated_text.trim()
        } else {
            seg.original_text.trim()
        };
        let single_line = text.replace(['\r', '\n'], " ");
        let clean = single_line.split_whitespace().collect::<Vec<_>>().join(" ");
        if clean.is_empty() {
            continue;
        }
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            out_idx,
            format_srt_timestamp(seg.start_sec),
            format_srt_timestamp(seg.end_sec),
            clean
        ));
        out_idx += 1;
    }
    out
}

fn is_cjk_char(c: char) -> bool {
    matches!(
        c,
        '\u{4E00}'..='\u{9FFF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{3040}'..='\u{30FF}'
            | '\u{AC00}'..='\u{D7AF}'
    )
}

pub fn is_tiny_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let has_cjk = trimmed.chars().any(is_cjk_char);
    if has_cjk && trimmed.split_whitespace().count() <= 1 {
        let cjk_or_alnum = trimmed
            .chars()
            .filter(|c| is_cjk_char(*c) || c.is_alphanumeric())
            .count();
        return cjk_or_alnum <= 4;
    }
    let word_count = trimmed
        .split_whitespace()
        .filter(|tok| tok.chars().any(|c| c.is_alphanumeric() || is_cjk_char(c)))
        .count();
    word_count <= 2
}

fn join_sub_texts(a: &str, b: &str) -> String {
    let left = a.trim();
    let right = b.trim();
    if left.is_empty() {
        return right.to_string();
    }
    if right.is_empty() {
        return left.to_string();
    }
    let left_cjk = left.chars().last().map(is_cjk_char).unwrap_or(false);
    let right_cjk = right.chars().next().map(is_cjk_char).unwrap_or(false);
    if left_cjk && right_cjk {
        format!("{left}{right}")
    } else {
        format!("{left} {right}")
    }
}

pub fn merge_tiny_segments(mut segments: Vec<SrtSegment>) -> Vec<SrtSegment> {
    if segments.len() <= 1 {
        for (idx, seg) in segments.iter_mut().enumerate() {
            seg.id = idx + 1;
        }
        return segments;
    }

    let max_iters = segments.len();
    for _ in 0..max_iters {
        let len = segments.len();
        if len <= 1 {
            break;
        }
        let mut merged_any = false;
        let mut idx = 0usize;
        while idx < segments.len() {
            let active = if !segments[idx].translated_text.trim().is_empty() {
                segments[idx].translated_text.as_str()
            } else {
                segments[idx].original_text.as_str()
            };
            if !is_tiny_text(active) {
                idx += 1;
                continue;
            }

            let cur = &segments[idx];
            let prev_gap = if idx > 0 {
                Some((cur.start_sec - segments[idx - 1].end_sec).max(0.0))
            } else {
                None
            };
            let next_gap = if idx + 1 < segments.len() {
                Some((segments[idx + 1].start_sec - cur.end_sec).max(0.0))
            } else {
                None
            };

            let target_prev = match (prev_gap, next_gap) {
                (Some(pg), Some(ng)) => {
                    if pg <= ng {
                        Some((idx - 1, pg))
                    } else {
                        Some((idx + 1, ng))
                    }
                }
                (Some(pg), None) => Some((idx - 1, pg)),
                (None, Some(ng)) => Some((idx + 1, ng)),
                (None, None) => None,
            };

            let Some((neighbor_idx, gap)) = target_prev else {
                idx += 1;
                continue;
            };

            let (first_idx, second_idx) = if neighbor_idx < idx {
                (neighbor_idx, idx)
            } else {
                (idx, neighbor_idx)
            };

            let combined_start = segments[first_idx].start_sec.min(segments[second_idx].start_sec);
            let combined_end = segments[first_idx].end_sec.max(segments[second_idx].end_sec);
            let combined_dur = (combined_end - combined_start).max(0.0);
            let max_comb_dur = if gap <= 1.2 { 8.5 } else { 7.0 };

            if gap <= 2.2 && combined_dur <= max_comb_dur {
                let first = segments[first_idx].clone();
                let second = segments[second_idx].clone();
                let merged_seg = SrtSegment {
                    id: first.id,
                    start_sec: (combined_start * 1000.0).round() / 1000.0,
                    end_sec: (combined_end * 1000.0).round() / 1000.0,
                    original_text: join_sub_texts(&first.original_text, &second.original_text),
                    translated_text: join_sub_texts(&first.translated_text, &second.translated_text),
                    wav_path: None,
                    raw_dur: None,
                    final_dur: None,
                    applied_speedup: None,
                    voice_start_sec: None,
                    hide_sub: first.hide_sub && second.hide_sub,
                    hide_voice: first.hide_voice && second.hide_voice,
                    merged_into_id: None,
                };
                segments[first_idx] = merged_seg;
                segments.remove(second_idx);
                merged_any = true;
                break;
            }
            idx += 1;
        }
        if !merged_any {
            break;
        }
    }

    for (idx, seg) in segments.iter_mut().enumerate() {
        seg.id = idx + 1;
    }
    segments
}

pub fn split_text_into_short_lines(text: &str, max_chars: usize) -> Vec<String> {
    let clean = text
        .replace(['\r', '\n'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if clean.is_empty() {
        return Vec::new();
    }
    let limit = max_chars.max(12);
    let chars: Vec<char> = clean.chars().collect();
    if chars.len() <= limit {
        return vec![clean];
    }

    let has_cjk = clean.chars().any(is_cjk_char);
    if !clean.contains(' ') && has_cjk && chars.len() <= 9 {
        return vec![clean];
    }
    if clean.contains(' ') && clean.split_whitespace().count() <= 5 {
        return vec![clean];
    }

    let len = chars.len();
    let mid = len / 2;
    let min_pos = len / 4;
    let max_pos = (len * 3) / 4;

    let clean_piece = |slice: &[char]| -> String {
        slice
            .iter()
            .collect::<String>()
            .trim_matches(|c: char| c.is_whitespace() || c == ',' || c == '，')
            .trim()
            .to_string()
    };

    // 1. Prefer punctuation split near midpoint, ensuring neither side is a 1-2 word orphan.
    let mut best_punct: Option<usize> = None;
    let mut best_dist = usize::MAX;
    for (i, &c) in chars.iter().enumerate() {
        if i >= min_pos && i <= max_pos && matches!(c, ',' | ';' | '，' | '；' | '.' | '!' | '?' | '。') {
            let split_at = i + 1;
            let l = clean_piece(&chars[..split_at]);
            let r = clean_piece(&chars[split_at..]);
            if !is_tiny_text(&l) && !is_tiny_text(&r) {
                let d = split_at.abs_diff(mid);
                if d < best_dist {
                    best_dist = d;
                    best_punct = Some(split_at);
                }
            }
        }
    }

    // 2. Else prefer space boundary near midpoint, ensuring neither side is a 1-2 word orphan.
    let split_idx = if let Some(idx) = best_punct {
        Some(idx)
    } else {
        let mut best_space: Option<usize> = None;
        let mut space_dist = usize::MAX;
        for (i, &c) in chars.iter().enumerate() {
            if i >= min_pos && i <= max_pos && c == ' ' {
                let l = clean_piece(&chars[..i]);
                let r = clean_piece(&chars[i..]);
                if !is_tiny_text(&l) && !is_tiny_text(&r) {
                    let d = i.abs_diff(mid);
                    if d < space_dist {
                        space_dist = d;
                        best_space = Some(i);
                    }
                }
            }
        }
        best_space
    };

    let Some(split_idx) = split_idx else {
        return vec![clean];
    };

    let left = clean_piece(&chars[..split_idx]);
    let right = clean_piece(&chars[split_idx..]);

    if left.is_empty() || right.is_empty() || is_tiny_text(&left) || is_tiny_text(&right) {
        return vec![clean];
    }

    let mut result = split_text_into_short_lines(&left, limit);
    result.extend(split_text_into_short_lines(&right, limit));
    result
}

pub fn split_long_segments(segments: &[SrtSegment], max_chars: usize) -> Vec<SrtSegment> {
    let mut out = Vec::new();
    for seg in segments {
        let use_trans = !seg.translated_text.trim().is_empty();
        let active = if use_trans {
            seg.translated_text.trim()
        } else {
            seg.original_text.trim()
        };
        let chunks = split_text_into_short_lines(active, max_chars);
        if chunks.len() <= 1 {
            let mut item = seg.clone();
            item.id = out.len() + 1;
            out.push(item);
            continue;
        }

        let total_weight: usize = chunks.iter().map(|c| c.chars().count().max(1)).sum();
        let total_dur = (seg.end_sec - seg.start_sec).max(0.2);
        let mut cursor = seg.start_sec;
        for (idx, chunk) in chunks.iter().enumerate() {
            let is_last = idx + 1 == chunks.len();
            let ratio = chunk.chars().count().max(1) as f64 / total_weight as f64;
            let next_end = if is_last {
                seg.end_sec
            } else {
                (cursor + total_dur * ratio).min(seg.end_sec)
            };
            let id = out.len() + 1;
            out.push(SrtSegment {
                id,
                start_sec: (cursor * 1000.0).round() / 1000.0,
                end_sec: (next_end.max(cursor + 0.08) * 1000.0).round() / 1000.0,
                original_text: if use_trans {
                    if idx == 0 {
                        seg.original_text.clone()
                    } else {
                        String::new()
                    }
                } else {
                    chunk.clone()
                },
                translated_text: if use_trans {
                    chunk.clone()
                } else {
                    String::new()
                },
                wav_path: None,
                raw_dur: None,
                final_dur: None,
                applied_speedup: None,
                hide_sub: seg.hide_sub,
                hide_voice: seg.hide_voice,
                ..Default::default()
            });
            cursor = next_end;
        }
    }
    merge_tiny_segments(out)
}

pub fn segments_to_compact_hardsub_srt(segments: &[SrtSegment], max_chars: usize) -> String {
    let compact = split_long_segments(segments, max_chars);
    segments_to_srt(&compact, true)
}

pub fn format_ass_timestamp(sec: f64) -> String {
    let clamped = sec.max(0.0);
    let total_cs = (clamped * 100.0).round() as u64;
    let cs = total_cs % 100;
    let total_sec = total_cs / 100;
    let s = total_sec % 60;
    let total_min = total_sec / 60;
    let m = total_min % 60;
    let h = total_min / 60;
    format!("{h}:{m:02}:{s:02}.{cs:02}")
}

pub fn build_ass_rounded_rect_path(cx: f32, cy: f32, w: f32, h: f32, r: f32) -> String {
    let x0 = cx - w / 2.0;
    let y0 = cy - h / 2.0;
    let x1 = cx + w / 2.0;
    let y1 = cy + h / 2.0;
    let r = r.min(w * 0.45).min(h * 0.45).max(0.0);
    let k = 0.55228475 * r;
    format!(
        "m {:.1} {:.1} l {:.1} {:.1} b {:.1} {:.1} {:.1} {:.1} {:.1} {:.1} l {:.1} {:.1} b {:.1} {:.1} {:.1} {:.1} {:.1} {:.1} l {:.1} {:.1} b {:.1} {:.1} {:.1} {:.1} {:.1} {:.1} l {:.1} {:.1} b {:.1} {:.1} {:.1} {:.1} {:.1} {:.1}",
        x0 + r, y0,
        x1 - r, y0,
        x1 - r + k, y0, x1, y0 + r - k, x1, y0 + r,
        x1, y1 - r,
        x1, y1 - r + k, x1 - r + k, y1, x1 - r, y1,
        x0 + r, y1,
        x0 + r - k, y1, x0, y1 - r + k, x0, y1 - r,
        x0, y0 + r,
        x0, y0 + r - k, x0 + r - k, y0, x0 + r, y0,
    )
}

fn escape_ass_text(raw: &str) -> String {
    raw.replace('\\', "\\\\")
        .replace('{', "\\{")
        .replace('}', "\\}")
        .replace(['\r', '\n'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn hex_to_ass_bgr(hex: &str, fallback: &str) -> String {
    let trimmed = hex.trim().trim_start_matches('#');
    if trimmed.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&trimmed[0..2], 16),
            u8::from_str_radix(&trimmed[2..4], 16),
            u8::from_str_radix(&trimmed[4..6], 16),
        ) {
            return format!("&H00{b:02X}{g:02X}{r:02X}");
        }
    }
    fallback.to_string()
}

pub fn generate_styled_ass(
    segments: &[SrtSegment],
    style: &HardsubStyle,
    video_w: u32,
    video_h: u32,
    video_dur: f64,
) -> String {
    let vw = video_w.max(320) as f32;
    let vh = video_h.max(240) as f32;
    let font_name = if style.font_name.trim().is_empty() {
        "Segoe UI"
    } else {
        style.font_name.trim()
    };
    let font_px = ((style.font_size.clamp(16, 110) as f32) * (vh / 1080.0))
        .round()
        .max(16.0);
    let bold_flag = if style.bold { -1 } else { 0 };

    let cx = vw * (style.pos_x_pct.clamp(5.0, 95.0) / 100.0);
    let cy = vh * (style.pos_y_pct.clamp(5.0, 95.0) / 100.0);
    let min_band_w = vw * (style.mask_w_pct.clamp(10.0, 98.0) / 100.0);
    let min_band_h = vh * (style.mask_h_pct.clamp(3.0, 40.0) / 100.0);
    let alpha = ((1.0 - style.bg_opacity.clamp(0.0, 1.0)) * 255.0).round() as u8;
    let outline_px = (font_px * 0.045).clamp(1.2, 3.0);
    let primary_color = hex_to_ass_bgr(&style.text_color, "&H00FFFFFF");
    let outline_color = hex_to_ass_bgr(&style.outline_color, "&H00000000");
    let draw_ass_mask = matches!(style.bg_mode.as_str(), "band" | "box" | "blur");

    let mut out = String::from("\u{feff}");
    out.push_str(&format!(
        "[Script Info]\nScriptType: v4.00+\nPlayResX: {}\nPlayResY: {}\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n",
        vw as u32, vh as u32
    ));
    out.push_str(&format!(
        "[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n\
Style: SubText,{font_name},{font_px:.0},{primary_color},&H000000FF,{outline_color},&H00000000,{bold_flag},0,0,0,100,100,0,0,1,{outline_px:.1},0,5,10,10,10,1\n\
Style: MaskPill,Arial,20,&H00000000,&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1\n\n"
    ));
    out.push_str("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n");

    if draw_ass_mask && style.mask_always && style.bg_opacity > 0.01 {
        let bw = min_band_w.max(font_px * 6.0).min(vw * 0.98);
        let bh = (font_px * 1.48).max(min_band_h).min(vh * 0.45);
        let radius = (bh * 0.28).min(18.0);
        let path = build_ass_rounded_rect_path(cx, cy, bw, bh, radius);
        let t_end = format_ass_timestamp(video_dur.max(1.0));
        out.push_str(&format!(
            "Dialogue: 0,0:00:00.00,{t_end},MaskPill,,0,0,0,,{{\\an7\\pos(0,0)\\1c&H000000&\\1a&H{alpha:02X}&\\bord0\\shad0\\p1}}{path}{{\\p0}}\n"
        ));
    }

    let visible: Vec<SrtSegment> = segments.iter().filter(|s| !s.hide_sub).cloned().collect();
    let compact = split_long_segments(&visible, 52);
    for seg in compact {
        let raw_txt = if !seg.translated_text.trim().is_empty() {
            seg.translated_text.trim()
        } else {
            seg.original_text.trim()
        };
        let clean_txt = escape_ass_text(raw_txt);
        if clean_txt.is_empty() || seg.end_sec <= seg.start_sec {
            continue;
        }
        let t0 = format_ass_timestamp(seg.start_sec);
        let t1 = format_ass_timestamp(seg.end_sec);

        if draw_ass_mask && !style.mask_always && style.bg_opacity > 0.01 {
            let char_count = clean_txt.chars().count().max(1) as f32;
            let est_w = (char_count * font_px * 0.56) + font_px * 1.4;
            let (bw, bh) = if style.bg_mode == "box" {
                (est_w.min(vw * 0.96), font_px * 1.48)
            } else {
                (est_w.max(min_band_w).min(vw * 0.98), (font_px * 1.48).max(min_band_h))
            };
            let radius = (bh * 0.28).min(18.0);
            let path = build_ass_rounded_rect_path(cx, cy, bw, bh, radius);
            out.push_str(&format!(
                "Dialogue: 0,{t0},{t1},MaskPill,,0,0,0,,{{\\an7\\pos(0,0)\\1c&H000000&\\1a&H{alpha:02X}&\\bord0\\shad0\\p1}}{path}{{\\p0}}\n"
            ));
        }

        out.push_str(&format!(
            "Dialogue: 1,{t0},{t1},SubText,,0,0,0,,{{\\an5\\pos({cx:.1},{cy:.1})}}{clean_txt}\n"
        ));
    }

    out
}

pub async fn extract_16k_wav(input_media: &Path, out_wav: &Path) -> Result<()> {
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
        .arg("-af")
        .arg("highpass=f=85,lowpass=f=7600")
        .arg("-ac")
        .arg("1")
        .arg("-ar")
        .arg("16000")
        .arg("-c:a")
        .arg("pcm_s16le")
        .arg(out_wav);

    let output = cmd
        .output()
        .await
        .context("Failed to execute ffmpeg for 16kHz WAV extraction")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("FFmpeg WAV extraction failed: {stderr}"));
    }
    Ok(())
}

#[cfg(not(feature = "whisper-cpp-cuda"))]
const FASTER_WHISPER_ONE_SHOT: &str = r#"
import gc, importlib.util, json, os, sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

if "HF_HOME" not in os.environ and os.path.isdir(r"D:\huggingface_cache"):
    os.environ["HF_HOME"] = r"D:\huggingface_cache"

_dll_handles = []
for _pkg in ("nvidia.cublas", "nvidia.cudnn", "torch"):
    try:
        _spec = importlib.util.find_spec(_pkg)
        if _spec is None:
            continue
        _roots = list(_spec.submodule_search_locations or [])
        if _spec.origin:
            _roots.append(os.path.dirname(_spec.origin))
        for _root in _roots:
            for _sub in ("bin", "lib"):
                _cand = os.path.join(_root, _sub)
                if os.path.isdir(_cand):
                    os.environ["PATH"] = _cand + os.pathsep + os.environ.get("PATH", "")
                    if hasattr(os, "add_dll_directory"):
                        _dll_handles.append(os.add_dll_directory(_cand))
    except Exception:
        pass

import re
import numpy as np
import soundfile as sf
from faster_whisper import BatchedInferencePipeline, WhisperModel

wav_path, model_name, lang_arg = sys.argv[1], sys.argv[2], sys.argv[3]
lang = None if lang_arg.lower() in ("auto", "", "none") else lang_arg

audio_arr, _sr = sf.read(wav_path, dtype="float32")
if audio_arr.ndim > 1:
    audio_arr = audio_arr.mean(axis=1)
audio_arr = np.ascontiguousarray(audio_arr, dtype=np.float32)
if audio_arr.size < 1600:
    print(json.dumps({"type": "info", "language": lang or "auto", "prob": 1.0}), flush=True)
    sys.exit(0)

_CJK_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]")
_STRIP_PUNCT_RE = re.compile(r"[\s.,!?;:…，。！？；：“”\"'‘’()\[\]{}—\-♪~]+")
_BRACKET_SFX_RE = re.compile(r"^[\[(].{1,30}[\])]$")

def _is_tiny_clause(txt):
    s = (txt or "").strip()
    if not s:
        return True
    cleaned = _STRIP_PUNCT_RE.sub("", s)
    if not cleaned:
        return True
    if _CJK_RE.search(s) and " " not in s:
        return len(cleaned) <= 4
    words = [w for w in s.split() if _STRIP_PUNCT_RE.sub("", w)]
    return len(words) <= 2

def _is_non_speech_junk(txt):
    s = (txt or "").strip()
    if not s:
        return True
    if _BRACKET_SFX_RE.match(s):
        return True
    if not _STRIP_PUNCT_RE.sub("", s):
        return True
    return False

def _join_clauses(a, b):
    la, rb = a.strip(), b.strip()
    if not la:
        return rb
    if not rb:
        return la
    if _CJK_RE.search(la[-1]) and _CJK_RE.search(rb[0]):
        return la + rb
    return la + " " + rb

def _split_seg_words(seg):
    words = getattr(seg, "words", None) or []
    if not words:
        txt = (seg.text or "").strip()
        return [(round(float(seg.start), 3), round(float(seg.end), 3), txt)] if txt and seg.end > seg.start else []

    clauses = []
    buf = []
    b_start = None
    b_end = None
    for w in words:
        wt = (getattr(w, "word", "") or "")
        if not wt.strip():
            continue
        ws = float(getattr(w, "start", seg.start))
        we = float(getattr(w, "end", ws + 0.1))
        cur_txt = "".join(buf).strip()
        if buf and b_end is not None and (ws - b_end) >= 0.30 and not _is_tiny_clause(cur_txt):
            clauses.append((round(b_start, 3), round(b_end, 3), cur_txt))
            buf = []
            b_start = None

        if b_start is None:
            b_start = ws
        buf.append(wt)
        b_end = max(we, b_start + 0.05)

        joined = "".join(buf).strip()
        has_punct = joined.endswith(("，", "。", "！", "？", "；", ",", ".", "!", "?", ";"))
        too_long_cjk = len(joined) >= 16 and " " not in joined
        too_long_words = len(joined.split()) >= 11
        too_long_dur = (b_end - b_start) >= 3.2
        if not _is_tiny_clause(joined) and ((has_punct and len(joined) >= 5) or too_long_cjk or too_long_words or too_long_dur):
            clauses.append((round(b_start, 3), round(b_end, 3), joined))
            buf = []
            b_start = None
            b_end = None

    rem = "".join(buf).strip()
    if rem and b_start is not None and b_end is not None and b_end > b_start:
        if _is_tiny_clause(rem) and clauses and (b_start - clauses[-1][1]) <= 1.2:
            prev_s, _prev_e, prev_t = clauses[-1]
            clauses[-1] = (prev_s, round(max(_prev_e, b_end), 3), _join_clauses(prev_t, rem))
        else:
            clauses.append((round(b_start, 3), round(b_end, 3), rem))
    return clauses

_VAD_PARAMS = dict(
    threshold=0.52,
    min_speech_duration_ms=220,
    min_silence_duration_ms=320,
    speech_pad_ms=140,
)

def _run_transcribe(model, dev):
    common_kw = dict(
        language=lang,
        beam_size=2,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters=_VAD_PARAMS,
        condition_on_previous_text=False,
        no_speech_threshold=0.55,
        compression_ratio_threshold=2.2,
        hallucination_silence_threshold=0.8,
    )
    if dev == "cuda":
        for bsz in (8, 4):
            try:
                batched = BatchedInferencePipeline(model=model)
                return batched.transcribe(audio_arr, batch_size=bsz, **common_kw)
            except Exception as exc:
                msg = str(exc).lower()
                if bsz == 8 and ("out of memory" in msg or "oom" in msg):
                    print(json.dumps({"type": "log", "msg": "Batched Whisper OOM at batch=8, retrying batch=4..."}), flush=True)
                    if "torch" in sys.modules:
                        try:
                            sys.modules["torch"].cuda.empty_cache()
                        except Exception:
                            pass
                    continue
                print(json.dumps({"type": "log", "msg": f"Batched Whisper fallback to standard transcribe: {exc}"}), flush=True)
                break
    return model.transcribe(audio_arr, **common_kw)

last_err = None
for dev, ctype in [("cuda", "float16"), ("cuda", "int8_float16"), ("cpu", "int8")]:
    model = None
    emitted_any = False
    info_emitted = False
    try:
        print(json.dumps({"type": "log", "msg": f"Loading Whisper '{model_name}' on {dev} ({ctype})..."}), flush=True)
        model = WhisperModel(model_name, device=dev, compute_type=ctype)
        segments_iter, info = _run_transcribe(model, dev)
        for seg in segments_iter:
            if not info_emitted:
                print(json.dumps({"type": "info", "language": info.language, "prob": round(float(info.language_probability), 3)}), flush=True)
                info_emitted = True
            if getattr(seg, "no_speech_prob", 0.0) >= 0.65 and getattr(seg, "avg_logprob", 0.0) < -0.9:
                continue
            for st_s, en_s, txt in _split_seg_words(seg):
                if txt and en_s > st_s and not _is_non_speech_junk(txt):
                    emitted_any = True
                    print(json.dumps({"type": "seg", "start": st_s, "end": en_s, "text": txt}, ensure_ascii=False), flush=True)
        if not info_emitted:
            print(json.dumps({"type": "info", "language": info.language, "prob": round(float(info.language_probability), 3)}), flush=True)
        del model
        gc.collect()
        last_err = None
        break
    except Exception as exc:
        last_err = exc
        if model is not None:
            del model
        gc.collect()
        if emitted_any or info_emitted:
            raise
        print(json.dumps({"type": "log", "msg": f"Fallback from {dev}/{ctype}: {exc}"}), flush=True)

if last_err is not None:
    raise RuntimeError(f"Could not run faster-whisper on CUDA or CPU: {last_err}")
"#;

pub async fn transcribe_to_segments<F>(
    media_path: &Path,
    work_dir: &Path,
    model_size_or_path: &str,
    language_hint: Option<&str>,
    on_log: F,
) -> Result<(String, Vec<SrtSegment>)>
where
    F: Fn(String) + Send + Sync + 'static,
{
    let wav_path = work_dir.join("whisper_16k_mono.wav");
    on_log(format!(
        "Đang tách audio 16kHz mono bằng FFmpeg từ {}...",
        media_path.display()
    ));
    extract_16k_wav(media_path, &wav_path).await?;

    #[cfg(feature = "whisper-cpp-cuda")]
    {
        return transcribe_with_whisper_rs(&wav_path, model_size_or_path, language_hint, on_log)
            .await;
    }

    #[cfg(not(feature = "whisper-cpp-cuda"))]
    {
        let python_bin = crate::models::resolve_python_bin();
        let lang = language_hint.unwrap_or("auto");

        let mut cmd = Command::new(&python_bin);
        configure_tokio_cmd_no_window(&mut cmd);
        crate::models::apply_runtime_env_to_cmd(&mut cmd);
        cmd.env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8");
        if std::env::var_os("HF_HOME").is_none()
            && crate::models::load_runtime_env().hf_home.trim().is_empty()
            && Path::new(r"D:\huggingface_cache").is_dir()
        {
            cmd.env("HF_HOME", r"D:\huggingface_cache");
        }
        cmd.arg("-u")
            .arg("-c")
            .arg(FASTER_WHISPER_ONE_SHOT)
            .arg(&wav_path)
            .arg(model_size_or_path)
            .arg(lang)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .context("Failed to spawn one-shot faster-whisper Python worker")?;

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("Missing stdout on faster-whisper worker"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| anyhow!("Missing stderr on faster-whisper worker"))?;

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

        let mut detected_lang = lang.to_string();
        let mut segments = Vec::new();
        let mut lines = BufReader::new(stdout).lines();

        while let Some(line) = lines.next_line().await? {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                match val.get("type").and_then(|v| v.as_str()) {
                    Some("log") => {
                        if let Some(msg) = val.get("msg").and_then(|v| v.as_str()) {
                            on_log(msg.to_string());
                        }
                    }
                    Some("info") => {
                        if let Some(l) = val.get("language").and_then(|v| v.as_str()) {
                            detected_lang = l.to_string();
                            let prob = val.get("prob").and_then(|v| v.as_f64()).unwrap_or(0.0);
                            on_log(format!(
                                "Whisper nhận diện ngôn ngữ: {} (độ tin cậy {:.1}%)",
                                detected_lang,
                                prob * 100.0
                            ));
                        }
                    }
                    Some("seg") => {
                        let start_sec = val.get("start").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let end_sec = val.get("end").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let text = val
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        if !text.is_empty() && end_sec > start_sec {
                            let id = segments.len() + 1;
                            segments.push(SrtSegment {
                                id,
                                start_sec,
                                end_sec,
                                original_text: text.clone(),
                                translated_text: String::new(),
                                wav_path: None,
                                raw_dur: None,
                                final_dur: None,
                                applied_speedup: None,
                                ..Default::default()
                            });
                            on_log(format!(
                                "[#{id} {start_sec:.2}s->{end_sec:.2}s] {text}"
                            ));
                        }
                    }
                    _ => {}
                }
            } else {
                on_log(trimmed.to_string());
            }
        }

        let status = child.wait().await?;
        let stderr_text = err_task.await.unwrap_or_default();
        if !status.success() {
            return Err(anyhow!(
                "Whisper worker failed ({status}): {stderr_text}"
            ));
        }

        let merged = merge_tiny_segments(segments);
        on_log("Đã giải phóng hoàn toàn process Whisper & VRAM GPU.".to_string());
        Ok((detected_lang, merged))
    }
}

#[cfg(feature = "whisper-cpp-cuda")]
async fn transcribe_with_whisper_rs<F>(
    wav_path: &Path,
    model_path: &str,
    language_hint: Option<&str>,
    on_log: F,
) -> Result<(String, Vec<SrtSegment>)>
where
    F: Fn(String) + Send + Sync + 'static,
{
    let wav_owned = wav_path.to_path_buf();
    let model_owned = model_path.to_string();
    let lang_owned = language_hint.map(|s| s.to_string());

    tokio::task::spawn_blocking(move || -> Result<(String, Vec<SrtSegment>)> {
        use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

        let mut reader = hound::WavReader::open(&wav_owned)?;
        let samples_f32: Vec<f32> = reader
            .samples::<i16>()
            .map(|s| s.map(|v| v as f32 / 32768.0))
            .collect::<std::result::Result<Vec<_>, _>>()?;

        let mut ctx_params = WhisperContextParameters::default();
        ctx_params.use_gpu(true);
        let ctx = WhisperContext::new_with_params(&model_owned, ctx_params)
            .map_err(|e| anyhow!("whisper-rs init failed: {e:?}"))?;

        let mut state = ctx
            .create_state()
            .map_err(|e| anyhow!("whisper-rs state failed: {e:?}"))?;

        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        if let Some(ref l) = lang_owned {
            if l != "auto" && !l.is_empty() {
                params.set_language(Some(l));
            }
        }
        params.set_translate(false);
        params.set_suppress_blank(true);
        params.set_no_speech_thold(0.6);

        state
            .full(params, &samples_f32)
            .map_err(|e| anyhow!("whisper-rs transcription failed: {e:?}"))?;

        let num_segments = state.full_n_segments().unwrap_or(0);
        let mut segments = Vec::new();
        for i in 0..num_segments {
            let text = state.full_get_segment_text(i).unwrap_or_default().trim().to_string();
            let t0 = state.full_get_segment_t0(i).unwrap_or(0) as f64 / 100.0;
            let t1 = state.full_get_segment_t1(i).unwrap_or(0) as f64 / 100.0;
            if !text.is_empty() && t1 > t0 {
                let id = segments.len() + 1;
                segments.push(SrtSegment {
                    id,
                    start_sec: t0,
                    end_sec: t1,
                    original_text: text,
                    translated_text: String::new(),
                    wav_path: None,
                    raw_dur: None,
                    final_dur: None,
                    applied_speedup: None,
                    ..Default::default()
                });
            }
        }

        // Explicitly drop state and context to reclaim 100% CUDA VRAM before OmniVoice starts.
        drop(state);
        drop(ctx);
        on_log("whisper-rs CUDA context dropped; VRAM released.".to_string());
        Ok((lang_owned.unwrap_or_else(|| "auto".to_string()), segments))
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_srt_timestamp_roundtrip() {
        let ts = format_srt_timestamp(3723.456);
        assert_eq!(ts, "01:02:03,456");
        let parsed = parse_srt_timestamp(&ts).unwrap();
        assert!((parsed - 3723.456).abs() < 0.001);
    }

    #[test]
    fn test_parse_and_serialize_srt() {
        let raw = "\u{feff}1\r\n00:00:01,200 --> 00:00:03,800\r\nHello world!\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,500\r\nSecond line\r\nhere.\r\n";
        let segs = parse_srt_str(raw);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].id, 1);
        assert!((segs[0].start_sec - 1.2).abs() < 0.001);
        assert_eq!(segs[1].original_text, "Second line here.");

        let rebuilt = segments_to_srt(&segs, false);
        assert!(rebuilt.contains("00:00:01,200 --> 00:00:03,800"));
        assert!(rebuilt.contains("Second line here."));
    }

    #[test]
    fn test_split_long_segments_and_compact_hardsub() {
        let segs = vec![SrtSegment {
            id: 1,
            start_sec: 0.0,
            end_sec: 6.0,
            original_text: "Long source".into(),
            translated_text: "Độ ổn định khi ngắm cực cao, giúp bạn ghìm tâm ở tầm 30 mét cực kỳ chuẩn xác".into(),
            ..Default::default()
        }];
        let split = split_long_segments(&segs, 52);
        assert_eq!(split.len(), 2);
        assert!(split[0].translated_text.chars().count() <= 52);
        assert!(split[1].translated_text.chars().count() <= 52);
        assert!((split[0].start_sec - 0.0).abs() < 0.01);
        assert!((split[1].end_sec - 6.0).abs() < 0.01);
        assert!(split[0].end_sec <= split[1].start_sec + 0.01);

        let srt = segments_to_compact_hardsub_srt(&segs, 52);
        assert!(srt.contains("1\n00:00:00,000 -->"));
        assert!(srt.contains("2\n"));
    }

    #[test]
    fn test_generate_styled_ass_with_rounded_pill() {
        let segs = vec![SrtSegment {
            id: 1,
            start_sec: 1.0,
            end_sec: 3.5,
            original_text: "跑射延迟显著降低".into(),
            translated_text: "Độ trễ chạy bắn giảm đáng kể.".into(),
            ..Default::default()
        }];
        let style = HardsubStyle::default();
        let ass = generate_styled_ass(&segs, &style, 1920, 1080, 30.0);
        assert!(ass.contains("PlayResX: 1920"));
        assert!(ass.contains("PlayResY: 1080"));
        assert!(ass.contains("Style: SubText,Segoe UI,44"));
        assert!(ass.contains("Dialogue: 0,0:00:01.00,0:00:03.50,MaskPill"));
        assert!(ass.contains("\\p1"));
        assert!(ass.contains("Dialogue: 1,0:00:01.00,0:00:03.50,SubText"));
        assert!(ass.contains("\\pos(960.0,950.4)}Độ trễ chạy bắn giảm đáng kể."));
    }

    #[test]
    fn test_generate_styled_ass_image_mode_and_colors() {
        let segs = vec![SrtSegment {
            id: 1,
            start_sec: 0.5,
            end_sec: 2.0,
            original_text: "Test".into(),
            translated_text: "Bản test màu banner".into(),
            ..Default::default()
        }];
        let mut style = HardsubStyle::default();
        style.bg_mode = "image".to_string();
        style.mask_always = true;
        style.text_color = "#FFE600".to_string();
        style.outline_color = "#001122".to_string();
        style.pos_x_pct = 45.0;
        style.pos_y_pct = 86.0;

        let ass = generate_styled_ass(&segs, &style, 1920, 1080, 20.0);
        assert!(ass.contains("Style: SubText,Segoe UI,44,&H0000E6FF,&H000000FF,&H00221100,&H00000000"));
        assert!(!ass.contains(",MaskPill,"));
        assert!(ass.contains("Dialogue: 1,0:00:00.50,0:00:02.00,SubText"));
        assert!(ass.contains("\\pos(864.0,928.8)}Bản test màu banner"));
    }

    #[test]
    fn test_hide_sub_excluded_from_srt_and_ass() {
        let segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 0.0,
                end_sec: 2.0,
                original_text: "A".into(),
                translated_text: "Ẩn phụ đề này".into(),
                hide_sub: true,
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 2.5,
                end_sec: 4.5,
                original_text: "B".into(),
                translated_text: "Giữ câu hai".into(),
                ..Default::default()
            },
        ];
        let srt = segments_to_srt(&segs, true);
        assert!(!srt.contains("Ẩn phụ đề này"));
        assert!(srt.starts_with("1\n00:00:02,500 --> 00:00:04,500\nGiữ câu hai"));

        let ass = generate_styled_ass(&segs, &HardsubStyle::default(), 1920, 1080, 10.0);
        assert!(!ass.contains("Ẩn phụ đề này"));
        assert!(ass.contains("Giữ câu hai"));
    }

    #[test]
    fn test_merge_tiny_segments_eliminates_1_2_word_orphans() {
        let segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 0.0,
                end_sec: 1.5,
                original_text: "我们现在".into(),
                translated_text: "Chúng ta bây giờ".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 1.6,
                end_sec: 2.1,
                original_text: "出发".into(),
                translated_text: "xuất phát".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 3,
                start_sec: 3.8,
                end_sec: 4.1,
                original_text: "好的".into(),
                translated_text: "Được".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 4,
                start_sec: 4.2,
                end_sec: 6.0,
                original_text: "马上准备战斗吧".into(),
                translated_text: "chuẩn bị chiến đấu ngay thôi".into(),
                ..Default::default()
            },
        ];

        let merged = merge_tiny_segments(segs);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].id, 1);
        assert!((merged[0].start_sec - 0.0).abs() < 1e-6);
        assert!((merged[0].end_sec - 2.1).abs() < 1e-6);
        assert_eq!(merged[0].translated_text, "Chúng ta bây giờ xuất phát");
        assert_eq!(merged[0].original_text, "我们现在出发");

        assert_eq!(merged[1].id, 2);
        assert!((merged[1].start_sec - 3.8).abs() < 1e-6);
        assert!((merged[1].end_sec - 6.0).abs() < 1e-6);
        assert_eq!(merged[1].translated_text, "Được chuẩn bị chiến đấu ngay thôi");
    }

    #[test]
    fn test_split_never_creates_1_2_word_orphan() {
        let text = "Khi kẻ địch đẩy qua cửa chính hãy lập tức ném bom khói ngay";
        let chunks = split_text_into_short_lines(text, 48);
        assert!(!chunks.is_empty());
        for c in &chunks {
            assert!(!is_tiny_text(c), "Unexpected tiny orphan chunk: {c}");
        }

        let short_tail_segs = vec![SrtSegment {
            id: 1,
            start_sec: 0.0,
            end_sec: 4.0,
            original_text: "Test".into(),
            translated_text: "Hãy bật tâm ngắm lên và bắn chuẩn xác hơn nữa nhé bạn".into(),
            ..Default::default()
        }];
        let split = split_long_segments(&short_tail_segs, 44);
        for s in &split {
            assert!(
                !is_tiny_text(&s.translated_text),
                "split_long_segments produced tiny orphan: {}",
                s.translated_text
            );
        }
    }
}
