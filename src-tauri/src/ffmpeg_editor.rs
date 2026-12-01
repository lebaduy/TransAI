use crate::models::{
    configure_tokio_cmd_no_window, BlurShapeConfig, MediaProbeInfo, ProgressEvent, SrtSegment,
    VideoClipSegment, VideoExportConfig,
};
use crate::whisper_engine::generate_styled_ass;
use anyhow::{anyhow, Context, Result};
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

pub async fn probe_media(path: &Path) -> Result<MediaProbeInfo> {
    let ffprobe_bin = crate::models::resolve_tool_bin("ffprobe");
    let mut cmd = Command::new(&ffprobe_bin);
    configure_tokio_cmd_no_window(&mut cmd);
    cmd.arg("-v")
        .arg("quiet")
        .arg("-print_format")
        .arg("json")
        .arg("-show_format")
        .arg("-show_streams")
        .arg(path);

    let out = cmd
        .output()
        .await
        .context("Failed to execute ffprobe")?;
    if !out.status.success() {
        return Err(anyhow!(
            "ffprobe failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }

    let val: serde_json::Value = serde_json::from_slice(&out.stdout)?;
    let duration_sec = val["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);

    let mut width = 1920u32;
    let mut height = 1080u32;
    let mut has_audio = false;

    if let Some(streams) = val["streams"].as_array() {
        for st in streams {
            match st["codec_type"].as_str() {
                Some("video") => {
                    if let Some(w) = st["width"].as_u64() {
                        width = w as u32;
                    }
                    if let Some(h) = st["height"].as_u64() {
                        height = h as u32;
                    }
                }
                Some("audio") => {
                    has_audio = true;
                }
                _ => {}
            }
        }
    }

    Ok(MediaProbeInfo {
        duration_sec,
        width,
        height,
        has_audio,
    })
}

pub fn build_balanced_enable_expr(segments: &[SrtSegment], min_gap_sec: f64) -> Option<String> {
    let mut intervals: Vec<(f64, f64)> = segments
        .iter()
        .filter_map(|s| {
            let has_text = !s.hide_sub
                && (!s.translated_text.trim().is_empty() || !s.original_text.trim().is_empty());
            if has_text && s.end_sec > s.start_sec {
                Some((s.start_sec.max(0.0), s.end_sec))
            } else {
                None
            }
        })
        .collect();
    if intervals.is_empty() {
        return None;
    }
    intervals.sort_by(|a, b| a.0.total_cmp(&b.0));

    let gap = min_gap_sec.max(0.0);
    let mut merged: Vec<(f64, f64)> = Vec::with_capacity(intervals.len());
    for (s, e) in intervals {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 + gap {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }

    let mut terms: Vec<String> = merged
        .into_iter()
        .map(|(s, e)| format!("between(t,{s:.3},{e:.3})"))
        .collect();

    while terms.len() > 1 {
        let mut next = Vec::with_capacity(terms.len().div_ceil(2));
        let mut it = terms.into_iter();
        while let Some(a) = it.next() {
            if let Some(b) = it.next() {
                next.push(format!("({a}+{b})"));
            } else {
                next.push(a);
            }
        }
        terms = next;
    }

    terms.into_iter().next()
}

fn append_video_encoder_args(args: &mut Vec<String>, encoder: &str) {
    if encoder == "h264_nvenc" {
        args.extend([
            "-c:v".to_string(),
            "h264_nvenc".to_string(),
            "-preset".to_string(),
            "p4".to_string(),
            "-cq".to_string(),
            "20".to_string(),
            "-profile:v".to_string(),
            "high".to_string(),
            "-pix_fmt".to_string(),
            "yuv420p".to_string(),
            "-color_primaries".to_string(),
            "bt709".to_string(),
            "-color_trc".to_string(),
            "bt709".to_string(),
            "-colorspace".to_string(),
            "bt709".to_string(),
            "-color_range".to_string(),
            "tv".to_string(),
            "-video_track_timescale".to_string(),
            "90000".to_string(),
        ]);
    } else {
        args.extend([
            "-c:v".to_string(),
            "libx264".to_string(),
            "-preset".to_string(),
            "veryfast".to_string(),
            "-crf".to_string(),
            "20".to_string(),
            "-profile:v".to_string(),
            "high".to_string(),
            "-pix_fmt".to_string(),
            "yuv420p".to_string(),
            "-color_primaries".to_string(),
            "bt709".to_string(),
            "-color_trc".to_string(),
            "bt709".to_string(),
            "-colorspace".to_string(),
            "bt709".to_string(),
            "-color_range".to_string(),
            "tv".to_string(),
            "-video_track_timescale".to_string(),
            "90000".to_string(),
        ]);
    }
}

pub fn build_concat_clips_args(
    clips: &[(VideoClipSegment, MediaProbeInfo)],
    target_w: u32,
    target_h: u32,
    output_path: &str,
    encoder: &str,
) -> Result<(Vec<String>, f64)> {
    if clips.is_empty() {
        return Err(anyhow!("Danh sách đoạn video trống."));
    }
    let tw = ((target_w.max(320)) / 2) * 2;
    let th = ((target_h.max(240)) / 2) * 2;

    let mut args = vec!["-y".to_string()];
    let mut filter_parts = Vec::with_capacity(clips.len() * 2 + 1);
    let mut concat_inputs = String::new();
    let mut total_dur = 0.0_f64;

    for (i, (clip, probe)) in clips.iter().enumerate() {
        let start = clip.trim_start.max(0.0);
        let dur = clip.trim_end - start;
        if dur <= 0.05 {
            return Err(anyhow!("Đoạn video #{} quá ngắn (<= 0.05s).", i + 1));
        }
        total_dur += dur;

        args.extend([
            "-ss".to_string(),
            format!("{start:.3}"),
            "-t".to_string(),
            format!("{dur:.3}"),
            "-i".to_string(),
            clip.source_path.clone(),
        ]);

        filter_parts.push(format!(
            "[{i}:v]scale={tw}:{th}:force_original_aspect_ratio=decrease,pad={tw}:{th}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS[v{i}]"
        ));
        if probe.has_audio {
            filter_parts.push(format!(
                "[{i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:{dur:.3},asetpts=PTS-STARTPTS[a{i}]"
            ));
        } else {
            filter_parts.push(format!(
                "anullsrc=channel_layout=stereo:sample_rate=44100:d={dur:.3}[a{i}]"
            ));
        }
        concat_inputs.push_str(&format!("[v{i}][a{i}]"));
    }

    let (v_map, a_map) = if clips.len() == 1 {
        ("[v0]".to_string(), "[a0]".to_string())
    } else {
        let n = clips.len();
        filter_parts.push(format!(
            "{concat_inputs}concat=n={n}:v=1:a=1[v_cat][a_cat]"
        ));
        ("[v_cat]".to_string(), "[a_cat]".to_string())
    };

    args.extend([
        "-filter_complex".to_string(),
        filter_parts.join(";"),
        "-map".to_string(),
        v_map,
        "-map".to_string(),
        a_map,
    ]);
    append_video_encoder_args(&mut args, encoder);
    args.extend([
        "-c:a".to_string(),
        "aac".to_string(),
        "-b:a".to_string(),
        "192k".to_string(),
        "-ar".to_string(),
        "48000".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        "-progress".to_string(),
        "pipe:1".to_string(),
        output_path.to_string(),
    ]);

    Ok((args, total_dur))
}

pub async fn render_edited_video_clips<F>(
    clips: &[VideoClipSegment],
    proj_dir: &Path,
    use_nvenc: bool,
    on_progress: F,
) -> Result<(String, MediaProbeInfo)>
where
    F: Fn(ProgressEvent) + Send + Sync,
{
    if clips.is_empty() {
        return Err(anyhow!("Không có đoạn video nào để cắt ghép."));
    }
    tokio::fs::create_dir_all(proj_dir).await?;

    let mut probed = Vec::with_capacity(clips.len());
    for clip in clips {
        let p = probe_media(Path::new(&clip.source_path)).await?;
        probed.push((clip.clone(), p));
    }

    let tw = probed[0].1.width;
    let th = probed[0].1.height;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let out_file = proj_dir.join(format!("edited_timeline_{stamp}.mp4"));
    let out_str = out_file.to_string_lossy().to_string();

    if use_nvenc {
        let (args_nvenc, total_dur) =
            build_concat_clips_args(&probed, tw, th, &out_str, "h264_nvenc")?;
        if run_ffmpeg_export_once(&args_nvenc, proj_dir, total_dur, &on_progress)
            .await
            .is_ok()
        {
            cleanup_old_edited_videos(proj_dir, &out_file);
            let out_probe = probe_media(&out_file).await?;
            return Ok((out_str, out_probe));
        }
    }

    let (args_x264, total_dur) = build_concat_clips_args(&probed, tw, th, &out_str, "libx264")?;
    run_ffmpeg_export_once(&args_x264, proj_dir, total_dur, &on_progress).await?;
    cleanup_old_edited_videos(proj_dir, &out_file);
    let out_probe = probe_media(&out_file).await?;
    Ok((out_str, out_probe))
}

pub(crate) fn cleanup_old_edited_videos(proj_dir: &Path, keep: &Path) {
    if let Ok(entries) = std::fs::read_dir(proj_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p != keep {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if (name.starts_with("edited_timeline_")
                        || name.starts_with("delogo_")
                        || name.starts_with(".ckh_delogo_tmp_")
                        || name == "delogo_clean.mp4")
                        && name.ends_with(".mp4")
                    {
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
        }
    }
}

pub fn build_blur_shapes_filter_chain(
    blur_mask_indices: &[(usize, Option<usize>, &BlurShapeConfig)],
    probe: &MediaProbeInfo,
    initial_v: &str,
) -> (Vec<String>, String, bool) {
    let mut filter_parts = Vec::new();
    let mut current_v = initial_v.to_string();
    let mut video_filtered = false;
    let vw = probe.width.max(16);
    let vh = probe.height.max(16);

    for (k, mask_idx, bs) in blur_mask_indices {
        let (bx, by, bw, bh) = compute_blur_box_geom(bs, probe.width, probe.height);
        let shape = bs.shape.trim();
        let enable_suffix = if bs.end_sec > bs.start_sec && bs.end_sec > 0.0 {
            format!(
                ":enable='between(t,{:.3},{:.3})'",
                bs.start_sec.max(0.0),
                bs.end_sec
            )
        } else {
            String::new()
        };

        if shape == "delogo" {
            // Clamp strictly inside [1..W-1, 1..H-1] so FFmpeg delogo has clean 1px border samples.
            let dx = bx.max(1).min(vw.saturating_sub(3));
            let dy = by.max(1).min(vh.saturating_sub(3));
            let dw = bw.min(vw.saturating_sub(1).saturating_sub(dx)).max(2);
            let dh = bh.min(vh.saturating_sub(1).saturating_sub(dy)).max(2);
            filter_parts.push(format!(
                "{current_v}delogo=x={dx}:y={dy}:w={dw}:h={dh}:show=0{enable_suffix}[v_bshape_{k}]"
            ));
        } else if shape == "stretch" {
            // Sample clean 4px horizontal strips immediately above & below the subtitle box and stretch vertically.
            let top_h = 4.min(by.max(1));
            let top_y = by.saturating_sub(top_h);
            let bot_y = (by + bh).min(vh.saturating_sub(1));
            let bot_h = 4.min(vh.saturating_sub(bot_y).max(1));
            let sigma = (bs.blur_strength as f32 / 8.0).clamp(0.5, 4.0);
            filter_parts.push(format!(
                "{current_v}split=3[vm_{k}][vtop_{k}][vbot_{k}];[vtop_{k}]crop={bw}:{top_h}:{bx}:{top_y}[st_{k}];[vbot_{k}]crop={bw}:{bot_h}:{bx}:{bot_y}[sb_{k}];[st_{k}][sb_{k}]vstack=inputs=2,scale={bw}:{bh}:flags=bilinear,gblur=sigma={sigma:.1}[vb_{k}];[vm_{k}][vb_{k}]overlay={bx}:{by}{enable_suffix}[v_bshape_{k}]"
            ));
        } else {
            let blur_r = bs.blur_strength.clamp(2, 40).min((bw.min(bh) / 2).max(2));
            let tint = bs.tint_opacity.clamp(0.0, 0.85);
            let tint_chain = if tint > 0.01 {
                format!(",drawbox=x=0:y=0:w=iw:h=ih:color=black@{tint:.2}:t=fill")
            } else {
                String::new()
            };

            if let Some(m_idx) = mask_idx {
                filter_parts.push(format!(
                    "{current_v}split=2[vm_{k}][vt_{k}];[vt_{k}]crop={bw}:{bh}:{bx}:{by},boxblur={blur_r}:2{tint_chain},format=rgba[vbc_{k}];[{m_idx}:v]format=gray[bmask_{k}];[vbc_{k}][bmask_{k}]alphamerge[vb_{k}];[vm_{k}][vb_{k}]overlay={bx}:{by}{enable_suffix}[v_bshape_{k}]"
                ));
            } else {
                filter_parts.push(format!(
                    "{current_v}split=2[vm_{k}][vt_{k}];[vt_{k}]crop={bw}:{bh}:{bx}:{by},boxblur={blur_r}:2{tint_chain}[vb_{k}];[vm_{k}][vb_{k}]overlay={bx}:{by}{enable_suffix}[v_bshape_{k}]"
                ));
            }
        }
        current_v = format!("[v_bshape_{k}]");
        video_filtered = true;
    }

    (filter_parts, current_v, video_filtered)
}

pub fn compute_blur_box_geom(shape: &BlurShapeConfig, video_w: u32, video_h: u32) -> (u32, u32, u32, u32) {
    let vw = video_w.max(16);
    let vh = video_h.max(16);
    let raw_bw = ((vw as f32 * shape.w_pct.clamp(2.0, 98.0) / 100.0).round() as u32).clamp(16, vw);
    let raw_bh = ((vh as f32 * shape.h_pct.clamp(2.0, 98.0) / 100.0).round() as u32).clamp(16, vh);
    let bw = ((raw_bw / 2) * 2).max(16).min(vw);
    let bh = ((raw_bh / 2) * 2).max(16).min(vh);
    let cx = (vw as f32 * shape.x_pct.clamp(1.0, 99.0) / 100.0).round() as i32;
    let cy = (vh as f32 * shape.y_pct.clamp(1.0, 99.0) / 100.0).round() as i32;
    let bx = (cx - (bw as i32 / 2)).clamp(0, (vw - bw) as i32) as u32;
    let by = (cy - (bh as i32 / 2)).clamp(0, (vh - bh) as i32) as u32;
    (bx, by, bw, bh)
}

pub fn generate_shape_alpha_pgm(shape: &str, width: u32, height: u32) -> Vec<u8> {
    let w = width.max(2);
    let h = height.max(2);
    let mut bytes = format!("P5\n{w} {h}\n255\n").into_bytes();
    bytes.reserve((w * h) as usize);

    let wf = w as f32;
    let hf = h as f32;
    let rx = wf * 0.5;
    let ry = hf * 0.5;
    let feather_border = (wf.min(hf) * 0.22).max(2.0);
    let round_r = (wf.min(hf) * 0.22).max(2.0);

    for y in 0..h {
        let py = y as f32 + 0.5;
        let dy_edge = y.min(h - 1 - y) as f32;
        for x in 0..w {
            let px = x as f32 + 0.5;
            let cov = match shape {
                "ellipse" => {
                    let dx = (px - rx) / rx;
                    let dy = (py - ry) / ry;
                    let d = (dx * dx + dy * dy).sqrt();
                    let edge = (2.0 / rx.min(ry)).clamp(0.02, 0.25);
                    if d >= 1.0 {
                        0.0
                    } else if d <= 1.0 - edge {
                        1.0
                    } else {
                        ((1.0 - d) / edge).clamp(0.0, 1.0)
                    }
                }
                "feather" => {
                    let dx_edge = x.min(w - 1 - x) as f32;
                    let tx = (dx_edge / feather_border).clamp(0.0, 1.0);
                    let ty = (dy_edge / feather_border).clamp(0.0, 1.0);
                    let sx = tx * tx * (3.0 - 2.0 * tx);
                    let sy = ty * ty * (3.0 - 2.0 * ty);
                    sx * sy
                }
                _ => {
                    // "rounded" and fallback rounded pill
                    let qx = (px - rx).abs() - (rx - round_r);
                    let qy = (py - ry).abs() - (ry - round_r);
                    let out_dist = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - round_r;
                    ((-out_dist + 0.75) / 1.5).clamp(0.0, 1.0)
                }
            };
            bytes.push((cov * 255.0).round().clamp(0.0, 255.0) as u8);
        }
    }
    bytes
}

pub fn build_export_filter_and_args(
    cfg: &VideoExportConfig,
    probe: &MediaProbeInfo,
    temp_srt_filename: Option<&str>,
    encoder: &str,
) -> Result<Vec<String>> {
    let mut args = vec!["-y".to_string(), "-i".to_string(), cfg.input_video_path.clone()];
    let mut next_idx = 1usize;

    let logo_idx = if let Some(ref logo) = cfg.logo {
        if logo.enabled && !logo.image_path.trim().is_empty() {
            args.push("-i".to_string());
            args.push(logo.image_path.clone());
            let idx = next_idx;
            next_idx += 1;
            Some(idx)
        } else {
            None
        }
    } else {
        None
    };

    let dub_idx = if let Some(ref dub_path) = cfg.dub_wav_path {
        if !dub_path.trim().is_empty() {
            args.push("-i".to_string());
            args.push(dub_path.clone());
            let idx = next_idx;
            next_idx += 1;
            Some(idx)
        } else {
            None
        }
    } else {
        None
    };

    let bg_idx = if let Some(ref bg_path) = cfg.bg_audio_path {
        if !bg_path.trim().is_empty() {
            args.push("-i".to_string());
            args.push(bg_path.clone());
            let idx = next_idx;
            next_idx += 1;
            Some(idx)
        } else {
            None
        }
    } else {
        None
    };

    let sub_img_idx = if cfg.hardsub.enabled
        && cfg.hardsub.bg_mode == "image"
        && !cfg.hardsub.bg_image_path.trim().is_empty()
    {
        args.push("-i".to_string());
        args.push(cfg.hardsub.bg_image_path.clone());
        let idx = next_idx;
        next_idx += 1;
        Some(idx)
    } else {
        None
    };

    let mut extra_indices = Vec::new();
    for track in &cfg.extra_audios {
        if track.path.trim().is_empty() {
            continue;
        }
        if track.loop_track {
            args.push("-stream_loop".to_string());
            args.push("-1".to_string());
        }
        args.push("-i".to_string());
        args.push(track.path.clone());
        extra_indices.push((next_idx, track));
        next_idx += 1;
    }

    let mut blur_mask_indices: Vec<(usize, Option<usize>, &BlurShapeConfig)> = Vec::new();
    if probe.width >= 64 && probe.height >= 64 {
        for (i, bs) in cfg.blur_shapes.iter().enumerate() {
            if !bs.enabled {
                continue;
            }
            let shape = bs.shape.trim();
            let needs_mask = !matches!(shape, "rect" | "delogo" | "stretch");
            let mask_idx = if needs_mask {
                args.push("-i".to_string());
                args.push(format!("blur_mask_{i}.pgm"));
                let idx = next_idx;
                next_idx += 1;
                Some(idx)
            } else {
                None
            };
            blur_mask_indices.push((i, mask_idx, bs));
        }
    }

    let mut filter_parts = Vec::new();
    let mut current_v = "[0:v]".to_string();
    let (blur_parts, next_v, blur_filtered) =
        build_blur_shapes_filter_chain(&blur_mask_indices, probe, &current_v);
    filter_parts.extend(blur_parts);
    current_v = next_v;
    let mut video_filtered = blur_filtered;

    if let (Some(l_idx), Some(ref logo)) = (logo_idx, &cfg.logo) {
        let logo_w = ((probe.width as f32 * logo.scale_pct.clamp(2.0, 90.0) / 100.0).round() as u32)
            .max(16);
        let opacity = logo.opacity.clamp(0.05, 1.0);
        filter_parts.push(format!(
            "[{l_idx}:v]format=rgba,colorchannelmixer=aa={opacity:.2},scale={logo_w}:-1[logo_s]"
        ));

        let (x_expr, y_expr) = match (logo.x_pct, logo.y_pct) {
            (Some(xp), Some(yp)) => (
                format!("'clip(W*{:.4}-w/2,0,W-w)'", xp.clamp(0.0, 100.0) / 100.0),
                format!("'clip(H*{:.4}-h/2,0,H-h)'", yp.clamp(0.0, 100.0) / 100.0),
            ),
            _ => match logo.position.as_str() {
                "top-left" => ("20".to_string(), "20".to_string()),
                "top-right" => ("W-w-20".to_string(), "20".to_string()),
                "bottom-left" => ("20".to_string(), "H-h-20".to_string()),
                "center" => ("(W-w)/2".to_string(), "(H-h)/2".to_string()),
                _ => ("W-w-20".to_string(), "H-h-20".to_string()), // bottom-right default
            },
        };
        let end_t = if logo.end_sec <= 0.0 || logo.end_sec <= logo.start_sec {
            probe.duration_sec + 1.0
        } else {
            logo.end_sec
        };
        let start_t = logo.start_sec.max(0.0);
        filter_parts.push(format!(
            "{current_v}[logo_s]overlay={x_expr}:{y_expr}:enable='between(t,{start_t:.3},{end_t:.3})'[v_logo]"
        ));
        current_v = "[v_logo]".to_string();
        video_filtered = true;
    }

    if cfg.hardsub.enabled {
        let bg_mode = cfg.hardsub.bg_mode.trim();
        let is_delogo_bg = bg_mode == "delogo" || bg_mode == "stretch";
        let want_blur = !is_delogo_bg
            && (bg_mode == "blur" || cfg.hardsub.blur_under)
            && probe.width >= 64
            && probe.height >= 64;

        if is_delogo_bg && probe.width >= 64 && probe.height >= 64 {
            let vw = probe.width.max(16);
            let vh = probe.height.max(16);
            let raw_bw = ((vw as f32 * cfg.hardsub.mask_w_pct.clamp(10.0, 98.0) / 100.0).round() as u32)
                .clamp(32, vw);
            let raw_bh = ((vh as f32 * cfg.hardsub.mask_h_pct.clamp(3.0, 40.0) / 100.0).round() as u32)
                .clamp(16, vh);
            let bw = ((raw_bw / 2) * 2).max(16).min(vw);
            let bh = ((raw_bh / 2) * 2).max(16).min(vh);
            let cx = (vw as f32 * cfg.hardsub.pos_x_pct.clamp(5.0, 95.0) / 100.0).round() as i32;
            let cy = (vh as f32 * cfg.hardsub.pos_y_pct.clamp(5.0, 95.0) / 100.0).round() as i32;
            let bx = (cx - (bw as i32 / 2)).clamp(0, (vw - bw) as i32) as u32;
            let by = (cy - (bh as i32 / 2)).clamp(0, (vh - bh) as i32) as u32;
            let enable_suffix = if cfg.hardsub.mask_always {
                String::new()
            } else if let Some(expr) = build_balanced_enable_expr(&cfg.segments, 0.30) {
                format!(":enable='{expr}'")
            } else {
                String::new()
            };

            if bg_mode == "delogo" {
                let dx = bx.max(1).min(vw.saturating_sub(3));
                let dy = by.max(1).min(vh.saturating_sub(3));
                let dw = bw.min(vw.saturating_sub(1).saturating_sub(dx)).max(2);
                let dh = bh.min(vh.saturating_sub(1).saturating_sub(dy)).max(2);
                filter_parts.push(format!(
                    "{current_v}delogo=x={dx}:y={dy}:w={dw}:h={dh}:show=0{enable_suffix}[v_preass]"
                ));
            } else {
                let top_h = 4.min(by.max(1));
                let top_y = by.saturating_sub(top_h);
                let bot_y = (by + bh).min(vh.saturating_sub(1));
                let bot_h = 4.min(vh.saturating_sub(bot_y).max(1));
                filter_parts.push(format!(
                    "{current_v}split=3[v_main][v_st_top][v_st_bot];[v_st_top]crop={bw}:{top_h}:{bx}:{top_y}[st_top];[v_st_bot]crop={bw}:{bot_h}:{bx}:{bot_y}[st_bot];[st_top][st_bot]vstack=inputs=2,scale={bw}:{bh}:flags=bilinear,gblur=sigma=1.5[v_st_fill];[v_main][v_st_fill]overlay={bx}:{by}{enable_suffix}[v_preass]"
                ));
            }
            current_v = "[v_preass]".to_string();
            video_filtered = true;
        } else if want_blur {
            let is_img = sub_img_idx.is_some();
            let pct_w = if is_img {
                cfg.hardsub.mask_w_pct.max(cfg.hardsub.banner_scale_pct * 0.85)
            } else {
                cfg.hardsub.mask_w_pct
            };
            let ref_x = if is_img {
                cfg.hardsub.banner_x_pct
            } else {
                cfg.hardsub.pos_x_pct
            };
            let ref_y = if is_img {
                cfg.hardsub.banner_y_pct
            } else {
                cfg.hardsub.pos_y_pct
            };
            let raw_bw = ((probe.width as f32 * pct_w.clamp(10.0, 98.0) / 100.0).round() as u32)
                .clamp(32, probe.width);
            let raw_bh = ((probe.height as f32 * cfg.hardsub.mask_h_pct.clamp(3.0, 40.0) / 100.0)
                .round() as u32)
                .clamp(16, probe.height);
            let bw = ((raw_bw / 2) * 2).max(16).min(probe.width);
            let bh = ((raw_bh / 2) * 2).max(16).min(probe.height);
            let cx = (probe.width as f32 * ref_x.clamp(5.0, 95.0) / 100.0).round() as i32;
            let cy = (probe.height as f32 * ref_y.clamp(5.0, 95.0) / 100.0).round() as i32;
            let bx = (cx - (bw as i32 / 2)).clamp(0, (probe.width - bw) as i32) as u32;
            let by = (cy - (bh as i32 / 2)).clamp(0, (probe.height - bh) as i32) as u32;
            let blur_r = (bh.min(bw) / 4).clamp(2, 16);
            let blur_out = if is_img { "[v_blur]" } else { "[v_preass]" };

            filter_parts.push(format!(
                "{current_v}split=2[v_main][v_tmp];[v_tmp]crop={bw}:{bh}:{bx}:{by},boxblur={blur_r}:2[v_bl];[v_main][v_bl]overlay={bx}:{by}{blur_out}"
            ));
            current_v = blur_out.to_string();
            video_filtered = true;
        }

        if let Some(s_idx) = sub_img_idx {
            let bw = ((probe.width as f32 * cfg.hardsub.banner_scale_pct.clamp(10.0, 100.0)
                / 100.0)
                .round() as u32)
                .max(32);
            let bx_f = cfg.hardsub.banner_x_pct.clamp(0.0, 100.0) / 100.0;
            let by_f = cfg.hardsub.banner_y_pct.clamp(0.0, 100.0) / 100.0;
            let alpha = cfg.hardsub.bg_opacity.clamp(0.05, 1.0);
            filter_parts.push(format!(
                "[{s_idx}:v]format=rgba,colorchannelmixer=aa={alpha:.2},scale={bw}:-1[sub_plate]"
            ));
            let enable_suffix = if cfg.hardsub.mask_always {
                String::new()
            } else if let Some(expr) = build_balanced_enable_expr(&cfg.segments, 0.30) {
                format!(":enable='{expr}'")
            } else {
                String::new()
            };
            filter_parts.push(format!(
                "{current_v}[sub_plate]overlay='clip(W*{bx_f:.4}-w/2,0,W-w)':'clip(H*{by_f:.4}-h/2,0,H-h)'{enable_suffix}[v_preass]"
            ));
            current_v = "[v_preass]".to_string();
            video_filtered = true;
        }

        if let Some(ass_name) = temp_srt_filename {
            filter_parts.push(format!("{current_v}ass='{ass_name}'[v_out]"));
            current_v = "[v_out]".to_string();
            video_filtered = true;
        }
    }

    // Audio mix pads
    let mut audio_pads = Vec::new();
    if cfg.orig_audio_volume > 0.001 {
        if let Some(b_idx) = bg_idx {
            filter_parts.push(format!(
                "[{b_idx}:a]volume={:.3}[a_orig]",
                cfg.orig_audio_volume.clamp(0.0, 2.0)
            ));
            audio_pads.push("[a_orig]".to_string());
        } else if probe.has_audio {
            filter_parts.push(format!(
                "[0:a]volume={:.3}[a_orig]",
                cfg.orig_audio_volume.clamp(0.0, 2.0)
            ));
            audio_pads.push("[a_orig]".to_string());
        }
    }
    if let Some(d_idx) = dub_idx {
        filter_parts.push(format!(
            "[{d_idx}:a]volume={:.3}[a_dub]",
            cfg.dub_audio_volume.clamp(0.0, 3.0)
        ));
        audio_pads.push("[a_dub]".to_string());
    }
    let vid_dur = probe.duration_sec.max(0.5);
    for (i, (a_idx, track)) in extra_indices.iter().enumerate() {
        let delay_ms = (track.start_sec.max(0.0) * 1000.0).round() as u64;
        let vol = track.volume.clamp(0.0, 3.0);
        let pad = format!("[a_ex_{i}]");
        filter_parts.push(format!(
            "[{a_idx}:a]atrim=0:{vid_dur:.3},asetpts=PTS-STARTPTS,volume={vol:.3},adelay={delay_ms}:all=1{pad}"
        ));
        audio_pads.push(pad);
    }

    let has_out_audio = !audio_pads.is_empty();
    if audio_pads.len() > 1 {
        let inputs = audio_pads.len();
        filter_parts.push(format!(
            "{}amix=inputs={inputs}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.97[a_out]",
            audio_pads.join("")
        ));
    } else if audio_pads.len() == 1 {
        filter_parts.push(format!("{}alimiter=limit=0.97[a_out]", audio_pads[0]));
    }

    if video_filtered && (probe.width % 2 != 0 || probe.height % 2 != 0) {
        filter_parts.push(format!("{current_v}scale=trunc(iw/2)*2:trunc(ih/2)*2[v_even]"));
        current_v = "[v_even]".to_string();
    }

    if !filter_parts.is_empty() {
        args.push("-filter_complex".to_string());
        args.push(filter_parts.join(";"));
        args.push("-map".to_string());
        if video_filtered {
            args.push(current_v);
        } else {
            args.push("0:v:0".to_string());
        }
        if has_out_audio {
            args.push("-map".to_string());
            args.push("[a_out]".to_string());
        }
    } else {
        args.push("-map".to_string());
        args.push("0:v:0".to_string());
        if probe.has_audio {
            args.push("-map".to_string());
            args.push("0:a:0".to_string());
        }
    }

    if !video_filtered {
        args.extend(["-c:v".to_string(), "copy".to_string()]);
    } else {
        append_video_encoder_args(&mut args, encoder);
    }

    args.extend([
        "-c:a".to_string(),
        "aac".to_string(),
        "-b:a".to_string(),
        "192k".to_string(),
        "-ar".to_string(),
        "48000".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        "-progress".to_string(),
        "pipe:1".to_string(),
        cfg.output_video_path.clone(),
    ]);

    Ok(args)
}

async fn run_ffmpeg_export_once<F>(
    args: &[String],
    work_dir: &Path,
    duration_sec: f64,
    on_progress: &F,
) -> Result<()>
where
    F: Fn(ProgressEvent) + Send + Sync,
{
    let ffmpeg_bin = crate::models::resolve_tool_bin("ffmpeg");
    let mut cmd = Command::new(&ffmpeg_bin);
    configure_tokio_cmd_no_window(&mut cmd);
    cmd.current_dir(work_dir)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().context("Failed to spawn ffmpeg for export")?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();

    let err_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        let mut buf = String::new();
        while let Ok(Some(l)) = lines.next_line().await {
            buf.push_str(&l);
            buf.push('\n');
        }
        buf
    });

    let total_ms = (duration_sec.max(1.0) * 1000.0) as usize;
    let mut lines = BufReader::new(stdout).lines();
    while let Some(line) = lines.next_line().await? {
        if let Some(us_str) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = us_str.trim().parse::<u64>() {
                let done_ms = ((us / 1000) as usize).min(total_ms);
                let pct = ((done_ms as f64 / total_ms as f64) * 100.0).min(100.0);
                on_progress(ProgressEvent {
                    stage: "export".to_string(),
                    done: done_ms,
                    total: total_ms,
                    message: format!("Đang xuất MP4: {pct:.0}%"),
                });
            }
        }
    }

    let status = child.wait().await?;
    let stderr_txt = err_task.await.unwrap_or_default();
    if !status.success() {
        return Err(anyhow!("FFmpeg exited with {status}: {stderr_txt}"));
    }
    Ok(())
}

pub async fn export_final_video<F>(
    cfg: &VideoExportConfig,
    work_dir: &Path,
    on_progress: F,
) -> Result<String>
where
    F: Fn(ProgressEvent) + Send + Sync,
{
    tokio::fs::create_dir_all(work_dir).await?;
    if let Some(out_parent) = Path::new(&cfg.output_video_path).parent() {
        if !out_parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(out_parent).await?;
        }
    }
    let probe = probe_media(Path::new(&cfg.input_video_path)).await?;

    if probe.width >= 64 && probe.height >= 64 {
        for (i, bs) in cfg.blur_shapes.iter().enumerate() {
            if !bs.enabled || matches!(bs.shape.trim(), "rect" | "delogo" | "stretch") {
                continue;
            }
            let (_, _, bw, bh) = compute_blur_box_geom(bs, probe.width, probe.height);
            let pgm = generate_shape_alpha_pgm(bs.shape.trim(), bw, bh);
            let mask_path = work_dir.join(format!("blur_mask_{i}.pgm"));
            tokio::fs::write(&mask_path, &pgm).await?;
        }
    }

    let has_visible_subs = cfg.segments.iter().any(|s| !s.hide_sub);
    let temp_ass_name = if cfg.hardsub.enabled && has_visible_subs {
        let ass_content = generate_styled_ass(
            &cfg.segments,
            &cfg.hardsub,
            probe.width,
            probe.height,
            probe.duration_sec,
        );
        let ass_path = work_dir.join("hardsub_temp.ass");
        tokio::fs::write(&ass_path, ass_content.as_bytes()).await?;
        Some("hardsub_temp.ass")
    } else {
        None
    };

    let primary_enc = if cfg.use_nvenc { "h264_nvenc" } else { "libx264" };
    let args = build_export_filter_and_args(cfg, &probe, temp_ass_name, primary_enc)?;

    on_progress(ProgressEvent {
        stage: "export".to_string(),
        done: 0,
        total: 100,
        message: format!("Đang render MP4 bằng {primary_enc}..."),
    });

    let res = run_ffmpeg_export_once(&args, work_dir, probe.duration_sec, &on_progress).await;
    if res.is_err() && cfg.use_nvenc {
        on_progress(ProgressEvent {
            stage: "export".to_string(),
            done: 0,
            total: 100,
            message: "NVENC không khả dụng, tự chuyển sang libx264...".to_string(),
        });
        let fallback_args = build_export_filter_and_args(cfg, &probe, temp_ass_name, "libx264")?;
        run_ffmpeg_export_once(&fallback_args, work_dir, probe.duration_sec, &on_progress).await?;
    } else {
        res?;
    }

    Ok(cfg.output_video_path.clone())
}

fn build_delogo_bake_args(
    input_path: &Path,
    output_path: &Path,
    shapes: &[BlurShapeConfig],
    probe: &MediaProbeInfo,
    encoder: &str,
) -> Result<Vec<String>> {
    let mut args = vec![
        "-y".to_string(),
        "-v".to_string(),
        "error".to_string(),
        "-i".to_string(),
        input_path.to_string_lossy().to_string(),
    ];

    let mut blur_mask_indices: Vec<(usize, Option<usize>, &BlurShapeConfig)> = Vec::new();
    let mut next_idx = 1usize;
    if probe.width >= 64 && probe.height >= 64 {
        for (i, bs) in shapes.iter().enumerate() {
            if !bs.enabled {
                continue;
            }
            let shape = bs.shape.trim();
            let needs_mask = !matches!(shape, "rect" | "delogo" | "stretch");
            let mask_idx = if needs_mask {
                args.push("-i".to_string());
                args.push(format!("blur_mask_{i}.pgm"));
                let idx = next_idx;
                next_idx += 1;
                Some(idx)
            } else {
                None
            };
            blur_mask_indices.push((i, mask_idx, bs));
        }
    }

    let (filter_parts, current_v, video_filtered) =
        build_blur_shapes_filter_chain(&blur_mask_indices, probe, "[0:v]");

    if !video_filtered {
        return Err(anyhow!("Chưa có vùng xóa sub/làm mờ nào được bật."));
    }

    args.push("-filter_complex".to_string());
    args.push(filter_parts.join(";"));
    args.push("-map".to_string());
    args.push(current_v);
    if probe.has_audio {
        args.push("-map".to_string());
        args.push("0:a:0".to_string());
        args.push("-c:a".to_string());
        args.push("copy".to_string());
    }
    append_video_encoder_args(&mut args, encoder);
    args.extend([
        "-movflags".to_string(),
        "+faststart".to_string(),
        "-progress".to_string(),
        "pipe:1".to_string(),
        output_path.to_string_lossy().to_string(),
    ]);

    Ok(args)
}

pub async fn apply_delogo_shapes_to_video<F>(
    input_path: &Path,
    output_path: &Path,
    shapes: &[BlurShapeConfig],
    use_nvenc: bool,
    work_dir: &Path,
    on_progress: F,
) -> Result<MediaProbeInfo>
where
    F: Fn(ProgressEvent) + Send + Sync,
{
    tokio::fs::create_dir_all(work_dir).await?;
    let probe = probe_media(input_path).await?;

    if probe.width >= 64 && probe.height >= 64 {
        for (i, bs) in shapes.iter().enumerate() {
            if !bs.enabled || matches!(bs.shape.trim(), "rect" | "delogo" | "stretch") {
                continue;
            }
            let (_, _, bw, bh) = compute_blur_box_geom(bs, probe.width, probe.height);
            let pgm = generate_shape_alpha_pgm(bs.shape.trim(), bw, bh);
            let mask_path = work_dir.join(format!("blur_mask_{i}.pgm"));
            tokio::fs::write(&mask_path, &pgm).await?;
        }
    }

    let primary_enc = if use_nvenc { "h264_nvenc" } else { "libx264" };
    let args = build_delogo_bake_args(input_path, output_path, shapes, &probe, primary_enc)?;

    on_progress(ProgressEvent {
        stage: "delogo".to_string(),
        done: 0,
        total: 100,
        message: format!("Đang áp dụng xóa sub vào video bằng {primary_enc}..."),
    });

    let res = run_ffmpeg_export_once(&args, work_dir, probe.duration_sec, &on_progress).await;
    if res.is_err() && use_nvenc {
        on_progress(ProgressEvent {
            stage: "delogo".to_string(),
            done: 0,
            total: 100,
            message: "NVENC không khả dụng, tự chuyển sang libx264...".to_string(),
        });
        let fallback_args = build_delogo_bake_args(input_path, output_path, shapes, &probe, "libx264")?;
        run_ffmpeg_export_once(&fallback_args, work_dir, probe.duration_sec, &on_progress).await?;
    } else {
        res?;
    }

    probe_media(output_path).await
}

fn collect_sorted_thumbs(dir: &Path) -> Vec<String> {
    let mut paths = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("thumb_") && name.ends_with(".jpg") {
                        paths.push(p.to_string_lossy().to_string());
                    }
                }
            }
        }
    }
    paths.sort();
    paths
}

pub async fn extract_video_filmstrip(
    video_path: &Path,
    cache_root: &Path,
    count: u32,
) -> Result<Vec<String>> {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let meta_len = std::fs::metadata(video_path).map(|m| m.len()).unwrap_or(0);
    let mut hasher = DefaultHasher::new();
    video_path.to_string_lossy().hash(&mut hasher);
    meta_len.hash(&mut hasher);
    let cache_dir = cache_root
        .join("filmstrips")
        .join(format!("{:016x}", hasher.finish()));

    let cached = collect_sorted_thumbs(&cache_dir);
    if !cached.is_empty() {
        return Ok(cached);
    }

    if !video_path.is_file() {
        return Ok(Vec::new());
    }
    let _ = tokio::fs::create_dir_all(&cache_dir).await;

    let probe = match probe_media(video_path).await {
        Ok(p) => p,
        Err(_) => return Ok(Vec::new()),
    };
    let n = count.clamp(6, 24);
    let fps_val = (n as f64 / probe.duration_sec.max(1.0)).max(0.05);
    let vf = format!("fps={fps_val:.4},scale=128:-1");

    let ffmpeg_bin = crate::models::resolve_tool_bin("ffmpeg");
    let mut cmd = Command::new(&ffmpeg_bin);
    configure_tokio_cmd_no_window(&mut cmd);
    cmd.current_dir(&cache_dir)
        .arg("-y")
        .arg("-v")
        .arg("error")
        .arg("-i")
        .arg(video_path)
        .arg("-vf")
        .arg(&vf)
        .arg("-frames:v")
        .arg(n.to_string())
        .arg("-q:v")
        .arg("6")
        .arg("thumb_%03d.jpg");

    if let Ok(out) = cmd.output().await {
        if out.status.success() {
            return Ok(collect_sorted_thumbs(&cache_dir));
        }
    }
    Ok(Vec::new())
}

pub fn decode_base64_chunk(input: &str) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() / 4) * 3);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;

    for &byte in input.as_bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let val = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err(anyhow!("Ký tự base64 không hợp lệ: {}", byte as char)),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }

    Ok(out)
}

pub fn build_windows_mp4_normalize_args(
    input_path: &str,
    output_path: &str,
    encoder: &str,
) -> Vec<String> {
    let mut args = vec![
        "-y".to_string(),
        "-v".to_string(),
        "error".to_string(),
        "-i".to_string(),
        input_path.to_string(),
        "-vf".to_string(),
        "scale=trunc(iw/2)*2:trunc(ih/2)*2:in_range=full:out_range=limited:in_color_matrix=bt709:out_color_matrix=bt709,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv".to_string(),
        "-map".to_string(),
        "0:v:0".to_string(),
        "-map".to_string(),
        "0:a:0?".to_string(),
    ];
    append_video_encoder_args(&mut args, encoder);
    args.extend([
        "-c:a".to_string(),
        "aac".to_string(),
        "-b:a".to_string(),
        "192k".to_string(),
        "-ar".to_string(),
        "48000".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        output_path.to_string(),
    ]);
    args
}

pub async fn normalize_mp4_for_windows(input_path: &Path, output_path: &Path) -> Result<()> {
    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent).await?;
        }
    }
    let in_str = input_path.to_string_lossy().to_string();
    let out_str = output_path.to_string_lossy().to_string();
    let ffmpeg_bin = crate::models::resolve_tool_bin("ffmpeg");

    for encoder in ["h264_nvenc", "libx264"] {
        let args = build_windows_mp4_normalize_args(&in_str, &out_str, encoder);
        let mut cmd = Command::new(&ffmpeg_bin);
        configure_tokio_cmd_no_window(&mut cmd);
        cmd.args(&args);
        let out = cmd
            .output()
            .await
            .with_context(|| format!("Không chạy được FFmpeg ({encoder}) để chuẩn hóa MP4"))?;
        if out.status.success() {
            let meta = tokio::fs::metadata(output_path).await?;
            if meta.len() > 0 {
                return Ok(());
            }
        } else if encoder == "libx264" {
            return Err(anyhow!(
                "FFmpeg chuẩn hóa MP4 thất bại: {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }
    }

    Err(anyhow!("Không thể tạo file MP4 đầu ra hợp lệ"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ExtraAudioTrack, HardsubStyle, LogoOverlayConfig};

    #[test]
    fn test_build_export_filtergraph() {
        let cfg = VideoExportConfig {
            input_video_path: "D:/in.mp4".into(),
            output_video_path: "D:/out.mp4".into(),
            dub_wav_path: Some("D:/dub.wav".into()),
            bg_audio_path: None,
            orig_audio_volume: 0.15,
            dub_audio_volume: 1.0,
            logo: Some(LogoOverlayConfig {
                enabled: true,
                image_path: "D:/logo.png".into(),
                position: "top-right".into(),
                scale_pct: 12.0,
                opacity: 0.9,
                start_sec: 1.0,
                end_sec: 0.0,
                x_pct: None,
                y_pct: None,
            }),
            extra_audios: vec![ExtraAudioTrack {
                id: "bgm1".into(),
                path: "D:/bgm.mp3".into(),
                volume: 0.25,
                start_sec: 2.0,
                loop_track: true,
            }],
            hardsub: HardsubStyle {
                enabled: true,
                ..Default::default()
            },
            segments: vec![],
            use_nvenc: true,
            blur_shapes: vec![],
        };
        let probe = MediaProbeInfo {
            duration_sec: 60.0,
            width: 1920,
            height: 1080,
            has_audio: true,
        };
        let args = build_export_filter_and_args(&cfg, &probe, Some("hardsub_temp.ass"), "h264_nvenc")
            .unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("-stream_loop -1 -i D:/bgm.mp3"));
        assert!(joined.contains("scale=230:-1[logo_s]"));
        assert!(joined.contains("overlay=W-w-20:20:enable='between(t,1.000,61.000)'"));
        assert!(joined.contains("ass='hardsub_temp.ass'"));
        assert!(joined.contains("amix=inputs=3:duration=longest:dropout_transition=0:normalize=0"));
        assert!(joined.contains("adelay=2000:all=1"));
        assert!(joined.contains("h264_nvenc"));
    }

    #[test]
    fn test_build_export_audio_only_filtergraph_uses_stream_copy() {
        let cfg = VideoExportConfig {
            input_video_path: "D:/in.mp4".into(),
            output_video_path: "D:/mp3/out.mp4".into(),
            dub_wav_path: Some("D:/dub.wav".into()),
            bg_audio_path: None,
            orig_audio_volume: 0.15,
            dub_audio_volume: 1.0,
            logo: Some(LogoOverlayConfig {
                enabled: false,
                image_path: "".into(),
                position: "top-right".into(),
                scale_pct: 12.0,
                opacity: 0.95,
                start_sec: 0.0,
                end_sec: 0.0,
                x_pct: None,
                y_pct: None,
            }),
            extra_audios: vec![],
            hardsub: HardsubStyle {
                enabled: false,
                ..Default::default()
            },
            segments: vec![],
            use_nvenc: true,
            blur_shapes: vec![],
        };
        let probe = MediaProbeInfo {
            duration_sec: 387.1,
            width: 1920,
            height: 1080,
            has_audio: true,
        };
        let args = build_export_filter_and_args(&cfg, &probe, None, "h264_nvenc").unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("-map 0:v:0 -map [a_out]"));
        assert!(joined.contains("-c:v copy"));
        assert!(!joined.contains("-map [0:v]"));
        assert!(!joined.contains("h264_nvenc"));
    }

    #[test]
    fn test_build_export_with_bg_novocals_and_blur_ass() {
        let mut hs = HardsubStyle::default();
        hs.bg_mode = "blur".into();
        let cfg = VideoExportConfig {
            input_video_path: "D:/in.mp4".into(),
            output_video_path: "D:/out_blur.mp4".into(),
            dub_wav_path: Some("D:/dub.wav".into()),
            bg_audio_path: Some("D:/no_vocals.wav".into()),
            orig_audio_volume: 0.4,
            dub_audio_volume: 1.0,
            logo: None,
            extra_audios: vec![],
            hardsub: hs,
            segments: vec![],
            use_nvenc: true,
            blur_shapes: vec![],
        };
        let probe = MediaProbeInfo {
            duration_sec: 60.0,
            width: 1920,
            height: 1080,
            has_audio: true,
        };
        let args = build_export_filter_and_args(&cfg, &probe, Some("hardsub_temp.ass"), "h264_nvenc")
            .unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("boxblur="));
        assert!(joined.contains("[v_preass]ass='hardsub_temp.ass'[v_out]"));
        // bg_audio_path becomes input #2 ([2:a]) instead of [0:a]
        assert!(joined.contains("[2:a]volume=0.400[a_orig]"));
        assert!(!joined.contains("[0:a]volume="));
    }

    #[test]
    fn test_build_balanced_enable_expr() {
        assert_eq!(build_balanced_enable_expr(&[], 0.3), None);
        let segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 1.0,
                end_sec: 2.0,
                original_text: "A".into(),
                translated_text: "Một".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 2.15,
                end_sec: 3.5,
                original_text: "B".into(),
                translated_text: "Hai".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 3,
                start_sec: 5.0,
                end_sec: 6.2,
                original_text: "C".into(),
                translated_text: "Ba".into(),
                ..Default::default()
            },
        ];
        let expr = build_balanced_enable_expr(&segs, 0.30).unwrap();
        assert_eq!(
            expr,
            "(between(t,1.000,3.500)+between(t,5.000,6.200))"
        );
    }

    #[test]
    fn test_build_export_with_custom_sub_banner_image() {
        let mut hs = HardsubStyle::default();
        hs.bg_mode = "image".into();
        hs.bg_image_path = "D:/sub_banner.png".into();
        hs.banner_x_pct = 50.0;
        hs.banner_y_pct = 86.0;
        hs.banner_scale_pct = 80.0;
        hs.bg_opacity = 0.95;
        hs.blur_under = true;
        hs.mask_always = false;

        let cfg = VideoExportConfig {
            input_video_path: "D:/in.mp4".into(),
            output_video_path: "D:/out_banner.mp4".into(),
            dub_wav_path: Some("D:/dub.wav".into()),
            bg_audio_path: None,
            orig_audio_volume: 0.2,
            dub_audio_volume: 1.0,
            logo: Some(LogoOverlayConfig {
                enabled: true,
                image_path: "D:/logo.png".into(),
                position: "top-right".into(),
                scale_pct: 12.0,
                opacity: 1.0,
                start_sec: 0.0,
                end_sec: 0.0,
                x_pct: Some(82.5),
                y_pct: Some(14.0),
            }),
            extra_audios: vec![],
            hardsub: hs,
            segments: vec![SrtSegment {
                id: 1,
                start_sec: 1.2,
                end_sec: 4.0,
                original_text: "A".into(),
                translated_text: "Chào anh em".into(),
                ..Default::default()
            }],
            use_nvenc: true,
            blur_shapes: vec![],
        };
        let probe = MediaProbeInfo {
            duration_sec: 30.0,
            width: 1920,
            height: 1080,
            has_audio: true,
        };
        let args = build_export_filter_and_args(&cfg, &probe, Some("hardsub_temp.ass"), "h264_nvenc")
            .unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("-i D:/sub_banner.png"));
        assert!(joined.contains("overlay='clip(W*0.8250-w/2,0,W-w)':'clip(H*0.1400-h/2,0,H-h)'"));
        assert!(joined.contains("[3:v]format=rgba,colorchannelmixer=aa=0.95,scale=1536:-1[sub_plate]"));
        assert!(joined.contains("[v_blur][sub_plate]overlay='clip(W*0.5000-w/2,0,W-w)':'clip(H*0.8600-h/2,0,H-h)':enable='between(t,1.200,4.000)'[v_preass]"));
        assert!(joined.contains("[v_preass]ass='hardsub_temp.ass'[v_out]"));
    }

    #[test]
    fn test_build_concat_clips_args_multi_clip_with_silent_fallback() {
        let clips = vec![
            (
                VideoClipSegment {
                    id: "c1".into(),
                    source_path: "D:/part1.mp4".into(),
                    source_duration: 20.0,
                    trim_start: 1.5,
                    trim_end: 8.5,
                    width: 1920,
                    height: 1080,
                    has_audio: true,
                },
                MediaProbeInfo {
                    duration_sec: 20.0,
                    width: 1920,
                    height: 1080,
                    has_audio: true,
                },
            ),
            (
                VideoClipSegment {
                    id: "c2".into(),
                    source_path: "D:/part2.mp4".into(),
                    source_duration: 10.0,
                    trim_start: 0.0,
                    trim_end: 5.0,
                    width: 1280,
                    height: 720,
                    has_audio: false,
                },
                MediaProbeInfo {
                    duration_sec: 10.0,
                    width: 1280,
                    height: 720,
                    has_audio: false,
                },
            ),
        ];

        let (args, total_dur) =
            build_concat_clips_args(&clips, 1920, 1080, "D:/out_edit.mp4", "h264_nvenc").unwrap();
        assert!((total_dur - 12.0).abs() < 0.01);
        let joined = args.join(" ");
        assert!(joined.contains("-ss 1.500 -t 7.000 -i D:/part1.mp4"));
        assert!(joined.contains("-ss 0.000 -t 5.000 -i D:/part2.mp4"));
        assert!(joined.contains("scale=1920:1080:force_original_aspect_ratio=decrease"));
        assert!(joined.contains("anullsrc=channel_layout=stereo:sample_rate=44100:d=5.000[a1]"));
        assert!(joined.contains("[v0][a0][v1][a1]concat=n=2:v=1:a=1[v_cat][a_cat]"));
        assert!(joined.contains("h264_nvenc"));
    }

    #[test]
    fn test_generate_shape_alpha_pgm_and_blur_shape_filtergraph() {
        for shape in ["ellipse", "rounded", "feather"] {
            let pgm = generate_shape_alpha_pgm(shape, 64, 32);
            let header = format!("P5\n64 32\n255\n");
            assert!(pgm.starts_with(header.as_bytes()));
            let pixels = &pgm[header.len()..];
            assert_eq!(pixels.len(), 64 * 32);
            // Center pixel must be opaque white (255), top-left corner pixel must be transparent black (0)
            assert_eq!(pixels[16 * 64 + 32], 255, "center should be opaque for {shape}");
            assert_eq!(pixels[0], 0, "corner (0,0) should be transparent for {shape}");
        }

        let cfg = VideoExportConfig {
            input_video_path: "D:/in.mp4".into(),
            output_video_path: "D:/out_mask.mp4".into(),
            dub_wav_path: None,
            bg_audio_path: None,
            orig_audio_volume: 1.0,
            dub_audio_volume: 1.0,
            logo: None,
            extra_audios: vec![],
            hardsub: HardsubStyle {
                enabled: false,
                ..Default::default()
            },
            segments: vec![],
            use_nvenc: false,
            blur_shapes: vec![
                BlurShapeConfig {
                    id: "b0".into(),
                    enabled: true,
                    shape: "rect".into(),
                    x_pct: 20.0,
                    y_pct: 20.0,
                    w_pct: 25.0,
                    h_pct: 12.0,
                    blur_strength: 18,
                    tint_opacity: 0.25,
                    start_sec: 1.0,
                    end_sec: 5.0,
                },
                BlurShapeConfig {
                    id: "b1".into(),
                    enabled: true,
                    shape: "ellipse".into(),
                    x_pct: 75.0,
                    y_pct: 80.0,
                    w_pct: 20.0,
                    h_pct: 15.0,
                    blur_strength: 22,
                    tint_opacity: 0.0,
                    start_sec: 0.0,
                    end_sec: 0.0,
                },
            ],
        };
        let probe = MediaProbeInfo {
            duration_sec: 20.0,
            width: 1920,
            height: 1080,
            has_audio: true,
        };
        let args = build_export_filter_and_args(&cfg, &probe, None, "libx264").unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("-i blur_mask_1.pgm"));
        assert!(!joined.contains("blur_mask_0.pgm"));
        assert!(joined.contains("drawbox=x=0:y=0:w=iw:h=ih:color=black@0.25:t=fill"));
        assert!(joined.contains("enable='between(t,1.000,5.000)'[v_bshape_0]"));
        assert!(joined.contains("alphamerge[vb_1];[vm_1][vb_1]overlay="));
        assert!(joined.contains("-map [v_bshape_1]"));
    }

    #[test]
    fn test_delogo_and_stretch_filtergraph() {
        let cfg = VideoExportConfig {
            input_video_path: "D:/in.mp4".into(),
            output_video_path: "D:/out_delogo.mp4".into(),
            dub_wav_path: None,
            bg_audio_path: None,
            orig_audio_volume: 1.0,
            dub_audio_volume: 1.0,
            logo: None,
            extra_audios: vec![],
            hardsub: HardsubStyle {
                enabled: false,
                ..Default::default()
            },
            segments: vec![],
            use_nvenc: false,
            blur_shapes: vec![
                BlurShapeConfig {
                    id: "d0".into(),
                    enabled: true,
                    shape: "delogo".into(),
                    x_pct: 50.0,
                    y_pct: 95.0,
                    w_pct: 90.0,
                    h_pct: 12.0,
                    blur_strength: 0,
                    tint_opacity: 0.0,
                    start_sec: 1.0,
                    end_sec: 4.0,
                },
                BlurShapeConfig {
                    id: "s1".into(),
                    enabled: true,
                    shape: "stretch".into(),
                    x_pct: 50.0,
                    y_pct: 85.0,
                    w_pct: 68.0,
                    h_pct: 10.0,
                    blur_strength: 12,
                    tint_opacity: 0.0,
                    start_sec: 0.0,
                    end_sec: 0.0,
                },
            ],
        };
        let probe = MediaProbeInfo {
            duration_sec: 20.0,
            width: 1920,
            height: 1080,
            has_audio: true,
        };
        let args = build_export_filter_and_args(&cfg, &probe, None, "libx264").unwrap();
        let joined = args.join(" ");
        assert!(!joined.contains(".pgm"));
        assert!(joined.contains("delogo=x="));
        assert!(joined.contains(":show=0:enable='between(t,1.000,4.000)'[v_bshape_0]"));
        assert!(joined.contains("vstack=inputs=2,scale="));
        assert!(joined.contains(":flags=bilinear,gblur=sigma=1.5[vb_1];[vm_1][vb_1]overlay="));
        assert!(joined.contains("-map [v_bshape_1]"));
    }

    #[test]
    fn test_hardsub_delogo_background_mode_before_ass() {
        let mut hs = HardsubStyle::default();
        hs.enabled = true;
        hs.bg_mode = "delogo".into();
        hs.mask_w_pct = 68.0;
        hs.mask_h_pct = 8.0;
        hs.mask_always = false;

        let cfg = VideoExportConfig {
            input_video_path: "D:/in.mp4".into(),
            output_video_path: "D:/out_sub_delogo.mp4".into(),
            dub_wav_path: None,
            bg_audio_path: None,
            orig_audio_volume: 1.0,
            dub_audio_volume: 1.0,
            logo: None,
            extra_audios: vec![],
            hardsub: hs,
            segments: vec![SrtSegment {
                id: 1,
                start_sec: 1.0,
                end_sec: 3.0,
                original_text: "orig".into(),
                translated_text: "vi".into(),
                ..Default::default()
            }],
            use_nvenc: false,
            blur_shapes: vec![],
        };
        let probe = MediaProbeInfo {
            duration_sec: 10.0,
            width: 1920,
            height: 1080,
            has_audio: true,
        };
        let args = build_export_filter_and_args(&cfg, &probe, Some("hardsub_temp.ass"), "libx264").unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("delogo=x="));
        assert!(joined.contains(":show=0:enable='between(t,1.000,3.000)'[v_preass]"));
        assert!(joined.contains("[v_preass]ass='hardsub_temp.ass'[v_out]"));
    }

    #[test]
    fn test_decode_base64_and_windows_mp4_args() {
        assert_eq!(decode_base64_chunk("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64_chunk(" YWJj\nMTIz ").unwrap(), b"abc123");
        assert!(decode_base64_chunk("bad*chars").is_err());

        let args = build_windows_mp4_normalize_args("D:/raw.mp4", "D:/final.mp4", "libx264");
        let joined = args.join(" ");
        assert!(joined.contains("-pix_fmt yuv420p"));
        assert!(joined.contains("-color_primaries bt709"));
        assert!(joined.contains("-color_trc bt709"));
        assert!(joined.contains("-color_range tv"));
        assert!(joined.contains("-video_track_timescale 90000"));
        assert!(joined.contains("-movflags +faststart"));
        assert!(joined.contains("-ar 48000"));
    }
}
