#![recursion_limit = "256"]

pub mod ai_translator;
pub mod capcut_exporter;
pub mod ffmpeg_editor;
pub mod models;
pub mod omnivoice_bridge;
pub mod timeline_audio;
pub mod vocal_separator;
pub mod whisper_engine;
pub mod workspace_optimizer;

use models::{
    configure_tokio_cmd_no_window, ExtraAudioTrack, ExtractSubtitlesResponse, GlossaryEntry,
    MediaProbeInfo, OmniRenderConfig, ProgressEvent, ProjectMeta, ProjectStateResponse,
    RenderAllResponse, RenderSingleResponse, SeparateVocalsResponse, SessionRestoreResponse,
    SrtSegment, SystemStatus, TimelineSummary, TranslateConfig, TrimRefResponse, VideoClipSegment,
    VideoExportConfig, VoiceProfileConfig,
};
use omnivoice_bridge::OmniVoiceBridge;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::process::Command;
use tokio::sync::Mutex;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct AppState {
    pub gpu_mutex: Mutex<()>,
    pub omnivoice: Mutex<OmniVoiceBridge>,
    pub active_vram_owner: Mutex<String>,
    pub root_dir: PathBuf,
    pub active_project_id: std::sync::Mutex<String>,
}

fn read_meta_sync(proj_dir: &Path, fallback_id: &str) -> ProjectMeta {
    let meta_path = proj_dir.join("meta.json");
    if let Ok(raw) = std::fs::read_to_string(&meta_path) {
        if let Ok(mut meta) = serde_json::from_str::<ProjectMeta>(&raw) {
            if meta.id.trim().is_empty() {
                meta.id = fallback_id.to_string();
            }
            if meta.name.trim().is_empty() {
                meta.name = fallback_id.to_string();
            }
            return meta;
        }
    }
    ProjectMeta {
        id: fallback_id.to_string(),
        name: if fallback_id == "proj_default" {
            "Dự án 1".to_string()
        } else {
            fallback_id.to_string()
        },
        updated_at_ms: now_ms(),
        ..Default::default()
    }
}

fn write_meta_sync(proj_dir: &Path, meta: &ProjectMeta) {
    let _ = std::fs::create_dir_all(proj_dir);
    let meta_path = proj_dir.join("meta.json");
    if let Ok(json) = serde_json::to_string_pretty(meta) {
        let _ = std::fs::write(meta_path, json.as_bytes());
    }
}

fn copy_dir_wavs_sync(src_dir: &Path, dst_dir: &Path) {
    if !src_dir.is_dir() {
        return;
    }
    let _ = std::fs::create_dir_all(dst_dir);
    if let Ok(entries) = std::fs::read_dir(src_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("wav") {
                if let Some(name) = p.file_name() {
                    let _ = std::fs::copy(&p, dst_dir.join(name));
                }
            }
        }
    }
}

fn list_projects_sync(projects_root: &Path) -> Vec<ProjectMeta> {
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(projects_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Some(id) = p.file_name().and_then(|n| n.to_str()) {
                    out.push(read_meta_sync(&p, id));
                }
            }
        }
    }
    out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
    out
}

impl AppState {
    pub fn from_root_dir(root_dir: PathBuf) -> Self {
        let projects_root = root_dir.join("projects");
        let global_voice = root_dir.join("global_voice");
        let _ = std::fs::create_dir_all(&root_dir);
        let _ = std::fs::create_dir_all(&projects_root);
        let _ = std::fs::create_dir_all(&global_voice);

        // Migrate legacy single-workspace data into proj_legacy if projects/ is empty
        let existing_projects = list_projects_sync(&projects_root);
        if existing_projects.is_empty()
            && (root_dir.join("autosave_segments.json").is_file()
                || root_dir.join("extracted.srt").is_file())
        {
            let legacy_dir = projects_root.join("proj_legacy");
            let _ = std::fs::create_dir_all(&legacy_dir);
            for fname in ["autosave_segments.json", "extracted.srt", "timeline_dub.wav"] {
                let src = root_dir.join(fname);
                if src.is_file() {
                    let _ = std::fs::copy(&src, legacy_dir.join(fname));
                }
            }
            copy_dir_wavs_sync(
                &root_dir.join("omnivoice_lines"),
                &legacy_dir.join("omnivoice_lines"),
            );
            let mut seg_count = 0usize;
            if let Ok(raw) = std::fs::read_to_string(legacy_dir.join("autosave_segments.json")) {
                if let Ok(parsed) = serde_json::from_str::<Vec<SrtSegment>>(&raw) {
                    seg_count = parsed.len();
                }
            }
            let meta = ProjectMeta {
                id: "proj_legacy".to_string(),
                name: "Dự án trước đó".to_string(),
                segment_count: seg_count,
                updated_at_ms: now_ms(),
                ..Default::default()
            };
            write_meta_sync(&legacy_dir, &meta);
        }

        // Also seed global_voice from legacy omnivoice_lines/ref_clean.wav if global_voice is empty
        let legacy_ref = root_dir.join("omnivoice_lines").join("ref_clean.wav");
        let global_ref = global_voice.join("ref_clean.wav");
        if !global_ref.is_file() && legacy_ref.is_file() {
            let _ = std::fs::copy(&legacy_ref, &global_ref);
            let prof_path = global_voice.join("voice_profile.json");
            if !prof_path.is_file() {
                let prof = VoiceProfileConfig {
                    ref_audio_path: global_ref.to_string_lossy().to_string(),
                    ref_clean_path: global_ref.to_string_lossy().to_string(),
                    ..Default::default()
                };
                if let Ok(j) = serde_json::to_string_pretty(&prof) {
                    let _ = std::fs::write(prof_path, j.as_bytes());
                }
            }
        }

        // Determine active project
        let active_txt = root_dir.join("active_project.txt");
        let mut active_id = std::fs::read_to_string(&active_txt)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|id| !id.is_empty() && projects_root.join(id).is_dir())
            .unwrap_or_default();

        if active_id.is_empty() {
            let list = list_projects_sync(&projects_root);
            if let Some(first) = list.first() {
                active_id = first.id.clone();
            } else {
                active_id = "proj_default".to_string();
                let def_dir = projects_root.join(&active_id);
                let meta = ProjectMeta {
                    id: active_id.clone(),
                    name: "Dự án 1".to_string(),
                    updated_at_ms: now_ms(),
                    ..Default::default()
                };
                write_meta_sync(&def_dir, &meta);
            }
        }
        let _ = std::fs::write(&active_txt, active_id.as_bytes());

        Self {
            gpu_mutex: Mutex::new(()),
            omnivoice: Mutex::new(OmniVoiceBridge::new()),
            active_vram_owner: Mutex::new("Idle".to_string()),
            root_dir,
            active_project_id: std::sync::Mutex::new(active_id),
        }
    }

    pub fn new() -> Self {
        Self::from_root_dir(models::resolve_work_dir())
    }

    pub fn projects_root(&self) -> PathBuf {
        self.root_dir.join("projects")
    }

    pub fn global_voice_dir(&self) -> PathBuf {
        self.root_dir.join("global_voice")
    }

    pub fn active_id(&self) -> String {
        self.active_project_id
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "proj_default".to_string())
    }

    pub fn set_active_id(&self, id: &str) {
        if let Ok(mut guard) = self.active_project_id.lock() {
            *guard = id.to_string();
        }
        let _ = std::fs::write(self.root_dir.join("active_project.txt"), id.as_bytes());
    }

    pub fn project_dir(&self) -> PathBuf {
        self.projects_root().join(self.active_id())
    }

    fn lines_dir(&self) -> PathBuf {
        self.project_dir().join("omnivoice_lines")
    }

    fn master_dub_wav(&self) -> PathBuf {
        self.project_dir().join("timeline_dub.wav")
    }
}

fn clear_stale_project_audio(proj_dir: &Path) {
    let lines_dir = proj_dir.join("omnivoice_lines");
    if let Ok(entries) = std::fs::read_dir(&lines_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                if name.starts_with("line_") && name.ends_with(".wav") {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }
    let master = proj_dir.join("timeline_dub.wav");
    if master.is_file() {
        let _ = std::fs::remove_file(&master);
    }
}

fn cleanup_orphan_wavs(lines_dir: &Path, segments: &[SrtSegment]) {
    if !lines_dir.is_dir() {
        return;
    }
    let keep_ids: HashSet<usize> = segments
        .iter()
        .filter(|s| !s.hide_voice)
        .map(|s| s.id)
        .collect();
    if let Ok(entries) = std::fs::read_dir(lines_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                if let Some(rest) = name.strip_prefix("line_").and_then(|s| s.strip_suffix(".wav")) {
                    if let Ok(id) = rest.parse::<usize>() {
                        if !keep_ids.contains(&id) {
                            let _ = std::fs::remove_file(&p);
                        }
                    }
                }
            }
        }
    }
}

fn save_session_segments_sync(proj_dir: &Path, segments: &[SrtSegment]) {
    let _ = std::fs::create_dir_all(proj_dir);
    let tmp_path = proj_dir.join("autosave_segments.json.tmp");
    let path = proj_dir.join("autosave_segments.json");
    if let Ok(json) = serde_json::to_string_pretty(segments) {
        if std::fs::write(&tmp_path, json.as_bytes()).is_ok() {
            let _ = std::fs::rename(&tmp_path, &path);
        }
    }
    let fallback_id = proj_dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("proj_default");
    let mut meta = read_meta_sync(proj_dir, fallback_id);
    meta.segment_count = segments.len();
    meta.updated_at_ms = now_ms();
    write_meta_sync(proj_dir, &meta);
}

async fn save_session_segments(proj_dir: &Path, segments: &[SrtSegment]) {
    let _ = tokio::fs::create_dir_all(proj_dir).await;
    let path = proj_dir.join("autosave_segments.json");
    if let Ok(json) = serde_json::to_string_pretty(segments) {
        let _ = tokio::fs::write(path, json.as_bytes()).await;
    }
    let fallback_id = proj_dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("proj_default");
    let mut meta = read_meta_sync(proj_dir, fallback_id);
    meta.segment_count = segments.len();
    meta.updated_at_ms = now_ms();
    write_meta_sync(proj_dir, &meta);
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

async fn check_binary_ok(bin: &str, arg: &str) -> bool {
    let mut cmd = Command::new(bin);
    configure_tokio_cmd_no_window(&mut cmd);
    models::apply_runtime_env_to_cmd(&mut cmd);
    cmd.arg(arg);
    match cmd.output().await {
        Ok(o) => o.status.success(),
        Err(_) => false,
    }
}

#[tauri::command]
async fn get_system_status(state: State<'_, AppState>) -> Result<SystemStatus, String> {
    let python_bin = models::resolve_python_bin();
    let ffmpeg_bin = models::resolve_tool_bin("ffmpeg");
    let (ffmpeg_ok, python_ok) = tokio::join!(
        check_binary_ok(&ffmpeg_bin, "-version"),
        check_binary_ok(&python_bin, "--version")
    );

    let rt_hf = models::load_runtime_env().hf_home;
    let hf_home = std::env::var("HF_HOME").unwrap_or_else(|_| {
        if !rt_hf.trim().is_empty() {
            rt_hf
        } else if Path::new(r"D:\huggingface_cache").is_dir() {
            r"D:\huggingface_cache".to_string()
        } else {
            "(default ~/.cache/huggingface)".to_string()
        }
    });

    let active_vram_owner = state.active_vram_owner.lock().await.clone();
    let health = {
        let bridge = state.omnivoice.lock().await;
        bridge.health().await
    };

    Ok(SystemStatus {
        ffmpeg_ok,
        python_ok,
        hf_home,
        active_vram_owner,
        work_dir: state.project_dir().to_string_lossy().to_string(),
        omnivoice_running: health.is_some(),
        omnivoice_model_loaded: health.as_ref().map(|h| h.model_loaded).unwrap_or(false),
        vram_allocated_gb: health.as_ref().map(|h| h.vram_allocated_gb).unwrap_or(0.0),
    })
}

#[tauri::command]
async fn probe_video_info(path: String) -> Result<MediaProbeInfo, String> {
    ffmpeg_editor::probe_media(Path::new(&path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn extract_subtitles(
    app: AppHandle,
    state: State<'_, AppState>,
    media_path: String,
    model_size: String,
    language_hint: Option<String>,
) -> Result<ExtractSubtitlesResponse, String> {
    let _gpu_guard = state.gpu_mutex.lock().await;

    // Crucial 4GB VRAM safety: always unload & stop OmniVoice before Whisper touches CUDA.
    {
        let mut omni = state.omnivoice.lock().await;
        let _ = omni.unload_and_stop().await;
    }

    {
        *state.active_vram_owner.lock().await = "Whisper (CUDA)".to_string();
    }
    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "whisper".to_string(),
            done: 5,
            total: 100,
            message: format!("Đang khởi chạy Whisper ({model_size}) + VAD..."),
        },
    );

    let proj_dir = state.project_dir();
    let _ = tokio::fs::create_dir_all(&proj_dir).await;
    let app_log = app.clone();
    let res = whisper_engine::transcribe_to_segments(
        Path::new(&media_path),
        &proj_dir,
        &model_size,
        language_hint.as_deref(),
        move |msg| {
            let _ = app_log.emit("dub://log", msg);
        },
    )
    .await;

    *state.active_vram_owner.lock().await = "Idle".to_string();

    let (detected_language, segments) = res.map_err(|e| e.to_string())?;
    clear_stale_project_audio(&proj_dir);
    let srt_path = proj_dir.join("extracted.srt");
    let srt_text = whisper_engine::segments_to_srt(&segments, false);
    tokio::fs::write(&srt_path, srt_text.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    save_session_segments(&proj_dir, &segments).await;

    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "whisper".to_string(),
            done: 100,
            total: 100,
            message: format!(
                "Bóc xong {} dòng phụ đề (ngôn ngữ: {})",
                segments.len(),
                detected_language
            ),
        },
    );

    Ok(ExtractSubtitlesResponse {
        detected_language,
        srt_path: srt_path.to_string_lossy().to_string(),
        segments,
    })
}

#[tauri::command]
async fn import_srt_file(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<SrtSegment>, String> {
    let raw = tokio::fs::read_to_string(&path)
        .await
        .map_err(|e| format!("Không đọc được file SRT: {e}"))?;
    let segs = whisper_engine::parse_srt_str(&raw);
    let proj_dir = state.project_dir();
    clear_stale_project_audio(&proj_dir);
    save_session_segments(&proj_dir, &segs).await;
    Ok(segs)
}

async fn load_project_state_inner(
    proj_dir: &Path,
    project_id: &str,
) -> Result<ProjectStateResponse, String> {
    let mut meta = read_meta_sync(proj_dir, project_id);
    let mut segs = Vec::new();
    let autosave_path = proj_dir.join("autosave_segments.json");
    if autosave_path.is_file() {
        if let Ok(raw) = tokio::fs::read_to_string(&autosave_path).await {
            if let Ok(parsed) = serde_json::from_str::<Vec<SrtSegment>>(&raw) {
                segs = parsed;
            }
        }
    }
    if segs.is_empty() && !autosave_path.is_file() {
        let extracted_path = proj_dir.join("extracted.srt");
        if extracted_path.is_file() {
            if let Ok(raw) = tokio::fs::read_to_string(&extracted_path).await {
                segs = whisper_engine::parse_srt_str(&raw);
            }
        }
    }

    if segs.is_empty() {
        meta.segment_count = 0;
        write_meta_sync(proj_dir, &meta);
        return Ok(ProjectStateResponse {
            meta,
            segments: Vec::new(),
            timeline: None,
        });
    }

    let lines_dir = proj_dir.join("omnivoice_lines");
    let master_path = proj_dir.join("timeline_dub.wav");
    timeline_audio::ensure_unique_segment_ids(&mut segs);
    let (segs, timeline) = tokio::task::spawn_blocking(move || {
        let count = timeline_audio::reconcile_segments_with_disk(&lines_dir, &mut segs);
        let tl = if count > 0 {
            timeline_audio::assemble_timeline_wav(&segs, &master_path).ok()
        } else {
            None
        };
        (segs, tl)
    })
    .await
    .map_err(|e| e.to_string())?;

    save_session_segments(proj_dir, &segs).await;
    meta = read_meta_sync(proj_dir, project_id);
    Ok(ProjectStateResponse {
        meta,
        segments: segs,
        timeline,
    })
}

#[tauri::command]
async fn load_last_session(
    state: State<'_, AppState>,
) -> Result<SessionRestoreResponse, String> {
    let res = load_project_state_inner(&state.project_dir(), &state.active_id()).await?;
    Ok(SessionRestoreResponse {
        segments: res.segments,
        timeline: res.timeline,
    })
}

#[tauri::command]
async fn export_srt_file(
    path: String,
    segments: Vec<SrtSegment>,
    use_translated: bool,
) -> Result<String, String> {
    let content = whisper_engine::segments_to_srt(&segments, use_translated);
    tokio::fs::write(&path, content.as_bytes())
        .await
        .map_err(|e| format!("Không ghi được file SRT: {e}"))?;
    Ok(path)
}

#[tauri::command]
fn get_preset_glossary() -> Vec<GlossaryEntry> {
    ai_translator::default_delta_force_glossary()
}

#[tauri::command]
fn get_default_translation_prompt() -> String {
    ai_translator::default_translation_rules_prompt()
}

#[tauri::command]
async fn split_long_subtitles(
    state: State<'_, AppState>,
    segments: Vec<SrtSegment>,
    max_chars: Option<usize>,
) -> Result<Vec<SrtSegment>, String> {
    let split = whisper_engine::split_long_segments(&segments, max_chars.unwrap_or(52));
    save_session_segments(&state.project_dir(), &split).await;
    Ok(split)
}

#[tauri::command]
async fn translate_srt_batch(
    app: AppHandle,
    state: State<'_, AppState>,
    segments: Vec<SrtSegment>,
    config: TranslateConfig,
) -> Result<Vec<SrtSegment>, String> {
    let total_lines = segments.len();
    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "translate".to_string(),
            done: 5,
            total: 100,
            message: format!("Đang gửi {} câu phụ đề sang {}...", total_lines, config.provider),
        },
    );
    let proj_dir = state.project_dir();
    let app_prog = app.clone();
    let app_cp = app.clone();
    let proj_dir_cp = proj_dir.clone();
    let translated = ai_translator::translate_segments_with_checkpoint(
        &segments,
        &config,
        move |done, total, msg| {
            let pct = if total > 0 {
                10 + ((done * 85) / total).min(85)
            } else {
                10
            };
            let _ = app_prog.emit(
                "dub://progress",
                ProgressEvent {
                    stage: "translate".to_string(),
                    done: pct,
                    total: 100,
                    message: msg.clone(),
                },
            );
            let _ = app_prog.emit("dub://log", msg);
        },
        move |partial| {
            save_session_segments_sync(&proj_dir_cp, partial);
            let _ = app_cp.emit("dub://translate-partial", partial);
        },
    )
    .await
    .map_err(|e| e.to_string())?;
    save_session_segments(&proj_dir, &translated).await;
    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "translate".to_string(),
            done: 100,
            total: 100,
            message: format!("Đã dịch xong {}/{} câu qua {}", translated.len(), total_lines, config.provider),
        },
    );
    Ok(translated)
}

#[tauri::command]
async fn trim_reference_voice(
    app: AppHandle,
    state: State<'_, AppState>,
    audio_path: String,
    auto_trim: bool,
    start_sec: f64,
    end_sec: f64,
) -> Result<TrimRefResponse, String> {
    let voice_dir = state.global_voice_dir();
    tokio::fs::create_dir_all(&voice_dir)
        .await
        .map_err(|e| e.to_string())?;
    let res = {
        let mut omni = state.omnivoice.lock().await;
        omni.trim_ref_audio(&app, &audio_path, &voice_dir, auto_trim, start_sec, end_sec)
            .await
            .map_err(|e| e.to_string())?
    };

    let mut profile = load_voice_profile_inner(&state);
    profile.ref_audio_path = audio_path;
    profile.ref_clean_path = res.ref_clean_path.clone();
    profile.auto_trim = auto_trim;
    profile.trim_start_sec = start_sec;
    profile.trim_end_sec = end_sec;
    save_voice_profile_inner(&state, &profile);

    Ok(res)
}

#[tauri::command]
async fn render_all_omnivoice(
    app: AppHandle,
    state: State<'_, AppState>,
    segments: Vec<SrtSegment>,
    config: OmniRenderConfig,
    only_missing: Option<bool>,
) -> Result<RenderAllResponse, String> {
    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "omnivoice".to_string(),
            done: 5,
            total: 100,
            message: "Đang khởi động OmniVoice FP16 & kiểm tra VRAM...".to_string(),
        },
    );
    let _gpu_guard = state.gpu_mutex.lock().await;
    *state.active_vram_owner.lock().await = "OmniVoice (FP16)".to_string();

    let lines_dir = state.lines_dir();
    tokio::fs::create_dir_all(&lines_dir)
        .await
        .map_err(|e| e.to_string())?;

    let mut updated_segments = segments;
    timeline_audio::ensure_unique_segment_ids(&mut updated_segments);
    if only_missing.unwrap_or(false) {
        for seg in &mut updated_segments {
            if seg.merged_into_id.is_some() {
                seg.hide_voice = false;
                seg.merged_into_id = None;
            }
        }
        let ldir = lines_dir.clone();
        updated_segments = tokio::task::spawn_blocking(move || {
            timeline_audio::reconcile_segments_with_disk(&ldir, &mut updated_segments);
            updated_segments
        })
        .await
        .map_err(|e| e.to_string())?;
    } else {
        // Fresh full render: unhide previously merged/auto-hidden segments so grouping recalculates cleanly.
        for seg in &mut updated_segments {
            seg.hide_voice = false;
            seg.merged_into_id = None;
        }
    }

    let (grouped_all, follower_to_lead) = omnivoice_bridge::build_sentence_voice_segments(&updated_segments);
    if !follower_to_lead.is_empty() {
        let _ = app.emit(
            "dub://log",
            format!(
                "Gộp {} đoạn phụ đề liên tiếp thuộc cùng câu để đọc liền mạch ({} audio tổng).",
                follower_to_lead.len(),
                grouped_all.len()
            ),
        );
    }

    for seg in &mut updated_segments {
        if let Some(&lead_id) = follower_to_lead.get(&seg.id) {
            seg.hide_voice = true;
            seg.merged_into_id = Some(lead_id);
            seg.wav_path = None;
            seg.raw_dur = None;
            seg.final_dur = None;
            seg.applied_speedup = None;
            seg.voice_start_sec = None;
            let stale_wav = lines_dir.join(format!("line_{:04}.wav", seg.id));
            if stale_wav.is_file() {
                let _ = std::fs::remove_file(stale_wav);
            }
        }
    }

    let target_segments = if only_missing.unwrap_or(false) {
        let missing_ids: HashSet<usize> = updated_segments
            .iter()
            .filter(|s| s.wav_path.is_none() && !s.hide_voice)
            .map(|s| s.id)
            .collect();
        grouped_all
            .iter()
            .filter(|g| missing_ids.contains(&g.id))
            .cloned()
            .collect::<Vec<_>>()
    } else {
        grouped_all.clone()
    };

    let (results, elapsed_sec) = if target_segments.is_empty() {
        let _ = app.emit(
            "dub://progress",
            ProgressEvent {
                stage: "omnivoice".to_string(),
                done: 90,
                total: 100,
                message: "Các câu đã có giọng sẵn, đang ghép Timeline WAV...".to_string(),
            },
        );
        (Vec::new(), 0.0)
    } else {
        let render_res = {
            let mut omni = state.omnivoice.lock().await;
            omni.render_batch(&app, &target_segments, &grouped_all, &config, &lines_dir)
                .await
        };

        match render_res {
            Ok(v) => v,
            Err(e) => {
                *state.active_vram_owner.lock().await = "Idle".to_string();
                return Err(e.to_string());
            }
        }
    };

    let mut by_id: HashMap<usize, _> = results.into_iter().map(|r| (r.id, r)).collect();
    for seg in &mut updated_segments {
        if let Some(r) = by_id.remove(&seg.id) {
            seg.wav_path = Some(r.wav_path);
            seg.raw_dur = Some(r.raw_dur);
            seg.final_dur = Some(r.final_dur);
            seg.applied_speedup = Some(r.applied_speedup);
            seg.voice_start_sec = r.voice_start;
            seg.hide_voice = false;
            let _ = app.emit("dub://log", r.log);
        }
    }
    timeline_audio::assign_elastic_voice_starts(&mut updated_segments);

    let master_path = state.master_dub_wav();
    let proj_dir = state.project_dir();
    save_session_segments(&proj_dir, &updated_segments).await;
    let seg_clone = updated_segments.clone();
    let timeline = tokio::task::spawn_blocking(move || {
        timeline_audio::assemble_timeline_wav(&seg_clone, &master_path)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;

    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "omnivoice".to_string(),
            done: 100,
            total: 100,
            message: format!(
                "Hoàn tất {} câu trong {:.1}s | Master WAV {:.1}s",
                timeline.rendered_lines, elapsed_sec, timeline.total_duration_sec
            ),
        },
    );

    Ok(RenderAllResponse {
        segments: updated_segments,
        timeline,
        elapsed_sec,
    })
}

#[tauri::command]
async fn render_single_line(
    app: AppHandle,
    state: State<'_, AppState>,
    segment: SrtSegment,
    all_segments: Vec<SrtSegment>,
    config: OmniRenderConfig,
) -> Result<RenderSingleResponse, String> {
    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "omnivoice".to_string(),
            done: 8,
            total: 100,
            message: format!("Đang chuẩn bị đọc lại câu #{}...", segment.id),
        },
    );
    let _gpu_guard = state.gpu_mutex.lock().await;
    *state.active_vram_owner.lock().await = "OmniVoice (FP16)".to_string();

    let lines_dir = state.lines_dir();
    tokio::fs::create_dir_all(&lines_dir)
        .await
        .map_err(|e| e.to_string())?;

    let neighbor = omnivoice_bridge::compute_neighbor_window_map(&all_segments)
        .get(&segment.id)
        .copied()
        .unwrap_or(omnivoice_bridge::NeighborWindow {
            prev_voice_end: 0.0,
            prev_sub_start: 0.0,
            prev_sub_end: 0.0,
            next_start: segment.end_sec + 1.5,
        });

    let (result, elapsed_sec) = {
        let mut omni = state.omnivoice.lock().await;
        omni.render_single(&app, &segment, neighbor, &config, &lines_dir)
            .await
            .map_err(|e| e.to_string())?
    };

    let _ = app.emit("dub://log", result.log.clone());

    let mut updated_seg = segment;
    updated_seg.wav_path = Some(result.wav_path);
    updated_seg.raw_dur = Some(result.raw_dur);
    updated_seg.final_dur = Some(result.final_dur);
    updated_seg.applied_speedup = Some(result.applied_speedup);
    updated_seg.voice_start_sec = result.voice_start;
    updated_seg.hide_voice = false;

    let mut stitched_list = all_segments;
    if let Some(slot) = stitched_list.iter_mut().find(|s| s.id == updated_seg.id) {
        *slot = updated_seg.clone();
    } else {
        stitched_list.push(updated_seg.clone());
    }

    let lines_dir_rec = lines_dir.clone();
    stitched_list = tokio::task::spawn_blocking(move || {
        timeline_audio::reconcile_segments_with_disk(&lines_dir_rec, &mut stitched_list);
        timeline_audio::assign_elastic_voice_starts(&mut stitched_list);
        stitched_list
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Some(found) = stitched_list.iter().find(|s| s.id == updated_seg.id) {
        updated_seg = found.clone();
    }

    let proj_dir = state.project_dir();
    save_session_segments(&proj_dir, &stitched_list).await;
    let master_path = state.master_dub_wav();
    let timeline = tokio::task::spawn_blocking(move || {
        timeline_audio::assemble_timeline_wav(&stitched_list, &master_path)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;

    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "omnivoice".to_string(),
            done: 100,
            total: 100,
            message: format!("Đã đọc lại câu #{} trong {:.1}s", updated_seg.id, elapsed_sec),
        },
    );

    Ok(RenderSingleResponse {
        segment: updated_seg,
        timeline,
        elapsed_sec,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomParagraphTtsResponse {
    pub wav_path: String,
    pub duration_sec: f64,
    pub elapsed_sec: f64,
    pub sentence_count: usize,
}

fn split_paragraph_for_tts(raw: &str) -> Vec<String> {
    let mut primary: Vec<String> = Vec::new();
    let mut cur = String::new();

    for ch in raw.chars() {
        if ch == '\r' {
            continue;
        }
        if ch == '\n' {
            let trimmed = cur.trim().to_string();
            if !trimmed.is_empty() {
                primary.push(trimmed);
            }
            cur.clear();
            continue;
        }
        cur.push(ch);
        if matches!(ch, '.' | '!' | '?' | ';' | '…') {
            let trimmed = cur.trim().to_string();
            if !trimmed.is_empty() {
                primary.push(trimmed);
            }
            cur.clear();
        }
    }
    let tail = cur.trim().to_string();
    if !tail.is_empty() {
        primary.push(tail);
    }

    // Split overly long sentences at commas so each TTS chunk stays natural and stable
    let mut balanced: Vec<String> = Vec::new();
    for piece in primary {
        if piece.split_whitespace().count() <= 30 {
            balanced.push(piece);
        } else {
            let mut buf = String::new();
            for sub in piece.split(',') {
                let s = sub.trim();
                if s.is_empty() {
                    continue;
                }
                if !buf.is_empty() {
                    if buf.split_whitespace().count() + s.split_whitespace().count() > 26 {
                        balanced.push(buf.trim().to_string());
                        buf.clear();
                    } else {
                        buf.push_str(", ");
                    }
                }
                buf.push_str(s);
            }
            if !buf.trim().is_empty() {
                balanced.push(buf.trim().to_string());
            }
        }
    }

    // Merge tiny trailing chunks (< 3 words) with neighbor to prevent stutter
    let mut merged: Vec<String> = Vec::new();
    for item in balanced {
        if item.split_whitespace().count() < 3 && !merged.is_empty() {
            if let Some(last) = merged.last_mut() {
                last.push(' ');
                last.push_str(&item);
                continue;
            }
        }
        merged.push(item);
    }
    merged
}

fn concat_wav_files_with_pause(
    wav_paths: &[PathBuf],
    pause_ms: u32,
    out_path: &Path,
) -> Result<f64, String> {
    if wav_paths.is_empty() {
        return Err("Không có file audio nào để ghép.".to_string());
    }
    let first_reader = hound::WavReader::open(&wav_paths[0]).map_err(|e| e.to_string())?;
    let spec = first_reader.spec();
    drop(first_reader);

    let pause_samples = ((spec.sample_rate as u64 * pause_ms as u64) / 1000) as usize
        * spec.channels as usize;

    let mut writer = hound::WavWriter::create(out_path, spec).map_err(|e| e.to_string())?;
    let mut total_frames: u64 = 0;

    for (idx, p) in wav_paths.iter().enumerate() {
        let mut reader = hound::WavReader::open(p).map_err(|e| e.to_string())?;
        let r_spec = reader.spec();
        if r_spec.sample_format == hound::SampleFormat::Float {
            for s in reader.samples::<f32>() {
                let val = s.map_err(|e| e.to_string())?;
                if spec.sample_format == hound::SampleFormat::Float {
                    writer.write_sample(val).map_err(|e| e.to_string())?;
                } else {
                    let q = (val.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                    writer.write_sample(q).map_err(|e| e.to_string())?;
                }
                total_frames += 1;
            }
        } else {
            for s in reader.samples::<i16>() {
                let val = s.map_err(|e| e.to_string())?;
                if spec.sample_format == hound::SampleFormat::Float {
                    writer
                        .write_sample(val as f32 / i16::MAX as f32)
                        .map_err(|e| e.to_string())?;
                } else {
                    writer.write_sample(val).map_err(|e| e.to_string())?;
                }
                total_frames += 1;
            }
        }

        if idx + 1 < wav_paths.len() && pause_samples > 0 {
            for _ in 0..pause_samples {
                if spec.sample_format == hound::SampleFormat::Float {
                    writer.write_sample(0.0f32).map_err(|e| e.to_string())?;
                } else {
                    writer.write_sample(0i16).map_err(|e| e.to_string())?;
                }
            }
            total_frames += pause_samples as u64;
        }
    }

    writer.finalize().map_err(|e| e.to_string())?;
    let frames = total_frames / (spec.channels.max(1) as u64);
    Ok(frames as f64 / (spec.sample_rate.max(1) as f64))
}

#[tauri::command]
async fn render_custom_paragraph_tts(
    app: AppHandle,
    state: State<'_, AppState>,
    text: String,
    speaker: Option<String>,
    pause_ms: Option<u32>,
    config: OmniRenderConfig,
) -> Result<CustomParagraphTtsResponse, String> {
    let chunks = split_paragraph_for_tts(&text);
    if chunks.is_empty() {
        return Err("Đoạn văn trống, không có nội dung để đọc.".to_string());
    }

    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "omnivoice".to_string(),
            done: 8,
            total: 100,
            message: format!("Đang chuẩn bị đọc đoạn văn ({} câu)...", chunks.len()),
        },
    );

    let _gpu_guard = state.gpu_mutex.lock().await;
    *state.active_vram_owner.lock().await = "OmniVoice (Custom TTS)".to_string();

    let proj_dir = state.project_dir();
    let out_dir = proj_dir.join("custom_tts");
    let tmp_dir = out_dir.join(format!("tmp_{}", now_ms()));
    tokio::fs::create_dir_all(&tmp_dir)
        .await
        .map_err(|e| e.to_string())?;

    let spk_clean = speaker
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut temp_segments: Vec<SrtSegment> = Vec::with_capacity(chunks.len());
    for (idx, chunk) in chunks.iter().enumerate() {
        let start = (idx as f64) * 120.0;
        temp_segments.push(SrtSegment {
            id: 90001 + idx,
            start_sec: start,
            end_sec: start + 115.0,
            original_text: chunk.clone(),
            translated_text: chunk.clone(),
            wav_path: None,
            raw_dur: None,
            final_dur: None,
            applied_speedup: None,
            voice_start_sec: None,
            speaker: spk_clean.clone(),
            merged_into_id: None,
            hide_sub: false,
            hide_voice: false,
        });
    }

    let mut safe_cfg = config;
    safe_cfg.max_speedup = 1.0;
    safe_cfg.sync_mode = "voice_speedup".to_string();

    let (results, elapsed_sec) = {
        let mut omni = state.omnivoice.lock().await;
        omni.render_batch(&app, &temp_segments, &temp_segments, &safe_cfg, &tmp_dir)
            .await
            .map_err(|e| e.to_string())?
    };

    let mut ordered_wavs: Vec<PathBuf> = Vec::new();
    for seg in &temp_segments {
        if let Some(found) = results.iter().find(|r| r.id == seg.id) {
            let p = PathBuf::from(&found.wav_path);
            if p.is_file() {
                ordered_wavs.push(p);
            }
        }
    }

    if ordered_wavs.is_empty() {
        let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
        return Err("Không tạo được file âm thanh nào từ đoạn văn.".to_string());
    }

    let final_wav = out_dir.join(format!("tts_{}.wav", now_ms()));
    let final_wav_clone = final_wav.clone();
    let pause = pause_ms.unwrap_or(220).min(2000);
    let duration_sec = tokio::task::spawn_blocking(move || {
        concat_wav_files_with_pause(&ordered_wavs, pause, &final_wav_clone)
    })
    .await
    .map_err(|e| e.to_string())??;

    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;

    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "omnivoice".to_string(),
            done: 100,
            total: 100,
            message: format!(
                "Đã đọc xong đoạn văn ({} câu, {:.1}s) trong {:.1}s",
                chunks.len(),
                duration_sec,
                elapsed_sec
            ),
        },
    );

    Ok(CustomParagraphTtsResponse {
        wav_path: final_wav.to_string_lossy().to_string(),
        duration_sec,
        elapsed_sec,
        sentence_count: chunks.len(),
    })
}

#[tauri::command]
async fn export_audio_file(src_path: String, dst_path: String) -> Result<String, String> {
    let src = PathBuf::from(src_path.trim());
    if !src.is_file() {
        return Err("Không tìm thấy file âm thanh nguồn.".to_string());
    }
    let dst = PathBuf::from(dst_path.trim());
    if let Some(parent) = dst.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }
    tokio::fs::copy(&src, &dst)
        .await
        .map_err(|e| e.to_string())?;
    Ok(dst.to_string_lossy().to_string())
}

#[tauri::command]
async fn restitch_timeline_only(
    state: State<'_, AppState>,
    segments: Vec<SrtSegment>,
) -> Result<TimelineSummary, String> {
    let lines_dir = state.lines_dir();
    let segs = tokio::task::spawn_blocking(move || {
        let mut s = segments;
        timeline_audio::reconcile_segments_with_disk(&lines_dir, &mut s);
        timeline_audio::assign_elastic_voice_starts(&mut s);
        s
    })
    .await
    .map_err(|e| e.to_string())?;

    let proj_dir = state.project_dir();
    save_session_segments(&proj_dir, &segs).await;
    let master_path = state.master_dub_wav();
    tokio::task::spawn_blocking(move || {
        timeline_audio::assemble_timeline_wav(&segs, &master_path)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn release_vram(app: AppHandle, state: State<'_, AppState>) -> Result<String, String> {
    let _gpu_guard = state.gpu_mutex.lock().await;
    {
        let mut omni = state.omnivoice.lock().await;
        omni.unload_and_stop().await.map_err(|e| e.to_string())?;
    }
    *state.active_vram_owner.lock().await = "Idle".to_string();
    let msg = "Đã dọn sạch OmniVoice khỏi VRAM RTX 2050.".to_string();
    let _ = app.emit("dub://log", msg.clone());
    Ok(msg)
}

#[tauri::command]
async fn separate_video_vocals(
    app: AppHandle,
    state: State<'_, AppState>,
    media_path: String,
    mode: Option<String>,
) -> Result<SeparateVocalsResponse, String> {
    let _gpu_guard = state.gpu_mutex.lock().await;
    // Unload OmniVoice before vocal separation touches CUDA so 4GB VRAM never overflows.
    {
        let mut omni = state.omnivoice.lock().await;
        let _ = omni.unload_and_stop().await;
    }
    *state.active_vram_owner.lock().await = "Vocal AI (CUDA)".to_string();

    let proj_dir = state.project_dir();
    let app_prog = app.clone();
    let app_log = app.clone();
    let res = vocal_separator::separate_vocals_with_mode(
        Path::new(&media_path),
        &proj_dir,
        mode.as_deref(),
        move |evt| {
            let _ = app_prog.emit("dub://progress", evt);
        },
        move |msg| {
            let _ = app_log.emit("dub://log", msg);
        },
    )
    .await;

    *state.active_vram_owner.lock().await = "Idle".to_string();
    let ok_res = res.map_err(|e| e.to_string())?;
    let mut meta = read_meta_sync(&proj_dir, &state.active_id());
    meta.no_vocals_path = ok_res.no_vocals_path.clone();
    meta.isolated_vocals_path = ok_res.vocals_path.clone();
    meta.updated_at_ms = now_ms();
    write_meta_sync(&proj_dir, &meta);
    Ok(ok_res)
}

#[tauri::command]
async fn export_video(
    app: AppHandle,
    state: State<'_, AppState>,
    config: VideoExportConfig,
) -> Result<String, String> {
    let proj_dir = state.project_dir();
    let app_prog = app.clone();
    ffmpeg_editor::export_final_video(&config, &proj_dir, move |evt| {
        let _ = app_prog.emit("dub://progress", evt);
    })
    .await
    .map_err(|e| e.to_string())
}

// ---------- Persistent Global Voice Profile Helpers & Commands ----------

pub(crate) fn load_voice_profile_inner(state: &AppState) -> VoiceProfileConfig {
    let voice_dir = state.global_voice_dir();
    let prof_path = voice_dir.join("voice_profile.json");
    let mut prof = if let Ok(raw) = std::fs::read_to_string(&prof_path) {
        serde_json::from_str::<VoiceProfileConfig>(&raw).unwrap_or_default()
    } else {
        VoiceProfileConfig::default()
    };

    if !prof.ref_clean_path.trim().is_empty() && !Path::new(&prof.ref_clean_path).is_file() {
        let fallback_clean = voice_dir.join("ref_clean.wav");
        if fallback_clean.is_file() {
            prof.ref_clean_path = fallback_clean.to_string_lossy().to_string();
        } else {
            prof.ref_clean_path.clear();
        }
    } else if prof.ref_clean_path.trim().is_empty() {
        let fallback_clean = voice_dir.join("ref_clean.wav");
        if fallback_clean.is_file() {
            prof.ref_clean_path = fallback_clean.to_string_lossy().to_string();
            if prof.ref_audio_path.trim().is_empty() {
                prof.ref_audio_path = prof.ref_clean_path.clone();
            }
        }
    }
    prof
}

pub(crate) fn save_voice_profile_inner(state: &AppState, profile: &VoiceProfileConfig) {
    let voice_dir = state.global_voice_dir();
    let _ = std::fs::create_dir_all(&voice_dir);
    let prof_path = voice_dir.join("voice_profile.json");
    if let Ok(json) = serde_json::to_string_pretty(profile) {
        let _ = std::fs::write(prof_path, json.as_bytes());
    }
}

#[tauri::command]
async fn load_voice_profile(state: State<'_, AppState>) -> Result<VoiceProfileConfig, String> {
    Ok(load_voice_profile_inner(&state))
}

#[tauri::command]
async fn save_voice_profile(
    state: State<'_, AppState>,
    profile: VoiceProfileConfig,
) -> Result<(), String> {
    save_voice_profile_inner(&state, &profile);
    Ok(())
}

// ---------- Multi-Project Workspace Helpers & Commands ----------

async fn create_project_inner(
    state: &AppState,
    name: Option<String>,
    video_path: Option<String>,
) -> Result<ProjectStateResponse, String> {
    let id = format!("proj_{}", now_ms());
    let proj_dir = state.projects_root().join(&id);
    tokio::fs::create_dir_all(&proj_dir)
        .await
        .map_err(|e| e.to_string())?;

    let vp = video_path.unwrap_or_default().trim().to_string();
    let probe = if !vp.is_empty() {
        ffmpeg_editor::probe_media(Path::new(&vp)).await.ok()
    } else {
        None
    };

    let derived_name = name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if !vp.is_empty() {
                Path::new(&vp)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(|s| s.chars().take(48).collect())
                    .filter(|s: &String| !s.is_empty())
                    .unwrap_or_else(|| "Dự án mới".to_string())
            } else {
                format!("Dự án {}", list_projects_sync(&state.projects_root()).len() + 1)
            }
        });

    let init_clips = match (&vp, &probe) {
        (v, Some(p)) if !v.is_empty() && p.duration_sec > 0.05 => vec![VideoClipSegment {
            id: format!("clip_{}", now_ms()),
            source_path: v.clone(),
            source_duration: p.duration_sec,
            trim_start: 0.0,
            trim_end: p.duration_sec,
            width: p.width,
            height: p.height,
            has_audio: p.has_audio,
        }],
        _ => Vec::new(),
    };

    let meta = ProjectMeta {
        id: id.clone(),
        name: derived_name,
        video_path: vp,
        probe,
        no_vocals_path: String::new(),
        isolated_vocals_path: String::new(),
        extra_audios: Vec::new(),
        video_clips: init_clips,
        blur_shapes: Vec::new(),
        segment_count: 0,
        updated_at_ms: now_ms(),
    };
    write_meta_sync(&proj_dir, &meta);
    let _ = tokio::fs::write(proj_dir.join("autosave_segments.json"), b"[]").await;
    state.set_active_id(&id);

    Ok(ProjectStateResponse {
        meta,
        segments: Vec::new(),
        timeline: None,
    })
}

async fn open_project_inner(
    state: &AppState,
    project_id: &str,
) -> Result<ProjectStateResponse, String> {
    let trimmed = project_id.trim();
    if trimmed.is_empty() || trimmed.contains(['/', '\\', '.']) {
        return Err("ID dự án không hợp lệ.".to_string());
    }
    let proj_dir = state.projects_root().join(trimmed);
    if !proj_dir.is_dir() {
        return Err(format!("Không tìm thấy dự án '{trimmed}'."));
    }
    state.set_active_id(trimmed);
    load_project_state_inner(&proj_dir, trimmed).await
}

async fn update_project_segments_inner(
    state: &AppState,
    segments: Vec<SrtSegment>,
) -> Result<Option<TimelineSummary>, String> {
    let proj_dir = state.project_dir();
    let lines_dir = state.lines_dir();
    let master_path = state.master_dub_wav();

    let ldir_cleanup = lines_dir.clone();
    let timeline = tokio::task::spawn_blocking(move || -> Result<(Vec<SrtSegment>, Option<TimelineSummary>), String> {
        let mut s = segments;
        timeline_audio::ensure_unique_segment_ids(&mut s);
        cleanup_orphan_wavs(&ldir_cleanup, &s);
        let count = timeline_audio::reconcile_segments_with_disk(&ldir_cleanup, &mut s);
        if count > 0 {
            timeline_audio::assign_elastic_voice_starts(&mut s);
            let tl = timeline_audio::assemble_timeline_wav(&s, &master_path)
                .map_err(|e| e.to_string())?;
            Ok((s, Some(tl)))
        } else {
            if master_path.is_file() {
                let _ = std::fs::remove_file(&master_path);
            }
            Ok((s, None))
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    let segs = timeline.0;
    save_session_segments(&proj_dir, &segs).await;
    Ok(timeline.1)
}

#[tauri::command]
async fn list_projects(state: State<'_, AppState>) -> Result<Vec<ProjectMeta>, String> {
    Ok(list_projects_sync(&state.projects_root()))
}

#[tauri::command]
async fn get_current_project(state: State<'_, AppState>) -> Result<ProjectStateResponse, String> {
    load_project_state_inner(&state.project_dir(), &state.active_id()).await
}

#[tauri::command]
async fn create_project(
    state: State<'_, AppState>,
    name: Option<String>,
    video_path: Option<String>,
) -> Result<ProjectStateResponse, String> {
    create_project_inner(&state, name, video_path).await
}

#[tauri::command]
async fn open_project(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<ProjectStateResponse, String> {
    open_project_inner(&state, &project_id).await
}

#[tauri::command]
async fn save_project_meta(
    state: State<'_, AppState>,
    name: String,
    video_path: String,
    no_vocals_path: String,
    isolated_vocals_path: String,
    extra_audios: Vec<ExtraAudioTrack>,
    video_clips: Option<Vec<VideoClipSegment>>,
    blur_shapes: Option<Vec<models::BlurShapeConfig>>,
) -> Result<ProjectMeta, String> {
    let proj_dir = state.project_dir();
    let id = state.active_id();
    let mut meta = read_meta_sync(&proj_dir, &id);

    let trimmed_name = name.trim();
    if !trimmed_name.is_empty() {
        meta.name = trimmed_name.to_string();
    }
    let clean_vp = video_path.trim().to_string();
    if clean_vp != meta.video_path {
        meta.probe = if !clean_vp.is_empty() {
            ffmpeg_editor::probe_media(Path::new(&clean_vp)).await.ok()
        } else {
            None
        };
        meta.video_path = clean_vp;
    } else if !clean_vp.is_empty() && meta.probe.is_none() {
        meta.probe = ffmpeg_editor::probe_media(Path::new(&clean_vp)).await.ok();
    }
    meta.no_vocals_path = no_vocals_path;
    meta.isolated_vocals_path = isolated_vocals_path;
    meta.extra_audios = extra_audios;
    if let Some(clips) = video_clips {
        meta.video_clips = clips;
    }
    if let Some(shapes) = blur_shapes {
        meta.blur_shapes = shapes;
    }
    meta.updated_at_ms = now_ms();
    write_meta_sync(&proj_dir, &meta);
    Ok(meta)
}

#[tauri::command]
async fn render_edited_video(
    app: AppHandle,
    state: State<'_, AppState>,
    clips: Vec<VideoClipSegment>,
    segments: Vec<SrtSegment>,
    use_nvenc: bool,
) -> Result<ProjectStateResponse, String> {
    let proj_dir = state.project_dir();
    let id = state.active_id();
    let app_prog = app.clone();

    let (new_path, new_probe) =
        ffmpeg_editor::render_edited_video_clips(&clips, &proj_dir, use_nvenc, move |evt| {
            let _ = app_prog.emit("dub://progress", evt);
        })
        .await
        .map_err(|e| e.to_string())?;

    let mut meta = read_meta_sync(&proj_dir, &id);
    meta.video_path = new_path.clone();
    meta.probe = Some(new_probe.clone());
    meta.no_vocals_path.clear();
    meta.isolated_vocals_path.clear();
    meta.video_clips = vec![VideoClipSegment {
        id: format!("clip_{}", now_ms()),
        source_path: new_path,
        source_duration: new_probe.duration_sec,
        trim_start: 0.0,
        trim_end: new_probe.duration_sec,
        width: new_probe.width,
        height: new_probe.height,
        has_audio: new_probe.has_audio,
    }];
    meta.updated_at_ms = now_ms();
    write_meta_sync(&proj_dir, &meta);

    let _ = update_project_segments_inner(&state, segments).await?;
    load_project_state_inner(&proj_dir, &id).await
}

#[tauri::command]
async fn delete_project(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<ProjectStateResponse, String> {
    let trimmed = project_id.trim();
    if trimmed.is_empty() || trimmed.contains(['/', '\\', '.']) {
        return Err("ID dự án không hợp lệ.".to_string());
    }
    let target = state.projects_root().join(trimmed);
    if target.is_dir() {
        let _ = tokio::fs::remove_dir_all(&target).await;
    }

    if state.active_id() == trimmed {
        let remaining = list_projects_sync(&state.projects_root());
        if let Some(first) = remaining.first() {
            return open_project_inner(&state, &first.id).await;
        }
        return create_project_inner(&state, Some("Dự án 1".to_string()), None).await;
    }

    load_project_state_inner(&state.project_dir(), &state.active_id()).await
}

#[tauri::command]
async fn update_project_segments(
    state: State<'_, AppState>,
    segments: Vec<SrtSegment>,
) -> Result<Option<TimelineSummary>, String> {
    update_project_segments_inner(&state, segments).await
}

fn read_atomic_text(dir: &Path, filename: &str) -> Result<Option<String>, String> {
    let path = dir.join(filename);
    if !path.is_file() {
        return Ok(None);
    }
    std::fs::read_to_string(&path).map(Some).map_err(|e| format!("Không đọc được {filename}: {e}"))
}

fn write_atomic_text(dir: &Path, filename: &str, content: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("Không tạo được thư mục lưu trữ: {e}"))?;
    let path = dir.join(filename);
    let tmp = dir.join(format!("{filename}.tmp"));
    std::fs::write(&tmp, content.as_bytes())
        .map_err(|e| format!("Lỗi ghi {filename}.tmp: {e}"))?;
    std::fs::rename(&tmp, &path)
        .map_err(|e| format!("Lỗi cập nhật {filename}: {e}"))?;
    Ok(())
}

fn load_workspace_config_inner(root_dir: &Path) -> Result<Option<String>, String> {
    read_atomic_text(root_dir, "workspace_layout.json")
}

fn save_workspace_config_inner(root_dir: &Path, json: &str) -> Result<(), String> {
    write_atomic_text(root_dir, "workspace_layout.json", json)
}

fn load_layered_project_inner(proj_dir: &Path) -> Result<Option<String>, String> {
    read_atomic_text(proj_dir, "project_v2.json")
}

fn save_layered_project_inner(proj_dir: &Path, json: &str) -> Result<(), String> {
    write_atomic_text(proj_dir, "project_v2.json", json)
}

#[tauri::command]
async fn load_workspace_config(state: State<'_, AppState>) -> Result<Option<String>, String> {
    load_workspace_config_inner(&state.root_dir)
}

#[tauri::command]
async fn save_workspace_config(state: State<'_, AppState>, json: String) -> Result<(), String> {
    save_workspace_config_inner(&state.root_dir, &json)
}

#[tauri::command]
async fn load_layered_project(state: State<'_, AppState>) -> Result<Option<String>, String> {
    load_layered_project_inner(&state.project_dir())
}

#[tauri::command]
async fn save_layered_project(state: State<'_, AppState>, json: String) -> Result<(), String> {
    save_layered_project_inner(&state.project_dir(), &json)
}

#[tauri::command]
async fn get_video_filmstrip(
    state: State<'_, AppState>,
    video_path: String,
    count: Option<u32>,
) -> Result<Vec<String>, String> {
    let trimmed = video_path.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    ffmpeg_editor::extract_video_filmstrip(
        Path::new(trimmed),
        &state.root_dir.join("cache"),
        count.unwrap_or(16),
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn begin_native_export_file(
    state: State<'_, AppState>,
    ext: Option<String>,
) -> Result<String, String> {
    let cache_dir = state.root_dir.join("cache");
    tokio::fs::create_dir_all(&cache_dir)
        .await
        .map_err(|e| e.to_string())?;
    let clean_ext = ext
        .unwrap_or_else(|| "mp4".to_string())
        .trim()
        .trim_start_matches('.')
        .to_lowercase();
    let suffix = if clean_ext == "webm" { "webm" } else { "mp4" };
    let path = cache_dir.join(format!("opencut_raw_{}.{suffix}", now_ms()));
    tokio::fs::write(&path, &[])
        .await
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
async fn append_native_export_chunk(
    temp_path: String,
    chunk_b64: String,
) -> Result<u64, String> {
    let bytes = ffmpeg_editor::decode_base64_chunk(&chunk_b64).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || -> Result<u64, String> {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&temp_path)
            .map_err(|e| e.to_string())?;
        f.write_all(&bytes).map_err(|e| e.to_string())?;
        f.flush().map_err(|e| e.to_string())?;
        Ok(bytes.len() as u64)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn finalize_native_export_video(
    temp_path: String,
    output_path: String,
    format: String,
) -> Result<String, String> {
    let src = PathBuf::from(&temp_path);
    let dst = PathBuf::from(&output_path);
    if !src.is_file() {
        return Err("Không tìm thấy file video tạm để xuất.".to_string());
    }

    let result = if format.trim().eq_ignore_ascii_case("webm") {
        if let Some(parent) = dst.parent() {
            if !parent.as_os_str().is_empty() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        if tokio::fs::rename(&src, &dst).await.is_err() {
            tokio::fs::copy(&src, &dst)
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(output_path)
    } else {
        ffmpeg_editor::normalize_mp4_for_windows(&src, &dst)
            .await
            .map(|_| output_path)
            .map_err(|e| e.to_string())
    };

    let _ = tokio::fs::remove_file(&src).await;
    result
}

#[tauri::command]
async fn export_to_capcut_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    mut request: capcut_exporter::CapCutExportRequest,
) -> Result<capcut_exporter::CapCutExportResponse, String> {
    let lines_dir = state.lines_dir();
    let mut segs = request.segments.clone();
    segs = tokio::task::spawn_blocking(move || {
        timeline_audio::reconcile_segments_with_disk(&lines_dir, &mut segs);
        timeline_audio::assign_elastic_voice_starts(&mut segs);
        segs
    })
    .await
    .map_err(|e| e.to_string())?;
    request.segments = segs;
    if request.master_wav_path.is_none() {
        let master = state.master_dub_wav();
        if master.is_file() {
            request.master_wav_path = Some(master.to_string_lossy().to_string());
        }
    }

    let resp = capcut_exporter::export_to_capcut(request)
        .await
        .map_err(|e| e.to_string())?;

    let msg = format!(
        "Đã đẩy sang CapCut: \"{}\" ({} câu voice, {} phụ đề) -> {}",
        resp.draft_name, resp.voice_clips, resp.subtitle_cues, resp.draft_dir
    );
    let _ = app.emit("dub://log", msg.clone());
    let _ = app.emit(
        "dub://progress",
        ProgressEvent {
            stage: "capcut".to_string(),
            done: 100,
            total: 100,
            message: format!("Đã đẩy dự án \"{}\" sang CapCut!", resp.draft_name),
        },
    );
    Ok(resp)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct OnlineVideoFormat {
    label: String,
    height: u32,
    tier: u32,
    fps_list: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct OnlineVideoInfo {
    title: String,
    uploader: String,
    duration_sec: f64,
    platform: String,
    thumbnail: String,
    formats: Vec<OnlineVideoFormat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct OnlineDownloadResult {
    filepath: String,
    title: String,
}

fn resolve_yt_downloader_script(app: &AppHandle) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("sidecar").join("yt_downloader.py"));
        candidates.push(res_dir.join("_up_").join("sidecar").join("yt_downloader.py"));
        candidates.push(res_dir.join("yt_downloader.py"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("sidecar").join("yt_downloader.py"));
            candidates.push(dir.join("_up_").join("sidecar").join("yt_downloader.py"));
            candidates.push(dir.join("resources").join("sidecar").join("yt_downloader.py"));
            candidates.push(dir.join("yt_downloader.py"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("sidecar").join("yt_downloader.py"));
        candidates.push(cwd.join("..").join("sidecar").join("yt_downloader.py"));
    }
    candidates.push(PathBuf::from(r"d:\ai-dubbing-studio\sidecar\yt_downloader.py"));

    for p in candidates {
        if p.is_file() {
            return Ok(p);
        }
    }
    Err("Không tìm thấy script sidecar/yt_downloader.py.".to_string())
}

async fn run_yt_downloader_cmd(
    app: &AppHandle,
    args: Vec<String>,
) -> Result<serde_json::Value, String> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let script = resolve_yt_downloader_script(app)?;
    let python_bin = models::resolve_python_bin();
    let ffmpeg_bin = models::resolve_tool_bin("ffmpeg");
    let ffmpeg_dir = Path::new(&ffmpeg_bin)
        .parent()
        .filter(|_p| Path::new(&ffmpeg_bin).is_file())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    let mut cmd = Command::new(&python_bin);
    models::configure_tokio_cmd_no_window(&mut cmd);
    models::apply_runtime_env_to_cmd(&mut cmd);
    cmd.env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .arg("-u")
        .arg(&script)
        .args(&args);
    if !ffmpeg_dir.is_empty() {
        cmd.arg("--ffmpeg-dir").arg(&ffmpeg_dir);
    }
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Không khởi chạy được yt_downloader.py: {e}"))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let err_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(err) = stderr {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !buf.is_empty() {
                    buf.push('\n');
                }
                buf.push_str(&line);
            }
        }
        buf
    });

    let mut result_val: Option<serde_json::Value> = None;
    if let Some(out) = stdout {
        let mut lines = BufReader::new(out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(json_str) = line.strip_prefix("[PROGRESS] ") {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(json_str) {
                    let evt = ProgressEvent {
                        stage: "ytdl".to_string(),
                        done: v.get("done").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
                        total: v.get("total").and_then(|x| x.as_u64()).unwrap_or(100) as usize,
                        message: v
                            .get("message")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string(),
                    };
                    let _ = app.emit("dub://progress", evt);
                }
            } else if let Some(log_msg) = line.strip_prefix("[LOG] ") {
                let _ = app.emit("dub://log", log_msg.to_string());
            } else if let Some(res_str) = line.strip_prefix("RESULT_JSON:") {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(res_str) {
                    result_val = Some(v);
                }
            }
        }
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    let err_text = err_task.await.unwrap_or_default();
    if !status.success() {
        let msg = err_text
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("Lỗi yt-dlp không xác định")
            .trim_start_matches("ERROR:")
            .trim()
            .to_string();
        return Err(msg);
    }

    result_val.ok_or_else(|| "yt_downloader.py không trả về kết quả JSON.".to_string())
}

#[tauri::command]
fn get_default_ytdl_dir() -> String {
    let base = std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("C:\\Users\\Public"));
    base.join("Downloads")
        .join("MediaStudio")
        .to_string_lossy()
        .to_string()
}

#[tauri::command]
async fn probe_online_video(
    app: AppHandle,
    url: String,
    cookie_mode: Option<String>,
) -> Result<OnlineVideoInfo, String> {
    let clean_url = url.trim().to_string();
    if clean_url.is_empty() {
        return Err("Vui lòng nhập link video YouTube / Bilibili!".to_string());
    }
    let val = run_yt_downloader_cmd(
        &app,
        vec![
            "probe".to_string(),
            "--url".to_string(),
            clean_url,
            "--cookie-mode".to_string(),
            cookie_mode.unwrap_or_else(|| "auto".to_string()),
        ],
    )
    .await?;
    serde_json::from_value::<OnlineVideoInfo>(val).map_err(|e| e.to_string())
}

#[tauri::command]
async fn download_online_video(
    app: AppHandle,
    url: String,
    out_dir: Option<String>,
    height: Option<u32>,
    fps: Option<u32>,
    output_mode: Option<String>,
    cookie_mode: Option<String>,
) -> Result<OnlineDownloadResult, String> {
    let clean_url = url.trim().to_string();
    if clean_url.is_empty() {
        return Err("Vui lòng nhập link video!".to_string());
    }
    let dir = out_dir
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(get_default_ytdl_dir);
    let val = run_yt_downloader_cmd(
        &app,
        vec![
            "download".to_string(),
            "--url".to_string(),
            clean_url,
            "--out-dir".to_string(),
            dir,
            "--height".to_string(),
            height.unwrap_or(1080).to_string(),
            "--fps".to_string(),
            fps.unwrap_or(60).to_string(),
            "--output-mode".to_string(),
            output_mode.unwrap_or_else(|| "mp4_aac".to_string()),
            "--cookie-mode".to_string(),
            cookie_mode.unwrap_or_else(|| "auto".to_string()),
        ],
    )
    .await?;
    serde_json::from_value::<OnlineDownloadResult>(val).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            get_system_status,
            probe_video_info,
            extract_subtitles,
            import_srt_file,
            load_last_session,
            export_srt_file,
            get_preset_glossary,
            get_default_translation_prompt,
            split_long_subtitles,
            translate_srt_batch,
            trim_reference_voice,
            render_all_omnivoice,
            render_single_line,
            render_custom_paragraph_tts,
            export_audio_file,
            restitch_timeline_only,
            release_vram,
            separate_video_vocals,
            export_video,
            load_voice_profile,
            save_voice_profile,
            list_projects,
            get_current_project,
            create_project,
            open_project,
            save_project_meta,
            delete_project,
            update_project_segments,
            render_edited_video,
            load_workspace_config,
            save_workspace_config,
            load_layered_project,
            save_layered_project,
            get_video_filmstrip,
            begin_native_export_file,
            append_native_export_chunk,
            finalize_native_export_video,
            export_to_capcut_draft,
            get_default_ytdl_dir,
            probe_online_video,
            download_online_video,
            workspace_optimizer::analyze_wav_peaks,
            workspace_optimizer::clean_workspace_junk,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            tauri::async_runtime::block_on(async {
                let mut omni = state.omnivoice.lock().await;
                let _ = omni.unload_and_stop().await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_root(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("dubstudio_test_{name}_{}", now_ms()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[tokio::test]
    async fn test_project_isolation_and_switching() {
        let root = temp_test_root("proj_iso");
        let state = AppState::from_root_dir(root.clone());

        let proj_a = state.active_id();
        let segs_a = vec![SrtSegment {
            id: 1,
            start_sec: 0.0,
            end_sec: 2.0,
            original_text: "A".into(),
            translated_text: "Câu A".into(),
            ..Default::default()
        }];
        save_session_segments(&state.project_dir(), &segs_a).await;

        let created_b = create_project_inner(&state, Some("Dự án B".into()), None)
            .await
            .unwrap();
        assert!(created_b.segments.is_empty());
        assert_ne!(created_b.meta.id, proj_a);

        let reopened_a = open_project_inner(&state, &proj_a).await.unwrap();
        assert_eq!(reopened_a.segments.len(), 1);
        assert_eq!(reopened_a.segments[0].translated_text, "Câu A");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_delete_segments_cleans_orphan_wavs_and_timeline() {
        let root = temp_test_root("orphan_wavs");
        let state = AppState::from_root_dir(root.clone());

        let lines_dir = state.lines_dir();
        std::fs::create_dir_all(&lines_dir).unwrap();
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 24000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        for id in [1usize, 2usize] {
            let p = lines_dir.join(format!("line_{id:04}.wav"));
            let mut w = hound::WavWriter::create(&p, spec).unwrap();
            for _ in 0..2400 {
                w.write_sample(0i16).unwrap();
            }
            w.finalize().unwrap();
        }
        let dummy_master = state.master_dub_wav();
        std::fs::write(&dummy_master, b"dummy").unwrap();

        let keep_1 = vec![SrtSegment {
            id: 1,
            start_sec: 0.0,
            end_sec: 1.0,
            original_text: "One".into(),
            translated_text: "Một".into(),
            wav_path: Some(lines_dir.join("line_0001.wav").to_string_lossy().to_string()),
            raw_dur: Some(0.1),
            final_dur: Some(0.1),
            applied_speedup: Some(1.0),
            ..Default::default()
        }];
        let tl1 = update_project_segments_inner(&state, keep_1).await.unwrap();
        assert!(tl1.is_some());
        assert!(lines_dir.join("line_0001.wav").is_file());
        assert!(!lines_dir.join("line_0002.wav").is_file());

        let tl0 = update_project_segments_inner(&state, Vec::new())
            .await
            .unwrap();
        assert!(tl0.is_none());
        assert!(!lines_dir.join("line_0001.wav").is_file());
        assert!(!dummy_master.is_file());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_global_voice_profile_persists_across_projects() {
        let root = temp_test_root("global_voice");
        let state = AppState::from_root_dir(root.clone());

        let clean_wav = state.global_voice_dir().join("ref_clean.wav");
        std::fs::write(&clean_wav, b"RIFF").unwrap();

        let prof = VoiceProfileConfig {
            ref_audio_path: "D:/voice/sample.mp3".into(),
            ref_clean_path: clean_wav.to_string_lossy().to_string(),
            ref_text: "Xin chào anh em".into(),
            max_speedup: 1.4,
            ..Default::default()
        };
        save_voice_profile_inner(&state, &prof);

        let loaded = load_voice_profile_inner(&state);
        assert_eq!(loaded.ref_audio_path, "D:/voice/sample.mp3");
        assert_eq!(loaded.ref_text, "Xin chào anh em");
        assert!((loaded.max_speedup - 1.4).abs() < 0.001);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_unlinked_hide_voice_deletes_wav_while_keeping_subtitle() {
        let root = temp_test_root("unlink_voice");
        let state = AppState::from_root_dir(root.clone());

        let lines_dir = state.lines_dir();
        std::fs::create_dir_all(&lines_dir).unwrap();
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 24000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let wav1 = lines_dir.join("line_0001.wav");
        let mut w = hound::WavWriter::create(&wav1, spec).unwrap();
        for _ in 0..2400 {
            w.write_sample(100i16).unwrap();
        }
        w.finalize().unwrap();
        std::fs::write(state.master_dub_wav(), b"dummy").unwrap();

        let segs = vec![SrtSegment {
            id: 1,
            start_sec: 0.0,
            end_sec: 1.5,
            original_text: "Orig".into(),
            translated_text: "Giữ phụ đề khi xóa giọng".into(),
            wav_path: Some(wav1.to_string_lossy().to_string()),
            raw_dur: Some(0.1),
            final_dur: Some(0.1),
            applied_speedup: Some(1.0),
            hide_sub: false,
            hide_voice: true,
            ..Default::default()
        }];
        let tl = update_project_segments_inner(&state, segs).await.unwrap();
        assert!(tl.is_none());
        assert!(!wav1.is_file());
        assert!(!state.master_dub_wav().is_file());

        let reopened = open_project_inner(&state, &state.active_id()).await.unwrap();
        assert_eq!(reopened.segments.len(), 1);
        assert_eq!(reopened.segments[0].translated_text, "Giữ phụ đề khi xóa giọng");
        assert!(reopened.segments[0].hide_voice);
        assert!(reopened.segments[0].wav_path.is_none());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_workspace_config_persistence_roundtrip() {
        let root = temp_test_root("workspace_cfg");
        let state = AppState::from_root_dir(root.clone());

        assert_eq!(load_workspace_config_inner(&state.root_dir).unwrap(), None);

        let sample = r#"{"version":1,"activePresetId":"default","locked":false}"#;
        save_workspace_config_inner(&state.root_dir, sample).unwrap();

        let loaded = load_workspace_config_inner(&state.root_dir).unwrap();
        assert_eq!(loaded.as_deref(), Some(sample));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_layered_project_v2_persistence_per_project() {
        let root = temp_test_root("layered_v2");
        let state = AppState::from_root_dir(root.clone());

        let dir_a = state.project_dir();
        let id_a = state.active_id();
        assert_eq!(load_layered_project_inner(&dir_a).unwrap(), None);

        let v2_a = r#"{"version":2,"id":"a","timeline":{"fps":30,"tracks":[]}}"#;
        save_layered_project_inner(&dir_a, v2_a).unwrap();
        assert_eq!(load_layered_project_inner(&dir_a).unwrap().as_deref(), Some(v2_a));

        let created_b = create_project_inner(&state, Some("Proj B".into()), None)
            .await
            .unwrap();
        assert_eq!(load_layered_project_inner(&state.project_dir()).unwrap(), None);

        let v2_b = r#"{"version":2,"id":"b","timeline":{"fps":60,"tracks":[]}}"#;
        save_layered_project_inner(&state.project_dir(), v2_b).unwrap();
        assert_eq!(load_layered_project_inner(&state.project_dir()).unwrap().as_deref(), Some(v2_b));

        // Switch back to A -> A stays isolated
        let _ = open_project_inner(&state, &id_a).await;
        assert_ne!(created_b.meta.id, id_a);
        assert_eq!(load_layered_project_inner(&dir_a).unwrap().as_deref(), Some(v2_a));

        let _ = std::fs::remove_dir_all(&root);
    }
}
