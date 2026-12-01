use crate::ffmpeg_editor::probe_media;
use crate::models::SrtSegment;
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static UUID_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_uuid_upper() -> String {
    let seq = UUID_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64;
    let hi = nanos.wrapping_mul(6364136223846793005).wrapping_add(seq);
    let lo = (nanos ^ (seq.rotate_left(17)))
        .wrapping_mul(2862933555777941757)
        .wrapping_add(0x9E37_79B9_7F4A_7C15);
    format!(
        "{:08X}-{:04X}-4{:03X}-A{:03X}-{:012X}",
        (hi >> 32) as u32,
        ((hi >> 16) & 0xFFFF) as u16,
        (hi & 0x0FFF) as u16,
        ((lo >> 48) & 0x0FFF) as u16,
        lo & 0xFFFF_FFFF_FFFF
    )
}

fn now_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn now_us() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as i64
}

#[inline]
fn sec_to_us(sec: f64) -> i64 {
    (sec.max(0.0) * 1_000_000.0).round() as i64
}

#[inline]
fn slash_path(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

#[derive(Debug, Clone, Deserialize)]
pub struct CapCutExportRequest {
    pub project_name: String,
    pub video_path: String,
    pub master_wav_path: Option<String>,
    pub no_vocals_path: Option<String>,
    #[serde(default = "default_orig_vol")]
    pub orig_audio_volume: f64,
    #[serde(default = "default_dub_vol")]
    pub dub_audio_volume: f64,
    pub segments: Vec<SrtSegment>,
}

fn default_orig_vol() -> f64 {
    0.15
}
fn default_dub_vol() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize)]
pub struct CapCutExportResponse {
    pub draft_name: String,
    pub draft_dir: String,
    pub capcut_root: String,
    pub voice_clips: usize,
    pub subtitle_cues: usize,
}

pub fn resolve_capcut_paths() -> Result<(PathBuf, PathBuf)> {
    let local_app = std::env::var("LOCALAPPDATA")
        .context("Không tìm thấy biến môi trường LOCALAPPDATA trên Windows")?;
    let com_draft_dir = PathBuf::from(local_app)
        .join("CapCut")
        .join("User Data")
        .join("Projects")
        .join("com.lveditor.draft");

    let root_meta_path = com_draft_dir.join("root_meta_info.json");
    let mut draft_root = com_draft_dir.clone();

    if root_meta_path.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&root_meta_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(arr) = val.get("all_draft_store").and_then(|v| v.as_array()) {
                    for entry in arr {
                        if let Some(rp) = entry.get("draft_root_path").and_then(|v| v.as_str()) {
                            let trimmed = rp.trim();
                            if !trimmed.is_empty() && Path::new(trimmed).is_dir() {
                                draft_root = PathBuf::from(trimmed);
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    Ok((com_draft_dir, draft_root))
}

fn sanitize_draft_name(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').trim();
    if trimmed.is_empty() {
        "AI_Dubbing".to_string()
    } else {
        trimmed.to_string()
    }
}

fn pick_unique_draft_dir(draft_root: &Path, base_name: &str) -> (String, PathBuf) {
    let clean = sanitize_draft_name(base_name);
    let cand = draft_root.join(&clean);
    if !cand.exists() {
        return (clean, cand);
    }
    for idx in 2..=999 {
        let name = format!("{clean} ({idx})");
        let p = draft_root.join(&name);
        if !p.exists() {
            return (name, p);
        }
    }
    let ts_name = format!("{clean}_{}", now_sec());
    (ts_name.clone(), draft_root.join(ts_name))
}

fn wav_duration_us(path: &Path) -> Option<i64> {
    let reader = hound::WavReader::open(path).ok()?;
    let spec = reader.spec();
    let sr = spec.sample_rate.max(1) as f64;
    let sec = reader.duration() as f64 / sr;
    Some(sec_to_us(sec).max(100_000))
}

fn single_line_sub(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn escape_capcut_rich_text(text: &str) -> String {
    text.replace('<', "‹").replace('>', "›")
}

pub async fn export_to_capcut(req: CapCutExportRequest) -> Result<CapCutExportResponse> {
    let video_path = PathBuf::from(&req.video_path);
    if !video_path.is_file() {
        return Err(anyhow!("Không tìm thấy file video nguồn: {}", req.video_path));
    }

    let probe = probe_media(&video_path).await?;
    let (com_draft_dir, draft_root) = resolve_capcut_paths()?;
    std::fs::create_dir_all(&draft_root)
        .with_context(|| format!("Không tạo được thư mục CapCut Drafts: {}", draft_root.display()))?;
    std::fs::create_dir_all(&com_draft_dir)?;

    let (draft_name, draft_dir) = pick_unique_draft_dir(&draft_root, &req.project_name);
    let root_meta_path = com_draft_dir.join("root_meta_info.json");

    write_capcut_draft_bundle(&req, &probe.width, &probe.height, probe.duration_sec, &draft_name, &draft_dir, &draft_root, &root_meta_path)
}

#[allow(clippy::too_many_arguments)]
pub fn write_capcut_draft_bundle(
    req: &CapCutExportRequest,
    video_w: &u32,
    video_h: &u32,
    video_dur_sec: f64,
    draft_name: &str,
    draft_dir: &Path,
    draft_root: &Path,
    root_meta_path: &Path,
) -> Result<CapCutExportResponse> {
    std::fs::create_dir_all(draft_dir.join("matting"))?;
    std::fs::create_dir_all(draft_dir.join("Resources"))?;

    let draft_id = next_uuid_upper();
    let content_id = next_uuid_upper();
    let created_us = now_us();
    let created_s = now_sec();
    let video_path = Path::new(&req.video_path);
    let video_us = sec_to_us(video_dur_sec).max(1_000_000);
    let w = (*video_w).max(360);
    let h = (*video_h).max(360);

    let has_no_vocals = req
        .no_vocals_path
        .as_deref()
        .map(|p| !p.trim().is_empty() && Path::new(p).is_file())
        .unwrap_or(false);

    // 1. Video Material & Track
    let video_mat_id = next_uuid_upper();
    let video_meta_id = next_uuid_upper().to_lowercase();
    let video_speed_id = next_uuid_upper();
    let video_canvas_id = next_uuid_upper();
    let video_file_name = video_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("video.mp4");
    let video_slash = slash_path(video_path);

    let video_material = json!({
        "audio_fade": null,
        "cartoon_path": "",
        "category_id": "",
        "category_name": "",
        "check_flag": 63487,
        "crop": {
            "lower_left_x": 0.0, "lower_left_y": 1.0,
            "lower_right_x": 1.0, "lower_right_y": 1.0,
            "upper_left_x": 0.0, "upper_left_y": 0.0,
            "upper_right_x": 1.0, "upper_right_y": 0.0
        },
        "crop_ratio": "free",
        "crop_scale": 1.0,
        "duration": video_us,
        "extra_type_option": 0,
        "formula_id": "",
        "freeze": null,
        "gameplay": null,
        "has_audio": true,
        "height": h,
        "id": video_mat_id,
        "intensifies_audio_path": "",
        "intensifies_path": "",
        "is_unified_beauty_mode": false,
        "material_id": "",
        "material_name": video_file_name,
        "material_url": "",
        "matting": { "flag": 0, "has_use_quick_brush": false, "interactiveTime": [], "path": "", "strokes": [] },
        "object_locked": null,
        "path": video_slash,
        "picture_from": "none",
        "picture_set_category_id": "",
        "picture_set_category_name": "",
        "reverse_intensifies_path": "",
        "reverse_path": "",
        "source_platform": 0,
        "stable": null,
        "team_id": "",
        "type": "video",
        "video_algorithm": {
            "algorithms": [],
            "deflicker": null,
            "motion_blur_config": null,
            "noise_reduction": null,
            "path": "",
            "time_range": null
        },
        "width": w
    });

    let mut speeds = vec![json!({
        "curve_speed": null,
        "id": video_speed_id,
        "mode": 0,
        "speed": 1.0,
        "type": "speed"
    })];
    let canvases = vec![json!({
        "album_image": "",
        "blur": 0.0,
        "color": "",
        "id": video_canvas_id,
        "image": "",
        "image_id": "",
        "image_name": "",
        "source_platform": 0,
        "team_id": "",
        "type": "canvas_color"
    })];

    let video_track = json!({
        "attribute": 0,
        "flag": 0,
        "id": next_uuid_upper(),
        "segments": [{
            "cartoon": false,
            "clip": {
                "alpha": 1.0,
                "flip": { "horizontal": false, "vertical": false },
                "rotation": 0.0,
                "scale": { "x": 1.0, "y": 1.0 },
                "transform": { "x": 0.0, "y": 0.0 }
            },
            "enable_adjust": true,
            "enable_color_curves": true,
            "enable_color_wheels": true,
            "enable_lut": true,
            "extra_material_refs": [video_speed_id, video_canvas_id],
            "group_id": "",
            "hdr_settings": { "intensity": 1.0, "mode": 1, "nits": 1000 },
            "id": next_uuid_upper(),
            "intensifies_audio": false,
            "is_placeholder": false,
            "is_tone_modify": false,
            "keyframe_refs": [],
            "last_nonzero_volume": 1.0,
            "material_id": video_mat_id,
            "render_index": 0,
            "reverse": false,
            "source_timerange": { "duration": video_us, "start": 0 },
            "speed": 1.0,
            "target_timerange": { "duration": video_us, "start": 0 },
            "template_id": "",
            "track_attribute": 0,
            "track_render_index": 0,
            "visible": true,
            "volume": if has_no_vocals { 0.0 } else { req.orig_audio_volume.clamp(0.0, 2.0) }
        }],
        "type": "video"
    });

    let mut meta_videos = vec![json!({
        "create_time": created_s,
        "duration": video_us,
        "extra_info": video_file_name,
        "file_Path": video_slash,
        "height": h,
        "id": video_meta_id,
        "import_time": created_s,
        "md5": "",
        "metetype": "video",
        "roughcut_time_range": { "duration": video_us, "start": 0 },
        "type": 0,
        "width": w
    })];
    let mut virtual_children = vec![json!({ "child_id": video_meta_id, "parent_id": "" })];

    // 2. Audio Materials & Tracks (Voice Dubs + Separated BG Audio)
    let mut audio_materials: Vec<Value> = Vec::new();
    let mut tracks: Vec<Value> = vec![video_track];
    let mut max_timeline_us = video_us;
    let mut total_media_bytes: u64 = std::fs::metadata(video_path).map(|m| m.len()).unwrap_or(0);

    // 2a. Per-line Voice Clips (or fallback Master WAV)
    let mut voice_segs_sorted: Vec<&SrtSegment> = req
        .segments
        .iter()
        .filter(|s| {
            !s.hide_voice
                && s.wav_path
                    .as_deref()
                    .map(|p| !p.trim().is_empty() && Path::new(p).is_file())
                    .unwrap_or(false)
        })
        .collect();
    voice_segs_sorted.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    let mut voice_track_segments: Vec<Value> = Vec::new();
    for (idx, seg) in voice_segs_sorted.iter().enumerate() {
        let wav_p = Path::new(seg.wav_path.as_deref().unwrap());
        let dur_us = seg
            .final_dur
            .map(sec_to_us)
            .filter(|&d| d >= 50_000)
            .or_else(|| wav_duration_us(wav_p))
            .unwrap_or_else(|| sec_to_us(seg.end_sec - seg.start_sec).max(200_000));

        let voice_start_sec = seg.voice_start_sec.unwrap_or(seg.start_sec).max(0.0);
        let start_us = sec_to_us(voice_start_sec);

        let next_anchor_us = if idx + 1 < voice_segs_sorted.len() {
            let nxt = voice_segs_sorted[idx + 1];
            sec_to_us(nxt.voice_start_sec.unwrap_or(nxt.start_sec).max(0.0))
        } else {
            video_us
        };

        let avail_slot_us = (next_anchor_us - 10_000 - start_us).max(120_000);
        let (target_dur_us, clip_speed) = if dur_us > avail_slot_us && next_anchor_us > start_us + 130_000 {
            let needed_spd = (dur_us as f64 / avail_slot_us as f64).min(1.45);
            let fitted_dur = ((dur_us as f64) / needed_spd).round() as i64;
            (fitted_dur.max(120_000), (needed_spd * 1000.0).round() / 1000.0)
        } else {
            (dur_us, 1.0)
        };

        max_timeline_us = max_timeline_us.max(start_us + target_dur_us);

        let mat_id = next_uuid_upper();
        let spd_id = next_uuid_upper();
        let wav_slash = slash_path(wav_p);
        let fname = wav_p.file_name().and_then(|s| s.to_str()).unwrap_or("line.wav");
        total_media_bytes += std::fs::metadata(wav_p).map(|m| m.len()).unwrap_or(0);

        audio_materials.push(json!({
            "app_id": 0,
            "category_id": "",
            "category_name": "",
            "check_flag": 1,
            "duration": dur_us,
            "effect_id": "",
            "formula_id": "",
            "id": mat_id,
            "intensifies_path": "",
            "music_id": "",
            "name": format!("#{} {}", seg.id, fname),
            "path": wav_slash,
            "resource_id": "",
            "source_platform": 0,
            "team_id": "",
            "text_id": "",
            "tone_speaker": "",
            "tone_type": "",
            "type": "extract_music",
            "video_id": "",
            "wave_points": []
        }));
        speeds.push(json!({
            "curve_speed": null,
            "id": spd_id,
            "mode": 0,
            "speed": clip_speed,
            "type": "speed"
        }));
        voice_track_segments.push(json!({
            "cartoon": false,
            "clip": null,
            "enable_adjust": false,
            "enable_color_curves": true,
            "enable_color_wheels": true,
            "enable_lut": false,
            "extra_material_refs": [spd_id],
            "group_id": "",
            "hdr_settings": null,
            "id": next_uuid_upper(),
            "intensifies_audio": false,
            "is_placeholder": false,
            "is_tone_modify": false,
            "keyframe_refs": [],
            "last_nonzero_volume": 1.0,
            "material_id": mat_id,
            "render_index": 0,
            "reverse": false,
            "source_timerange": { "duration": dur_us, "start": 0 },
            "speed": clip_speed,
            "target_timerange": { "duration": target_dur_us, "start": start_us },
            "template_id": "",
            "track_attribute": 0,
            "track_render_index": 0,
            "visible": true,
            "volume": req.dub_audio_volume.clamp(0.0, 2.0)
        }));
    }

    let mut voice_clips_count = voice_track_segments.len();

    if voice_track_segments.is_empty() {
        if let Some(ref master_str) = req.master_wav_path {
            let mp = Path::new(master_str);
            if mp.is_file() {
                let dur_us = wav_duration_us(mp).unwrap_or(video_us);
                max_timeline_us = max_timeline_us.max(dur_us);
                let mat_id = next_uuid_upper();
                let spd_id = next_uuid_upper();
                let meta_id = next_uuid_upper().to_lowercase();
                let m_slash = slash_path(mp);
                let fname = mp.file_name().and_then(|s| s.to_str()).unwrap_or("master_dub.wav");
                total_media_bytes += std::fs::metadata(mp).map(|m| m.len()).unwrap_or(0);

                audio_materials.push(json!({
                    "app_id": 0, "category_id": "", "category_name": "", "check_flag": 1,
                    "duration": dur_us, "effect_id": "", "formula_id": "", "id": mat_id,
                    "intensifies_path": "", "music_id": "", "name": fname, "path": m_slash,
                    "resource_id": "", "source_platform": 0, "team_id": "", "text_id": "",
                    "tone_speaker": "", "tone_type": "", "type": "extract_music",
                    "video_id": "", "wave_points": []
                }));
                speeds.push(json!({
                    "curve_speed": null, "id": spd_id, "mode": 0, "speed": 1.0, "type": "speed"
                }));
                meta_videos.push(json!({
                    "create_time": created_s, "duration": dur_us, "extra_info": fname,
                    "file_Path": m_slash, "height": 0, "id": meta_id, "import_time": created_s,
                    "md5": "", "metetype": "music",
                    "roughcut_time_range": { "duration": dur_us, "start": 0 },
                    "type": 0, "width": 0
                }));
                virtual_children.push(json!({ "child_id": meta_id, "parent_id": "" }));

                voice_track_segments.push(json!({
                    "cartoon": false, "clip": null, "enable_adjust": false,
                    "enable_color_curves": true, "enable_color_wheels": true, "enable_lut": false,
                    "extra_material_refs": [spd_id], "group_id": "", "hdr_settings": null,
                    "id": next_uuid_upper(), "intensifies_audio": false, "is_placeholder": false,
                    "is_tone_modify": false, "keyframe_refs": [], "last_nonzero_volume": 1.0,
                    "material_id": mat_id, "render_index": 0, "reverse": false,
                    "source_timerange": { "duration": dur_us, "start": 0 },
                    "speed": 1.0,
                    "target_timerange": { "duration": dur_us, "start": 0 },
                    "template_id": "", "track_attribute": 0, "track_render_index": 0,
                    "visible": true, "volume": req.dub_audio_volume.clamp(0.0, 2.0)
                }));
                voice_clips_count = 1;
            }
        }
    }

    if !voice_track_segments.is_empty() {
        tracks.push(json!({
            "attribute": 0,
            "flag": 0,
            "id": next_uuid_upper(),
            "segments": voice_track_segments,
            "type": "audio"
        }));
    }

    // 2b. Separated Background Audio (no_vocals.wav)
    if has_no_vocals {
        let bg_p = Path::new(req.no_vocals_path.as_deref().unwrap());
        let bg_us = wav_duration_us(bg_p).unwrap_or(video_us);
        let mat_id = next_uuid_upper();
        let spd_id = next_uuid_upper();
        let meta_id = next_uuid_upper().to_lowercase();
        let bg_slash = slash_path(bg_p);
        let fname = bg_p.file_name().and_then(|s| s.to_str()).unwrap_or("no_vocals.wav");
        total_media_bytes += std::fs::metadata(bg_p).map(|m| m.len()).unwrap_or(0);

        audio_materials.push(json!({
            "app_id": 0, "category_id": "", "category_name": "", "check_flag": 1,
            "duration": bg_us, "effect_id": "", "formula_id": "", "id": mat_id,
            "intensifies_path": "", "music_id": "", "name": fname, "path": bg_slash,
            "resource_id": "", "source_platform": 0, "team_id": "", "text_id": "",
            "tone_speaker": "", "tone_type": "", "type": "extract_music",
            "video_id": "", "wave_points": []
        }));
        speeds.push(json!({
            "curve_speed": null, "id": spd_id, "mode": 0, "speed": 1.0, "type": "speed"
        }));
        meta_videos.push(json!({
            "create_time": created_s, "duration": bg_us, "extra_info": fname,
            "file_Path": bg_slash, "height": 0, "id": meta_id, "import_time": created_s,
            "md5": "", "metetype": "music",
            "roughcut_time_range": { "duration": bg_us, "start": 0 },
            "type": 0, "width": 0
        }));
        virtual_children.push(json!({ "child_id": meta_id, "parent_id": "" }));

        tracks.push(json!({
            "attribute": 0,
            "flag": 0,
            "id": next_uuid_upper(),
            "segments": [{
                "cartoon": false, "clip": null, "enable_adjust": false,
                "enable_color_curves": true, "enable_color_wheels": true, "enable_lut": false,
                "extra_material_refs": [spd_id], "group_id": "", "hdr_settings": null,
                "id": next_uuid_upper(), "intensifies_audio": false, "is_placeholder": false,
                "is_tone_modify": false, "keyframe_refs": [], "last_nonzero_volume": 1.0,
                "material_id": mat_id, "render_index": 0, "reverse": false,
                "source_timerange": { "duration": bg_us, "start": 0 },
                "speed": 1.0,
                "target_timerange": { "duration": bg_us, "start": 0 },
                "template_id": "", "track_attribute": 0, "track_render_index": 0,
                "visible": true, "volume": req.orig_audio_volume.clamp(0.0, 2.0)
            }],
            "type": "audio"
        }));
    }

    // 3. Text Materials & Track (Single-line Vietnamese Subtitles)
    let mut sub_segs_sorted: Vec<&SrtSegment> = req
        .segments
        .iter()
        .filter(|s| !s.hide_sub)
        .collect();
    sub_segs_sorted.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    let mut text_materials: Vec<Value> = Vec::new();
    let mut text_track_segments: Vec<Value> = Vec::new();

    for (idx, seg) in sub_segs_sorted.iter().enumerate() {
        let raw_txt = if !seg.translated_text.trim().is_empty() {
            seg.translated_text.trim()
        } else {
            seg.original_text.trim()
        };
        let clean_txt = single_line_sub(raw_txt);
        if clean_txt.is_empty() {
            continue;
        }
        let start_us = sec_to_us(seg.start_sec);
        let mut end_us = sec_to_us(seg.end_sec).max(start_us + 250_000);
        if idx + 1 < sub_segs_sorted.len() {
            let next_start_us = sec_to_us(sub_segs_sorted[idx + 1].start_sec);
            if next_start_us > start_us + 150_000 && end_us > next_start_us - 20_000 {
                end_us = next_start_us - 20_000;
            }
        }
        let dur_us = (end_us - start_us).max(150_000);
        max_timeline_us = max_timeline_us.max(start_us + dur_us);

        let mat_id = next_uuid_upper();
        let safe_txt = escape_capcut_rich_text(&clean_txt);
        let content_xml = format!("<size=7><color=(1.0,1.0,1.0,1.0)>{safe_txt}</color></size>");

        text_materials.push(json!({
            "add_type": 2,
            "alignment": 1,
            "background_alpha": 1.0,
            "background_color": "",
            "background_height": 1.0,
            "background_horizontal_offset": 0.0,
            "background_round_radius": 0.0,
            "background_style": 0,
            "background_vertical_offset": 0.0,
            "background_width": 1.0,
            "bold_width": 0.0,
            "border_color": "#000000",
            "border_width": 0.08,
            "check_flag": 7,
            "content": content_xml,
            "font_category_id": "",
            "font_category_name": "",
            "font_id": "",
            "font_name": "",
            "font_path": "",
            "font_resource_id": "",
            "font_size": 7.0,
            "font_source_platform": 0,
            "font_team_id": "",
            "font_title": "",
            "font_url": "",
            "fonts": [],
            "global_alpha": 1.0,
            "group_id": "",
            "has_shadow": false,
            "id": mat_id,
            "initial_scale": 1.0,
            "is_rich_text": false,
            "italic_degree": 0,
            "ktv_color": "",
            "layer_weight": 1,
            "letter_spacing": 0.0,
            "line_spacing": 0.02,
            "name": "",
            "recognize_type": 0,
            "shadow_alpha": 0.8,
            "shadow_angle": -45.0,
            "shadow_color": "",
            "shadow_distance": 8.0,
            "shadow_point": { "x": 1.0, "y": -1.0 },
            "shadow_smoothing": 1.0,
            "shape_clip_x": false,
            "shape_clip_y": false,
            "style_name": "",
            "sub_type": 0,
            "text_alpha": 1.0,
            "text_color": "#ffffff",
            "text_preset_resource_id": "",
            "text_size": 30,
            "text_to_audio_ids": [],
            "tts_auto_update": false,
            "type": "subtitle",
            "typesetting": 0,
            "underline": false,
            "underline_offset": 0.22,
            "underline_width": 0.05,
            "use_effect_default_color": false,
            "words": []
        }));

        text_track_segments.push(json!({
            "cartoon": false,
            "clip": {
                "alpha": 1.0,
                "flip": { "horizontal": false, "vertical": false },
                "rotation": 0.0,
                "scale": { "x": 1.0, "y": 1.0 },
                "transform": { "x": 0.0, "y": -0.76 }
            },
            "enable_adjust": false,
            "enable_color_curves": true,
            "enable_color_wheels": true,
            "enable_lut": false,
            "extra_material_refs": [],
            "group_id": "",
            "hdr_settings": null,
            "id": next_uuid_upper(),
            "intensifies_audio": false,
            "is_placeholder": false,
            "is_tone_modify": false,
            "keyframe_refs": [],
            "last_nonzero_volume": 1.0,
            "material_id": mat_id,
            "render_index": 14000,
            "reverse": false,
            "source_timerange": null,
            "speed": 1.0,
            "target_timerange": { "duration": dur_us, "start": start_us },
            "template_id": "",
            "track_attribute": 0,
            "track_render_index": 2,
            "visible": true,
            "volume": 1.0
        }));
    }

    let subtitle_cues = text_track_segments.len();
    if !text_track_segments.is_empty() {
        tracks.push(json!({
            "attribute": 0,
            "flag": 0,
            "id": next_uuid_upper(),
            "segments": text_track_segments,
            "type": "text"
        }));
    }

    let platform_obj = json!({
        "app_id": 359289,
        "app_source": "cc",
        "app_version": "1.5.1",
        "device_id": "",
        "hard_disk_id": "",
        "mac_address": "",
        "os": "windows",
        "os_version": "10.0.22631"
    });

    let draft_content = json!({
        "canvas_config": {
            "height": h,
            "ratio": "original",
            "width": w
        },
        "color_space": 0,
        "config": {
            "adjust_max_index": 1,
            "attachment_info": [],
            "combination_max_index": 1,
            "export_range": null,
            "extract_audio_last_index": 1,
            "lyrics_recognition_id": "",
            "lyrics_sync": true,
            "lyrics_taskinfo": [],
            "maintrack_adsorb": true,
            "material_save_mode": 0,
            "original_sound_last_index": 1,
            "record_audio_last_index": 1,
            "sticker_max_index": 1,
            "subtitle_recognition_id": "",
            "subtitle_sync": true,
            "subtitle_taskinfo": [],
            "video_mute": false,
            "zoom_info_params": null
        },
        "cover": null,
        "create_time": created_s,
        "duration": max_timeline_us,
        "extra_info": null,
        "fps": 30.0,
        "free_render_index_mode_on": false,
        "group_container": null,
        "id": content_id,
        "keyframes": {
            "adjusts": [], "audios": [], "filters": [],
            "handwrites": [], "stickers": [], "texts": [], "videos": []
        },
        "last_modified_platform": platform_obj,
        "materials": {
            "audio_balances": [],
            "audio_effects": [],
            "audio_fades": [],
            "audios": audio_materials,
            "beats": [],
            "canvases": canvases,
            "chromas": [],
            "color_curves": [],
            "drafts": [],
            "effects": [],
            "handwrites": [],
            "hsl": [],
            "images": [],
            "log_color_wheels": [],
            "manual_deformations": [],
            "masks": [],
            "material_animations": [],
            "placeholders": [],
            "plugin_effects": [],
            "primary_color_wheels": [],
            "realtime_denoises": [],
            "speeds": speeds,
            "stickers": [],
            "tail_leaders": [],
            "text_templates": [],
            "texts": text_materials,
            "transitions": [],
            "video_effects": [],
            "video_trackings": [],
            "videos": [video_material]
        },
        "mutable_config": null,
        "name": draft_name,
        "new_version": "68.0.1",
        "platform": platform_obj,
        "relationships": [],
        "render_index_track_mode_on": true,
        "retouch_cover": null,
        "source": "default",
        "static_cover_image_path": "",
        "tracks": tracks,
        "update_time": created_s,
        "version": 360000
    });

    let fold_slash = slash_path(draft_dir);
    let draft_root_str = draft_root.to_string_lossy().to_string();

    let draft_meta_info = json!({
        "draft_cloud_last_action_download": false,
        "draft_cloud_purchase_info": "",
        "draft_cloud_template_id": "",
        "draft_cloud_tutorial_info": "",
        "draft_cloud_videocut_purchase_info": "",
        "draft_cover": "draft_cover.jpg",
        "draft_deeplink_url": "",
        "draft_enterprise_info": {
            "draft_enterprise_extra": "",
            "draft_enterprise_id": "",
            "draft_enterprise_name": ""
        },
        "draft_fold_path": fold_slash,
        "draft_id": draft_id,
        "draft_is_article_video_draft": false,
        "draft_is_from_deeplink": "false",
        "draft_materials": [
            { "type": 0, "value": meta_videos },
            { "type": 1, "value": [] },
            { "type": 2, "value": [] },
            { "type": 3, "value": [] },
            { "type": 6, "value": [] },
            { "type": 7, "value": [] },
            { "type": 8, "value": [] }
        ],
        "draft_materials_copied_info": [],
        "draft_name": draft_name,
        "draft_removable_storage_device": draft_root_str.chars().take(2).collect::<String>(),
        "draft_root_path": draft_root_str,
        "draft_segment_extra_info": [],
        "draft_timeline_materials_size_": total_media_bytes,
        "tm_draft_cloud_completed": "",
        "tm_draft_cloud_modified": 0,
        "tm_draft_create": created_us,
        "tm_draft_modified": created_us,
        "tm_duration": max_timeline_us
    });

    let draft_agency_config = json!({
        "marterials": null,
        "use_converter": false,
        "video_resolution": 720
    });

    let draft_virtual_store = json!({
        "draft_materials": [],
        "draft_virtual_store": [
            { "type": 0, "value": [{ "creation_time": 0, "display_name": "", "filter_type": 0, "id": "", "import_time": 0, "sort_sub_type": 0, "sort_type": 0 }] },
            { "type": 1, "value": virtual_children },
            { "type": 2, "value": [] }
        ]
    });

    let content_bytes = serde_json::to_vec(&draft_content)?;
    std::fs::write(draft_dir.join("draft_content.json"), &content_bytes)?;
    std::fs::write(draft_dir.join("draft_content.json.bak"), &content_bytes)?;
    std::fs::write(draft_dir.join("template.tmp"), &content_bytes)?;
    std::fs::write(draft_dir.join("draft_meta_info.json"), serde_json::to_vec(&draft_meta_info)?)?;
    std::fs::write(draft_dir.join("draft_agency_config.json"), serde_json::to_vec(&draft_agency_config)?)?;
    std::fs::write(draft_dir.join("draft_virtual_store.json"), serde_json::to_vec(&draft_virtual_store)?)?;

    // Register in CapCut's root_meta_info.json
    let mut root_meta: Value = if root_meta_path.is_file() {
        let raw = std::fs::read_to_string(root_meta_path).unwrap_or_default();
        serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "all_draft_store": [], "draft_ids": 0, "root_path": slash_path(root_meta_path.parent().unwrap_or(draft_root)) }))
    } else {
        json!({
            "all_draft_store": [],
            "draft_ids": 0,
            "root_path": slash_path(root_meta_path.parent().unwrap_or(draft_root))
        })
    };

    let new_entry = json!({
        "draft_cloud_last_action_download": false,
        "draft_cloud_purchase_info": "",
        "draft_cloud_template_id": "",
        "draft_cloud_tutorial_info": "",
        "draft_cloud_videocut_purchase_info": "",
        "draft_cover": format!("{}/draft_cover.jpg", fold_slash),
        "draft_fold_path": fold_slash,
        "draft_id": draft_id,
        "draft_json_file": format!("{}/draft_content.json", fold_slash),
        "draft_name": draft_name,
        "draft_root_path": slash_path(draft_root),
        "draft_timeline_materials_size": total_media_bytes,
        "tm_draft_cloud_completed": "",
        "tm_draft_cloud_modified": 0,
        "tm_draft_create": created_us,
        "tm_draft_modified": created_us,
        "tm_duration": max_timeline_us
    });

    if let Some(arr) = root_meta.get_mut("all_draft_store").and_then(|v| v.as_array_mut()) {
        arr.insert(0, new_entry);
    } else {
        root_meta["all_draft_store"] = json!([new_entry]);
    }
    let next_ids = root_meta
        .get("draft_ids")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        + 1;
    root_meta["draft_ids"] = json!(next_ids);
    std::fs::write(root_meta_path, serde_json::to_vec(&root_meta)?)?;

    Ok(CapCutExportResponse {
        draft_name: draft_name.to_string(),
        draft_dir: draft_dir.to_string_lossy().to_string(),
        capcut_root: draft_root.to_string_lossy().to_string(),
        voice_clips: voice_clips_count,
        subtitle_cues,
    })
}

// ============================================================================
// Video Slowdown Export — slows video at overflow points, voice stays natural
// ============================================================================

/// A video timeline section: either normal-speed or slowed.
#[derive(Debug, Clone)]
struct VideoChunk {
    /// Source video start time (seconds)
    src_start_sec: f64,
    /// Source video end time (seconds)
    src_end_sec: f64,
    /// Playback speed (1.0 = normal, <1.0 = slow)
    speed: f64,
    /// Where this chunk starts on the output timeline (seconds, computed)
    out_start_sec: f64,
    /// Output duration (seconds, computed)
    out_dur_sec: f64,
}

/// Compute how the video should be chunked and slowed so voice clips never need speedup.
fn compute_slowdown_chunks(
    segments: &[SrtSegment],
    video_dur_sec: f64,
    min_slow: f64,
) -> Vec<VideoChunk> {
    // Collect voice segments that have WAV files
    let mut voice_segs: Vec<&SrtSegment> = segments
        .iter()
        .filter(|s| {
            !s.hide_voice
                && s.wav_path
                    .as_deref()
                    .map(|p| !p.trim().is_empty() && Path::new(p).is_file())
                    .unwrap_or(false)
        })
        .collect();
    voice_segs.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    if voice_segs.is_empty() {
        return vec![VideoChunk {
            src_start_sec: 0.0,
            src_end_sec: video_dur_sec,
            speed: 1.0,
            out_start_sec: 0.0,
            out_dur_sec: video_dur_sec,
        }];
    }

    // For each voice segment, determine the slot and whether it overflows
    struct SlotInfo {
        start: f64,
        end: f64,
        voice_dur: f64,
        needs_slow: bool,
        slow_speed: f64,
    }

    let mut slots: Vec<SlotInfo> = Vec::new();
    for (idx, seg) in voice_segs.iter().enumerate() {
        let slot_start = seg.start_sec;
        let slot_end = if idx + 1 < voice_segs.len() {
            voice_segs[idx + 1].start_sec.max(seg.end_sec)
        } else {
            seg.end_sec.max(slot_start + 0.5)
        };
        let slot_dur = (slot_end - slot_start).max(0.15);

        let voice_dur = seg
            .final_dur
            .or_else(|| seg.raw_dur)
            .unwrap_or(slot_dur)
            .max(0.15);

        let needs_slow = voice_dur > slot_dur * 1.03;
        let slow_speed = if needs_slow {
            (slot_dur / voice_dur).max(min_slow)
        } else {
            1.0
        };

        slots.push(SlotInfo {
            start: slot_start,
            end: slot_end,
            voice_dur,
            needs_slow,
            slow_speed,
        });
    }

    // Build video chunks: gaps play at 1.0x, overflow slots ramp smoothly down and back up
    let mut chunks: Vec<VideoChunk> = Vec::new();
    let mut cursor = 0.0_f64;

    for (idx, slot) in slots.iter().enumerate() {
        // Gap before this slot (normal speed)
        let has_gap_before = slot.start > cursor + 0.05;
        if slot.start > cursor + 0.01 {
            chunks.push(VideoChunk {
                src_start_sec: cursor,
                src_end_sec: slot.start,
                speed: 1.0,
                out_start_sec: 0.0,
                out_dur_sec: 0.0,
            });
        }

        let slot_dur = (slot.end - slot.start).max(0.15);
        if !slot.needs_slow || slot_dur < 0.50 || slot.slow_speed >= 0.88 {
            let spd = if slot.needs_slow { slot.slow_speed } else { 1.0 };
            chunks.push(VideoChunk {
                src_start_sec: slot.start,
                src_end_sec: slot.end,
                speed: spd,
                out_start_sec: 0.0,
                out_dur_sec: 0.0,
            });
        } else {
            // Smooth ease-in / hold / ease-out speed curve so slowdown feels natural
            let prev_slow_spd = if !has_gap_before && idx > 0 && slots[idx - 1].needs_slow {
                Some(slots[idx - 1].slow_speed)
            } else {
                None
            };
            let next_slow_spd = if idx + 1 < slots.len()
                && slots[idx + 1].start <= slot.end + 0.05
                && slots[idx + 1].needs_slow
            {
                Some(slots[idx + 1].slow_speed)
            } else {
                None
            };

            let entry_spd = prev_slow_spd
                .map(|p| (p + slot.slow_speed) * 0.5)
                .unwrap_or(1.0);
            let exit_spd = next_slow_spd
                .map(|n| (n + slot.slow_speed) * 0.5)
                .unwrap_or(1.0);

            let ramp_in_src = if (entry_spd - slot.slow_speed).abs() > 0.05 {
                (slot_dur * 0.22).min(0.40)
            } else {
                0.0
            };
            let ramp_out_src = if (exit_spd - slot.slow_speed).abs() > 0.05 {
                (slot_dur * 0.22).min(0.40)
            } else {
                0.0
            };
            let hold_src = (slot_dur - ramp_in_src - ramp_out_src).max(0.10);

            let lerp = |a: f64, b: f64, t: f64| -> f64 { a + (b - a) * t };
            let in_s1 = lerp(entry_spd, slot.slow_speed, 0.35);
            let in_s2 = lerp(entry_spd, slot.slow_speed, 0.75);
            let out_s1 = lerp(exit_spd, slot.slow_speed, 0.75);
            let out_s2 = lerp(exit_spd, slot.slow_speed, 0.35);

            let ramp_in_out = if ramp_in_src > 0.0 {
                (ramp_in_src * 0.5) / in_s1 + (ramp_in_src * 0.5) / in_s2
            } else {
                0.0
            };
            let ramp_out_out = if ramp_out_src > 0.0 {
                (ramp_out_src * 0.5) / out_s1 + (ramp_out_src * 0.5) / out_s2
            } else {
                0.0
            };

            let target_out_dur = slot.voice_dur.max(slot_dur);
            let hold_out_needed = (target_out_dur - ramp_in_out - ramp_out_out).max(hold_src);
            let hold_spd = (hold_src / hold_out_needed).clamp(min_slow, 0.95);

            let mut cur_t = slot.start;
            if ramp_in_src > 0.0 {
                let half = ramp_in_src * 0.5;
                chunks.push(VideoChunk {
                    src_start_sec: cur_t,
                    src_end_sec: cur_t + half,
                    speed: in_s1,
                    out_start_sec: 0.0,
                    out_dur_sec: 0.0,
                });
                cur_t += half;
                chunks.push(VideoChunk {
                    src_start_sec: cur_t,
                    src_end_sec: cur_t + half,
                    speed: in_s2,
                    out_start_sec: 0.0,
                    out_dur_sec: 0.0,
                });
                cur_t += half;
            }
            let hold_end = (slot.end - ramp_out_src).max(cur_t + 0.05);
            chunks.push(VideoChunk {
                src_start_sec: cur_t,
                src_end_sec: hold_end,
                speed: hold_spd,
                out_start_sec: 0.0,
                out_dur_sec: 0.0,
            });
            cur_t = hold_end;
            if ramp_out_src > 0.0 && slot.end > cur_t + 0.02 {
                let rem = slot.end - cur_t;
                let half = rem * 0.5;
                chunks.push(VideoChunk {
                    src_start_sec: cur_t,
                    src_end_sec: cur_t + half,
                    speed: out_s1,
                    out_start_sec: 0.0,
                    out_dur_sec: 0.0,
                });
                chunks.push(VideoChunk {
                    src_start_sec: cur_t + half,
                    src_end_sec: slot.end,
                    speed: out_s2,
                    out_start_sec: 0.0,
                    out_dur_sec: 0.0,
                });
            }
        }
        cursor = slot.end;
    }

    // Trailing gap after last slot
    if cursor < video_dur_sec - 0.01 {
        chunks.push(VideoChunk {
            src_start_sec: cursor,
            src_end_sec: video_dur_sec,
            speed: 1.0,
            out_start_sec: 0.0,
            out_dur_sec: 0.0,
        });
    }

    // Compute output timeline positions
    let mut out_cursor = 0.0_f64;
    for chunk in chunks.iter_mut() {
        let src_dur = (chunk.src_end_sec - chunk.src_start_sec).max(0.0);
        chunk.out_dur_sec = src_dur / chunk.speed;
        chunk.out_start_sec = out_cursor;
        out_cursor += chunk.out_dur_sec;
    }

    chunks
}

/// Map a source-video timestamp to the output-timeline timestamp given the chunks.
fn source_to_output_time(chunks: &[VideoChunk], src_sec: f64) -> f64 {
    for chunk in chunks {
        if src_sec >= chunk.src_start_sec && src_sec <= chunk.src_end_sec + 0.001 {
            let offset_in_src = (src_sec - chunk.src_start_sec).max(0.0);
            return chunk.out_start_sec + offset_in_src / chunk.speed;
        }
    }
    // Past last chunk — extrapolate from last
    if let Some(last) = chunks.last() {
        let past = (src_sec - last.src_end_sec).max(0.0);
        last.out_start_sec + last.out_dur_sec + past
    } else {
        src_sec
    }
}

pub async fn export_to_capcut_slowdown(req: CapCutExportRequest) -> Result<CapCutExportResponse> {
    let video_path = PathBuf::from(&req.video_path);
    if !video_path.is_file() {
        return Err(anyhow!("Không tìm thấy file video nguồn: {}", req.video_path));
    }

    let probe = probe_media(&video_path).await?;
    let (com_draft_dir, draft_root) = resolve_capcut_paths()?;
    std::fs::create_dir_all(&draft_root)?;
    std::fs::create_dir_all(&com_draft_dir)?;

    let base_name = format!("{} [Tua Chậm]", req.project_name);
    let (draft_name, draft_dir) = pick_unique_draft_dir(&draft_root, &base_name);
    let root_meta_path = com_draft_dir.join("root_meta_info.json");

    write_capcut_slowdown_bundle(
        &req,
        &probe.width,
        &probe.height,
        probe.duration_sec,
        &draft_name,
        &draft_dir,
        &draft_root,
        &root_meta_path,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn write_capcut_slowdown_bundle(
    req: &CapCutExportRequest,
    video_w: &u32,
    video_h: &u32,
    video_dur_sec: f64,
    draft_name: &str,
    draft_dir: &Path,
    draft_root: &Path,
    root_meta_path: &Path,
) -> Result<CapCutExportResponse> {
    std::fs::create_dir_all(draft_dir.join("matting"))?;
    std::fs::create_dir_all(draft_dir.join("Resources"))?;

    let draft_id = next_uuid_upper();
    let content_id = next_uuid_upper();
    let created_us = now_us();
    let created_s = now_sec();
    let video_path = Path::new(&req.video_path);
    let w = (*video_w).max(360);
    let h = (*video_h).max(360);
    let video_slash = slash_path(video_path);
    let video_file_name = video_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("video.mp4");

    let has_no_vocals = req
        .no_vocals_path
        .as_deref()
        .map(|p| !p.trim().is_empty() && Path::new(p).is_file())
        .unwrap_or(false);

    // Compute slowdown chunks (min speed = 0.4x)
    let chunks = compute_slowdown_chunks(&req.segments, video_dur_sec, 0.40);
    let total_out_dur_sec: f64 = chunks.iter().map(|c| c.out_dur_sec).sum();
    let total_out_us = sec_to_us(total_out_dur_sec);

    // Video material (source file)
    let video_mat_id = next_uuid_upper();
    let video_meta_id = next_uuid_upper().to_lowercase();
    let video_canvas_id = next_uuid_upper();
    let video_us = sec_to_us(video_dur_sec).max(1_000_000);

    let video_material = json!({
        "audio_fade": null,
        "cartoon_path": "",
        "category_id": "",
        "category_name": "",
        "check_flag": 63487,
        "crop": {
            "lower_left_x": 0.0, "lower_left_y": 1.0,
            "lower_right_x": 1.0, "lower_right_y": 1.0,
            "upper_left_x": 0.0, "upper_left_y": 0.0,
            "upper_right_x": 1.0, "upper_right_y": 0.0
        },
        "crop_ratio": "free",
        "crop_scale": 1.0,
        "duration": video_us,
        "extra_type_option": 0,
        "formula_id": "",
        "freeze": null,
        "gameplay": null,
        "has_audio": true,
        "height": h,
        "id": video_mat_id,
        "intensifies_audio_path": "",
        "intensifies_path": "",
        "is_unified_beauty_mode": false,
        "material_id": "",
        "material_name": video_file_name,
        "material_url": "",
        "matting": { "flag": 0, "has_use_quick_brush": false, "interactiveTime": [], "path": "", "strokes": [] },
        "object_locked": null,
        "path": video_slash,
        "picture_from": "none",
        "picture_set_category_id": "",
        "picture_set_category_name": "",
        "reverse_intensifies_path": "",
        "reverse_path": "",
        "source_platform": 0,
        "stable": null,
        "team_id": "",
        "type": "video",
        "video_algorithm": {
            "algorithms": [],
            "deflicker": null,
            "motion_blur_config": null,
            "noise_reduction": null,
            "path": "",
            "time_range": null
        },
        "width": w
    });

    let canvases = vec![json!({
        "album_image": "",
        "blur": 0.0,
        "color": "",
        "id": video_canvas_id,
        "image": "",
        "image_id": "",
        "image_name": "",
        "source_platform": 0,
        "team_id": "",
        "type": "canvas_color"
    })];

    // Build video track: one segment per chunk, each with its own speed
    let mut speeds = Vec::new();
    let mut video_track_segments: Vec<Value> = Vec::new();

    for chunk in &chunks {
        let spd_id = next_uuid_upper();
        let src_start_us = sec_to_us(chunk.src_start_sec);
        let src_dur_us = sec_to_us(chunk.src_end_sec - chunk.src_start_sec).max(50_000);
        let out_start_us = sec_to_us(chunk.out_start_sec);
        let out_dur_us = sec_to_us(chunk.out_dur_sec).max(50_000);

        speeds.push(json!({
            "curve_speed": null,
            "id": spd_id,
            "mode": 0,
            "speed": chunk.speed,
            "type": "speed"
        }));

        video_track_segments.push(json!({
            "cartoon": false,
            "clip": {
                "alpha": 1.0,
                "flip": { "horizontal": false, "vertical": false },
                "rotation": 0.0,
                "scale": { "x": 1.0, "y": 1.0 },
                "transform": { "x": 0.0, "y": 0.0 }
            },
            "enable_adjust": true,
            "enable_color_curves": true,
            "enable_color_wheels": true,
            "enable_lut": true,
            "extra_material_refs": [spd_id, video_canvas_id],
            "group_id": "",
            "hdr_settings": { "intensity": 1.0, "mode": 1, "nits": 1000 },
            "id": next_uuid_upper(),
            "intensifies_audio": false,
            "is_placeholder": false,
            "is_tone_modify": false,
            "keyframe_refs": [],
            "last_nonzero_volume": 1.0,
            "material_id": video_mat_id,
            "render_index": 0,
            "reverse": false,
            "source_timerange": { "duration": src_dur_us, "start": src_start_us },
            "speed": chunk.speed,
            "target_timerange": { "duration": out_dur_us, "start": out_start_us },
            "template_id": "",
            "track_attribute": 0,
            "track_render_index": 0,
            "visible": true,
            "volume": if has_no_vocals { 0.0 } else { req.orig_audio_volume.clamp(0.0, 2.0) }
        }));
    }

    let video_track = json!({
        "attribute": 0,
        "flag": 0,
        "id": next_uuid_upper(),
        "segments": video_track_segments,
        "type": "video"
    });

    let mut meta_videos = vec![json!({
        "create_time": created_s,
        "duration": video_us,
        "extra_info": video_file_name,
        "file_Path": video_slash,
        "height": h,
        "id": video_meta_id,
        "import_time": created_s,
        "md5": "",
        "metetype": "video",
        "roughcut_time_range": { "duration": video_us, "start": 0 },
        "type": 0,
        "width": w
    })];
    let mut virtual_children = vec![json!({ "child_id": video_meta_id, "parent_id": "" })];
    let mut audio_materials: Vec<Value> = Vec::new();
    let mut tracks: Vec<Value> = vec![video_track];
    let mut max_timeline_us = total_out_us;
    let mut total_media_bytes: u64 = std::fs::metadata(video_path).map(|m| m.len()).unwrap_or(0);

    // Voice clips — placed at remapped output positions, all at speed 1.0
    let mut voice_segs_sorted: Vec<&SrtSegment> = req
        .segments
        .iter()
        .filter(|s| {
            !s.hide_voice
                && s.wav_path
                    .as_deref()
                    .map(|p| !p.trim().is_empty() && Path::new(p).is_file())
                    .unwrap_or(false)
        })
        .collect();
    voice_segs_sorted.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    let mut voice_track_segments: Vec<Value> = Vec::new();
    for seg in &voice_segs_sorted {
        let wav_p = Path::new(seg.wav_path.as_deref().unwrap());
        let dur_us = seg
            .final_dur
            .map(sec_to_us)
            .filter(|&d| d >= 50_000)
            .or_else(|| wav_duration_us(wav_p))
            .unwrap_or_else(|| sec_to_us(seg.end_sec - seg.start_sec).max(200_000));

        // Map source start time to output timeline
        let out_start_sec = source_to_output_time(&chunks, seg.start_sec);
        let start_us = sec_to_us(out_start_sec);

        max_timeline_us = max_timeline_us.max(start_us + dur_us);

        let mat_id = next_uuid_upper();
        let spd_id = next_uuid_upper();
        let wav_slash = slash_path(wav_p);
        let fname = wav_p.file_name().and_then(|s| s.to_str()).unwrap_or("line.wav");
        total_media_bytes += std::fs::metadata(wav_p).map(|m| m.len()).unwrap_or(0);

        audio_materials.push(json!({
            "app_id": 0, "category_id": "", "category_name": "", "check_flag": 1,
            "duration": dur_us, "effect_id": "", "formula_id": "", "id": mat_id,
            "intensifies_path": "", "music_id": "", "name": format!("#{} {}", seg.id, fname),
            "path": wav_slash, "resource_id": "", "source_platform": 0, "team_id": "",
            "text_id": "", "tone_speaker": "", "tone_type": "",
            "type": "extract_music", "video_id": "", "wave_points": []
        }));
        speeds.push(json!({
            "curve_speed": null, "id": spd_id, "mode": 0, "speed": 1.0, "type": "speed"
        }));
        voice_track_segments.push(json!({
            "cartoon": false, "clip": null, "enable_adjust": false,
            "enable_color_curves": true, "enable_color_wheels": true, "enable_lut": false,
            "extra_material_refs": [spd_id], "group_id": "", "hdr_settings": null,
            "id": next_uuid_upper(), "intensifies_audio": false, "is_placeholder": false,
            "is_tone_modify": false, "keyframe_refs": [], "last_nonzero_volume": 1.0,
            "material_id": mat_id, "render_index": 0, "reverse": false,
            "source_timerange": { "duration": dur_us, "start": 0 },
            "speed": 1.0,
            "target_timerange": { "duration": dur_us, "start": start_us },
            "template_id": "", "track_attribute": 0, "track_render_index": 0,
            "visible": true, "volume": req.dub_audio_volume.clamp(0.0, 2.0)
        }));
    }

    let voice_clips_count = voice_track_segments.len();
    if !voice_track_segments.is_empty() {
        tracks.push(json!({
            "attribute": 0, "flag": 0, "id": next_uuid_upper(),
            "segments": voice_track_segments, "type": "audio"
        }));
    }

    // Background audio (no_vocals.wav) — also needs slowdown matching
    if has_no_vocals {
        let bg_p = Path::new(req.no_vocals_path.as_deref().unwrap());
        let bg_us = wav_duration_us(bg_p).unwrap_or(video_us);
        let mat_id = next_uuid_upper();
        let spd_id = next_uuid_upper();
        let meta_id = next_uuid_upper().to_lowercase();
        let bg_slash = slash_path(bg_p);
        let fname = bg_p.file_name().and_then(|s| s.to_str()).unwrap_or("no_vocals.wav");
        total_media_bytes += std::fs::metadata(bg_p).map(|m| m.len()).unwrap_or(0);

        audio_materials.push(json!({
            "app_id": 0, "category_id": "", "category_name": "", "check_flag": 1,
            "duration": bg_us, "effect_id": "", "formula_id": "", "id": mat_id,
            "intensifies_path": "", "music_id": "", "name": fname, "path": bg_slash,
            "resource_id": "", "source_platform": 0, "team_id": "", "text_id": "",
            "tone_speaker": "", "tone_type": "", "type": "extract_music",
            "video_id": "", "wave_points": []
        }));
        speeds.push(json!({
            "curve_speed": null, "id": spd_id, "mode": 0, "speed": 1.0, "type": "speed"
        }));
        meta_videos.push(json!({
            "create_time": created_s, "duration": bg_us, "extra_info": fname,
            "file_Path": bg_slash, "height": 0, "id": meta_id, "import_time": created_s,
            "md5": "", "metetype": "music",
            "roughcut_time_range": { "duration": bg_us, "start": 0 },
            "type": 0, "width": 0
        }));
        virtual_children.push(json!({ "child_id": meta_id, "parent_id": "" }));

        // Note: BG audio also plays at 1.0x — user can manually stretch in CapCut
        // if they want it synced with the slowed video.
        tracks.push(json!({
            "attribute": 0, "flag": 0, "id": next_uuid_upper(),
            "segments": [{
                "cartoon": false, "clip": null, "enable_adjust": false,
                "enable_color_curves": true, "enable_color_wheels": true, "enable_lut": false,
                "extra_material_refs": [spd_id], "group_id": "", "hdr_settings": null,
                "id": next_uuid_upper(), "intensifies_audio": false, "is_placeholder": false,
                "is_tone_modify": false, "keyframe_refs": [], "last_nonzero_volume": 1.0,
                "material_id": mat_id, "render_index": 0, "reverse": false,
                "source_timerange": { "duration": bg_us, "start": 0 },
                "speed": 1.0,
                "target_timerange": { "duration": bg_us, "start": 0 },
                "template_id": "", "track_attribute": 0, "track_render_index": 0,
                "visible": true, "volume": req.orig_audio_volume.clamp(0.0, 2.0)
            }],
            "type": "audio"
        }));
    }

    // Subtitles — remapped to output timeline
    let mut sub_segs_sorted: Vec<&SrtSegment> = req
        .segments
        .iter()
        .filter(|s| !s.hide_sub)
        .collect();
    sub_segs_sorted.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    let mut text_materials: Vec<Value> = Vec::new();
    let mut text_track_segments: Vec<Value> = Vec::new();

    for (idx, seg) in sub_segs_sorted.iter().enumerate() {
        let raw_txt = if !seg.translated_text.trim().is_empty() {
            seg.translated_text.trim()
        } else {
            seg.original_text.trim()
        };
        let clean_txt = single_line_sub(raw_txt);
        if clean_txt.is_empty() {
            continue;
        }

        let out_start = source_to_output_time(&chunks, seg.start_sec);
        let out_end_raw = source_to_output_time(&chunks, seg.end_sec);
        let start_us = sec_to_us(out_start);
        let mut end_us = sec_to_us(out_end_raw).max(start_us + 250_000);

        if idx + 1 < sub_segs_sorted.len() {
            let next_start = source_to_output_time(&chunks, sub_segs_sorted[idx + 1].start_sec);
            let next_us = sec_to_us(next_start);
            if next_us > start_us + 150_000 && end_us > next_us - 20_000 {
                end_us = next_us - 20_000;
            }
        }
        let dur_us = (end_us - start_us).max(150_000);
        max_timeline_us = max_timeline_us.max(start_us + dur_us);

        let mat_id = next_uuid_upper();
        let safe_txt = escape_capcut_rich_text(&clean_txt);
        let content_xml = format!("<size=7><color=(1.0,1.0,1.0,1.0)>{safe_txt}</color></size>");

        text_materials.push(json!({
            "add_type": 2, "alignment": 1, "background_alpha": 1.0, "background_color": "",
            "background_height": 1.0, "background_horizontal_offset": 0.0,
            "background_round_radius": 0.0, "background_style": 0,
            "background_vertical_offset": 0.0, "background_width": 1.0, "bold_width": 0.0,
            "border_color": "#000000", "border_width": 0.08, "check_flag": 7,
            "content": content_xml, "font_category_id": "", "font_category_name": "",
            "font_id": "", "font_name": "", "font_path": "", "font_resource_id": "",
            "font_size": 7.0, "font_source_platform": 0, "font_team_id": "",
            "font_title": "", "font_url": "", "fonts": [], "global_alpha": 1.0,
            "group_id": "", "has_shadow": false, "id": mat_id, "initial_scale": 1.0,
            "is_rich_text": false, "italic_degree": 0, "ktv_color": "", "layer_weight": 1,
            "letter_spacing": 0.0, "line_spacing": 0.02, "name": "", "recognize_type": 0,
            "shadow_alpha": 0.8, "shadow_angle": -45.0, "shadow_color": "",
            "shadow_distance": 8.0, "shadow_point": { "x": 1.0, "y": -1.0 },
            "shadow_smoothing": 1.0, "shape_clip_x": false, "shape_clip_y": false,
            "style_name": "", "sub_type": 0, "text_alpha": 1.0, "text_color": "#ffffff",
            "text_preset_resource_id": "", "text_size": 30, "text_to_audio_ids": [],
            "tts_auto_update": false, "type": "subtitle", "typesetting": 0,
            "underline": false, "underline_offset": 0.22, "underline_width": 0.05,
            "use_effect_default_color": false, "words": []
        }));

        text_track_segments.push(json!({
            "cartoon": false,
            "clip": {
                "alpha": 1.0,
                "flip": { "horizontal": false, "vertical": false },
                "rotation": 0.0,
                "scale": { "x": 1.0, "y": 1.0 },
                "transform": { "x": 0.0, "y": -0.76 }
            },
            "enable_adjust": false, "enable_color_curves": true, "enable_color_wheels": true,
            "enable_lut": false, "extra_material_refs": [], "group_id": "",
            "hdr_settings": null, "id": next_uuid_upper(), "intensifies_audio": false,
            "is_placeholder": false, "is_tone_modify": false, "keyframe_refs": [],
            "last_nonzero_volume": 1.0, "material_id": mat_id, "render_index": 14000,
            "reverse": false, "source_timerange": null, "speed": 1.0,
            "target_timerange": { "duration": dur_us, "start": start_us },
            "template_id": "", "track_attribute": 0, "track_render_index": 2,
            "visible": true, "volume": 1.0
        }));
    }

    let subtitle_cues = text_track_segments.len();
    if !text_track_segments.is_empty() {
        tracks.push(json!({
            "attribute": 0, "flag": 0, "id": next_uuid_upper(),
            "segments": text_track_segments, "type": "text"
        }));
    }

    let platform_obj = json!({
        "app_id": 359289, "app_source": "cc", "app_version": "1.5.1",
        "device_id": "", "hard_disk_id": "", "mac_address": "",
        "os": "windows", "os_version": "10.0.22631"
    });

    let draft_content = json!({
        "canvas_config": { "height": h, "ratio": "original", "width": w },
        "color_space": 0,
        "config": {
            "adjust_max_index": 1, "attachment_info": [], "combination_max_index": 1,
            "export_range": null, "extract_audio_last_index": 1,
            "lyrics_recognition_id": "", "lyrics_sync": true, "lyrics_taskinfo": [],
            "maintrack_adsorb": true, "material_save_mode": 0,
            "original_sound_last_index": 1, "record_audio_last_index": 1,
            "sticker_max_index": 1, "subtitle_recognition_id": "",
            "subtitle_sync": true, "subtitle_taskinfo": [],
            "video_mute": false, "zoom_info_params": null
        },
        "cover": null,
        "create_time": created_s,
        "duration": max_timeline_us,
        "extra_info": null,
        "fps": 30.0,
        "free_render_index_mode_on": false,
        "group_container": null,
        "id": content_id,
        "keyframes": {
            "adjusts": [], "audios": [], "filters": [],
            "handwrites": [], "stickers": [], "texts": [], "videos": []
        },
        "last_modified_platform": platform_obj,
        "materials": {
            "audio_balances": [], "audio_effects": [], "audio_fades": [],
            "audios": audio_materials, "beats": [], "canvases": canvases,
            "chromas": [], "color_curves": [], "drafts": [], "effects": [],
            "handwrites": [], "hsl": [], "images": [], "log_color_wheels": [],
            "manual_deformations": [], "masks": [], "material_animations": [],
            "placeholders": [], "plugin_effects": [], "primary_color_wheels": [],
            "realtime_denoises": [], "speeds": speeds, "stickers": [],
            "tail_leaders": [], "text_templates": [], "texts": text_materials,
            "transitions": [], "video_effects": [], "video_trackings": [],
            "videos": [video_material]
        },
        "mutable_config": null,
        "name": draft_name,
        "new_version": "68.0.1",
        "platform": platform_obj,
        "relationships": [],
        "render_index_track_mode_on": true,
        "retouch_cover": null,
        "source": "default",
        "static_cover_image_path": "",
        "tracks": tracks,
        "update_time": created_s,
        "version": 360000
    });

    let fold_slash = slash_path(draft_dir);
    let draft_root_str = draft_root.to_string_lossy().to_string();

    let draft_meta_info = json!({
        "draft_cloud_last_action_download": false,
        "draft_cloud_purchase_info": "",
        "draft_cloud_template_id": "",
        "draft_cloud_tutorial_info": "",
        "draft_cloud_videocut_purchase_info": "",
        "draft_cover": "draft_cover.jpg",
        "draft_deeplink_url": "",
        "draft_enterprise_info": {
            "draft_enterprise_extra": "", "draft_enterprise_id": "", "draft_enterprise_name": ""
        },
        "draft_fold_path": fold_slash,
        "draft_id": draft_id,
        "draft_is_article_video_draft": false,
        "draft_is_from_deeplink": "false",
        "draft_materials": [
            { "type": 0, "value": meta_videos },
            { "type": 1, "value": [] },
            { "type": 2, "value": [] },
            { "type": 3, "value": [] },
            { "type": 6, "value": [] },
            { "type": 7, "value": [] },
            { "type": 8, "value": [] }
        ],
        "draft_materials_copied_info": [],
        "draft_name": draft_name,
        "draft_removable_storage_device": draft_root_str.chars().take(2).collect::<String>(),
        "draft_root_path": draft_root_str,
        "draft_segment_extra_info": [],
        "draft_timeline_materials_size_": total_media_bytes,
        "tm_draft_cloud_completed": "",
        "tm_draft_cloud_modified": 0,
        "tm_draft_create": created_us,
        "tm_draft_modified": created_us,
        "tm_duration": max_timeline_us
    });

    let draft_agency_config = json!({
        "marterials": null,
        "use_converter": false,
        "video_resolution": 720
    });

    let draft_virtual_store = json!({
        "draft_materials": [],
        "draft_virtual_store": [
            { "type": 0, "value": [{ "creation_time": 0, "display_name": "", "filter_type": 0, "id": "", "import_time": 0, "sort_sub_type": 0, "sort_type": 0 }] },
            { "type": 1, "value": virtual_children },
            { "type": 2, "value": [] }
        ]
    });

    let content_bytes = serde_json::to_vec(&draft_content)?;
    std::fs::write(draft_dir.join("draft_content.json"), &content_bytes)?;
    std::fs::write(draft_dir.join("draft_content.json.bak"), &content_bytes)?;
    std::fs::write(draft_dir.join("template.tmp"), &content_bytes)?;
    std::fs::write(draft_dir.join("draft_meta_info.json"), serde_json::to_vec(&draft_meta_info)?)?;
    std::fs::write(draft_dir.join("draft_agency_config.json"), serde_json::to_vec(&draft_agency_config)?)?;
    std::fs::write(draft_dir.join("draft_virtual_store.json"), serde_json::to_vec(&draft_virtual_store)?)?;

    // Register in root_meta_info.json
    let mut root_meta: Value = if root_meta_path.is_file() {
        let raw = std::fs::read_to_string(root_meta_path).unwrap_or_default();
        serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "all_draft_store": [], "draft_ids": 0, "root_path": slash_path(root_meta_path.parent().unwrap_or(draft_root)) }))
    } else {
        json!({
            "all_draft_store": [],
            "draft_ids": 0,
            "root_path": slash_path(root_meta_path.parent().unwrap_or(draft_root))
        })
    };

    let new_entry = json!({
        "draft_cloud_last_action_download": false,
        "draft_cloud_purchase_info": "",
        "draft_cloud_template_id": "",
        "draft_cloud_tutorial_info": "",
        "draft_cloud_videocut_purchase_info": "",
        "draft_cover": format!("{}/draft_cover.jpg", fold_slash),
        "draft_fold_path": fold_slash,
        "draft_id": draft_id,
        "draft_json_file": format!("{}/draft_content.json", fold_slash),
        "draft_name": draft_name,
        "draft_root_path": slash_path(draft_root),
        "draft_timeline_materials_size": total_media_bytes,
        "tm_draft_cloud_completed": "",
        "tm_draft_cloud_modified": 0,
        "tm_draft_create": created_us,
        "tm_draft_modified": created_us,
        "tm_duration": max_timeline_us
    });

    if let Some(arr) = root_meta.get_mut("all_draft_store").and_then(|v| v.as_array_mut()) {
        arr.insert(0, new_entry);
    } else {
        root_meta["all_draft_store"] = json!([new_entry]);
    }
    let next_ids = root_meta.get("draft_ids").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
    root_meta["draft_ids"] = json!(next_ids);
    std::fs::write(root_meta_path, serde_json::to_vec(&root_meta)?)?;

    Ok(CapCutExportResponse {
        draft_name: draft_name.to_string(),
        draft_dir: draft_dir.to_string_lossy().to_string(),
        capcut_root: draft_root.to_string_lossy().to_string(),
        voice_clips: voice_clips_count,
        subtitle_cues,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use hound::{SampleFormat, WavSpec, WavWriter};

    fn make_wav(path: &Path, samples: &[f32]) {
        let spec = WavSpec {
            channels: 1,
            sample_rate: 24_000,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let mut w = WavWriter::create(path, spec).unwrap();
        for &s in samples {
            w.write_sample((s * 32767.0) as i16).unwrap();
        }
        w.finalize().unwrap();
    }

    #[test]
    fn test_write_capcut_draft_bundle_creates_valid_tracks_and_root_meta() {
        let tmp = std::env::temp_dir().join("ai_dub_capcut_export_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let video_p = tmp.join("source.mp4");
        std::fs::write(&video_p, b"fake mp4").unwrap();
        let line1_p = tmp.join("line_0001.wav");
        make_wav(&line1_p, &vec![0.1; 24_000]);
        let bg_p = tmp.join("no_vocals.wav");
        make_wav(&bg_p, &vec![0.05; 48_000]);

        let draft_root = tmp.join("CapCut Drafts");
        let draft_dir = draft_root.join("TestProj");
        let root_meta_path = tmp.join("root_meta_info.json");

        let req = CapCutExportRequest {
            project_name: "TestProj".into(),
            video_path: video_p.to_string_lossy().to_string(),
            master_wav_path: None,
            no_vocals_path: Some(bg_p.to_string_lossy().to_string()),
            orig_audio_volume: 0.75,
            dub_audio_volume: 1.0,
            segments: vec![SrtSegment {
                id: 1,
                start_sec: 0.5,
                end_sec: 2.0,
                original_text: "Hello".into(),
                translated_text: "Xin chào\nmọi người".into(),
                wav_path: Some(line1_p.to_string_lossy().to_string()),
                final_dur: Some(1.0),
                voice_start_sec: Some(0.3),
                ..Default::default()
            }],
        };

        let resp = write_capcut_draft_bundle(
            &req,
            &1920,
            &1080,
            5.0,
            "TestProj",
            &draft_dir,
            &draft_root,
            &root_meta_path,
        )
        .unwrap();

        assert_eq!(resp.voice_clips, 1);
        assert_eq!(resp.subtitle_cues, 1);
        assert!(draft_dir.join("draft_content.json").is_file());
        assert!(draft_dir.join("draft_meta_info.json").is_file());

        let dc: Value = serde_json::from_str(&std::fs::read_to_string(draft_dir.join("draft_content.json")).unwrap()).unwrap();
        let tracks = dc["tracks"].as_array().unwrap();
        // 1 video + 1 voice audio + 1 bg audio + 1 text
        assert_eq!(tracks.len(), 4);
        assert_eq!(dc["materials"]["texts"][0]["content"].as_str().unwrap(), "<size=7><color=(1.0,1.0,1.0,1.0)>Xin chào mọi người</color></size>");

        let rm: Value = serde_json::from_str(&std::fs::read_to_string(&root_meta_path).unwrap()).unwrap();
        assert_eq!(rm["draft_ids"].as_u64().unwrap(), 1);
        assert_eq!(rm["all_draft_store"][0]["draft_name"].as_str().unwrap(), "TestProj");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
