use serde::{Deserialize, Serialize};

pub const CREATE_NO_WINDOW_FLAG: u32 = 0x0800_0000;

#[inline]
pub fn configure_std_cmd_no_window(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW_FLAG);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

#[inline]
pub fn configure_tokio_cmd_no_window(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW_FLAG);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SrtSegment {
    pub id: usize,
    pub start_sec: f64,
    pub end_sec: f64,
    pub original_text: String,
    pub translated_text: String,
    pub wav_path: Option<String>,
    pub raw_dur: Option<f64>,
    pub final_dur: Option<f64>,
    pub applied_speedup: Option<f64>,
    #[serde(default)]
    pub voice_start_sec: Option<f64>,
    #[serde(default)]
    pub merged_into_id: Option<usize>,
    #[serde(default)]
    pub hide_sub: bool,
    #[serde(default)]
    pub hide_voice: bool,
    #[serde(default)]
    pub speaker: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GlossaryEntry {
    pub source: String,
    pub target: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslateConfig {
    pub provider: String, // "gemini" | "openai" | "ollama" | "google_free"
    pub api_key: String,
    pub base_url: String,
    pub model: String,
    pub source_lang: String,
    pub target_lang: String,
    pub batch_size: usize,
    pub glossary: Vec<GlossaryEntry>,
    #[serde(default)]
    pub custom_prompt: String,
    #[serde(default)]
    pub only_untranslated: bool,
}

fn default_sync_mode() -> String {
    "voice_speedup".to_string()
}

fn default_tts_engine() -> String {
    "omnivoice".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VoicePreset {
    pub name: String,
    #[serde(default)]
    pub ref_audio_path: String,
    #[serde(default)]
    pub ref_text: String,
    #[serde(default = "default_base_speed")]
    pub base_speed: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OmniRenderConfig {
    pub ref_audio_path: String,
    pub ref_text: String,
    pub language: String,
    pub base_speed: f32,
    pub max_speedup: f32,
    pub num_step: u32,
    pub batch_size: usize,
    #[serde(default = "default_sync_mode")]
    pub sync_mode: String,
    #[serde(default = "default_tts_engine")]
    pub tts_engine: String,
    #[serde(default)]
    pub voice_presets: Vec<VoicePreset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogoOverlayConfig {
    pub enabled: bool,
    pub image_path: String,
    pub position: String, // "top-left" | "top-right" | "bottom-left" | "bottom-right" | "center"
    pub scale_pct: f32,
    pub opacity: f32,
    pub start_sec: f64,
    pub end_sec: f64,
    #[serde(default)]
    pub x_pct: Option<f32>,
    #[serde(default)]
    pub y_pct: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtraAudioTrack {
    pub id: String,
    pub path: String,
    pub volume: f32,
    pub start_sec: f64,
    pub loop_track: bool,
}

fn default_hardsub_font() -> String {
    "Segoe UI".to_string()
}
fn default_hardsub_size() -> u32 {
    44
}
fn default_true() -> bool {
    true
}
fn default_pos_x() -> f32 {
    50.0
}
fn default_pos_y() -> f32 {
    88.0
}
fn default_bg_mode() -> String {
    "band".to_string()
}
fn default_bg_opacity() -> f32 {
    0.92
}
fn default_mask_w() -> f32 {
    68.0
}
fn default_mask_h() -> f32 {
    7.8
}
fn default_banner_scale() -> f32 {
    76.0
}
fn default_text_color() -> String {
    "#FFFFFF".to_string()
}
fn default_outline_color() -> String {
    "#000000".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardsubStyle {
    pub enabled: bool,
    #[serde(default = "default_hardsub_font")]
    pub font_name: String,
    #[serde(default = "default_hardsub_size")]
    pub font_size: u32,
    #[serde(default = "default_true")]
    pub bold: bool,
    #[serde(default = "default_pos_x")]
    pub pos_x_pct: f32,
    #[serde(default = "default_pos_y")]
    pub pos_y_pct: f32,
    #[serde(default = "default_bg_mode")]
    pub bg_mode: String, // "band" | "box" | "blur" | "image" | "none"
    #[serde(default = "default_bg_opacity")]
    pub bg_opacity: f32,
    #[serde(default = "default_mask_w")]
    pub mask_w_pct: f32,
    #[serde(default = "default_mask_h")]
    pub mask_h_pct: f32,
    #[serde(default)]
    pub mask_always: bool,
    #[serde(default)]
    pub margin_v: u32,
    #[serde(default)]
    pub bg_image_path: String,
    #[serde(default = "default_pos_x")]
    pub banner_x_pct: f32,
    #[serde(default = "default_pos_y")]
    pub banner_y_pct: f32,
    #[serde(default = "default_banner_scale")]
    pub banner_scale_pct: f32,
    #[serde(default)]
    pub blur_under: bool,
    #[serde(default = "default_text_color")]
    pub text_color: String,
    #[serde(default = "default_outline_color")]
    pub outline_color: String,
    #[serde(default)]
    pub words_per_line: u32,
    #[serde(default)]
    pub animation: String, // "" | "none" | "popup"
}

impl Default for HardsubStyle {
    fn default() -> Self {
        Self {
            enabled: true,
            font_name: default_hardsub_font(),
            font_size: default_hardsub_size(),
            bold: true,
            pos_x_pct: default_pos_x(),
            pos_y_pct: default_pos_y(),
            bg_mode: default_bg_mode(),
            bg_opacity: default_bg_opacity(),
            mask_w_pct: default_mask_w(),
            mask_h_pct: default_mask_h(),
            mask_always: false,
            margin_v: 18,
            bg_image_path: String::new(),
            banner_x_pct: default_pos_x(),
            banner_y_pct: default_pos_y(),
            banner_scale_pct: default_banner_scale(),
            blur_under: false,
            text_color: default_text_color(),
            outline_color: default_outline_color(),
            words_per_line: 0,
            animation: String::new(),
        }
    }
}

fn default_blur_strength() -> u32 {
    18
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlurShapeConfig {
    pub id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub shape: String, // "rect" | "rounded" | "ellipse" | "feather"
    pub x_pct: f32,
    pub y_pct: f32,
    pub w_pct: f32,
    pub h_pct: f32,
    #[serde(default = "default_blur_strength")]
    pub blur_strength: u32,
    #[serde(default)]
    pub tint_opacity: f32,
    #[serde(default)]
    pub start_sec: f64,
    #[serde(default)]
    pub end_sec: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoExportConfig {
    pub input_video_path: String,
    pub output_video_path: String,
    pub dub_wav_path: Option<String>,
    #[serde(default)]
    pub bg_audio_path: Option<String>,
    pub orig_audio_volume: f32,
    pub dub_audio_volume: f32,
    pub logo: Option<LogoOverlayConfig>,
    pub extra_audios: Vec<ExtraAudioTrack>,
    pub hardsub: HardsubStyle,
    pub segments: Vec<SrtSegment>,
    pub use_nvenc: bool,
    #[serde(default)]
    pub blur_shapes: Vec<BlurShapeConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaProbeInfo {
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
    pub has_audio: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractSubtitlesResponse {
    pub detected_language: String,
    pub srt_path: String,
    pub segments: Vec<SrtSegment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrimRefResponse {
    pub ok: bool,
    pub ref_clean_path: String,
    pub duration_sec: f64,
    pub total_duration_sec: f64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenderLineResult {
    pub id: usize,
    pub wav_path: String,
    pub raw_dur: f64,
    pub final_dur: f64,
    pub target_dur: f64,
    pub applied_speedup: f64,
    #[serde(default)]
    pub voice_start: Option<f64>,
    pub log: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimelineSummary {
    pub wav_path: String,
    pub total_duration_sec: f64,
    pub rendered_lines: usize,
    pub adjusted_overlaps: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenderAllResponse {
    pub segments: Vec<SrtSegment>,
    pub timeline: TimelineSummary,
    pub elapsed_sec: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenderSingleResponse {
    pub segment: SrtSegment,
    pub timeline: TimelineSummary,
    pub elapsed_sec: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRestoreResponse {
    pub segments: Vec<SrtSegment>,
    pub timeline: Option<TimelineSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeparateVocalsResponse {
    pub no_vocals_path: String,
    pub vocals_path: String,
    pub elapsed_sec: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemStatus {
    pub ffmpeg_ok: bool,
    pub python_ok: bool,
    pub hf_home: String,
    pub active_vram_owner: String,
    pub work_dir: String,
    pub omnivoice_running: bool,
    pub omnivoice_model_loaded: bool,
    pub vram_allocated_gb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgressEvent {
    pub stage: String,
    pub done: usize,
    pub total: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoClipSegment {
    pub id: String,
    pub source_path: String,
    pub source_duration: f64,
    pub trim_start: f64,
    pub trim_end: f64,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default = "default_true")]
    pub has_audio: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectMeta {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub video_path: String,
    #[serde(default)]
    pub probe: Option<MediaProbeInfo>,
    #[serde(default)]
    pub no_vocals_path: String,
    #[serde(default)]
    pub isolated_vocals_path: String,
    #[serde(default)]
    pub extra_audios: Vec<ExtraAudioTrack>,
    #[serde(default)]
    pub video_clips: Vec<VideoClipSegment>,
    #[serde(default)]
    pub blur_shapes: Vec<BlurShapeConfig>,
    #[serde(default)]
    pub segment_count: usize,
    #[serde(default)]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectStateResponse {
    pub meta: ProjectMeta,
    pub segments: Vec<SrtSegment>,
    pub timeline: Option<TimelineSummary>,
}

fn default_trim_end() -> f64 {
    7.5
}
fn default_max_speedup() -> f32 {
    1.35
}
fn default_num_step() -> u32 {
    10
}
fn default_batch_size() -> usize {
    8
}
fn default_base_speed() -> f32 {
    1.0
}
fn default_vi_lang() -> String {
    "vi".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceProfileConfig {
    #[serde(default)]
    pub ref_audio_path: String,
    #[serde(default)]
    pub ref_clean_path: String,
    #[serde(default)]
    pub ref_text: String,
    #[serde(default = "default_true")]
    pub auto_trim: bool,
    #[serde(default)]
    pub trim_start_sec: f64,
    #[serde(default = "default_trim_end")]
    pub trim_end_sec: f64,
    #[serde(default = "default_max_speedup")]
    pub max_speedup: f32,
    #[serde(default = "default_num_step")]
    pub num_step: u32,
    #[serde(default = "default_batch_size")]
    pub batch_size: usize,
    #[serde(default = "default_base_speed")]
    pub base_speed: f32,
    #[serde(default = "default_vi_lang")]
    pub language: String,
    #[serde(default)]
    pub voice_presets: Vec<VoicePreset>,
}

impl Default for VoiceProfileConfig {
    fn default() -> Self {
        Self {
            ref_audio_path: String::new(),
            ref_clean_path: String::new(),
            ref_text: String::new(),
            auto_trim: true,
            trim_start_sec: 0.0,
            trim_end_sec: default_trim_end(),
            max_speedup: default_max_speedup(),
            num_step: default_num_step(),
            batch_size: default_batch_size(),
            base_speed: default_base_speed(),
            language: default_vi_lang(),
            voice_presets: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RuntimeEnvConfig {
    #[serde(default)]
    pub python_bin: String,
    #[serde(default)]
    pub omnivoice_repo_dir: String,
    #[serde(default)]
    pub ffmpeg_dir: String,
    #[serde(default)]
    pub hf_home: String,
}

pub fn app_local_data_dir() -> std::path::PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let trimmed = local.trim();
        if !trimmed.is_empty() {
            return std::path::PathBuf::from(trimmed).join("AIDubbingStudio");
        }
    }
    std::env::temp_dir().join("AIDubbingStudio")
}

pub fn load_runtime_env() -> RuntimeEnvConfig {
    let cfg_path = app_local_data_dir().join("runtime_env.json");
    if let Ok(raw) = std::fs::read_to_string(cfg_path) {
        if let Ok(cfg) = serde_json::from_str::<RuntimeEnvConfig>(&raw) {
            return cfg;
        }
    }
    RuntimeEnvConfig::default()
}

pub fn resolve_work_dir() -> std::path::PathBuf {
    if let Ok(env_dir) = std::env::var("DUBSTUDIO_WORKDIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            let dir = std::path::PathBuf::from(trimmed);
            let _ = std::fs::create_dir_all(&dir);
            return dir;
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        let mut roots = vec![cwd.clone()];
        if let Some(parent) = cwd.parent() {
            roots.push(parent.to_path_buf());
        }
        for root in roots {
            let ws = root.join("workspace_data");
            if ws.join("autosave_segments.json").is_file()
                || (root.join("src-tauri").join("Cargo.toml").is_file() && ws.is_dir())
            {
                return ws;
            }
        }
    }

    let fallback = app_local_data_dir().join("workspace_data");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

pub fn resolve_python_bin() -> String {
    if let Ok(env_py) = std::env::var("DUBSTUDIO_PYTHON") {
        let trimmed = env_py.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let rt = load_runtime_env();
    let cfg_py = rt.python_bin.trim();
    if !cfg_py.is_empty() && std::path::Path::new(cfg_py).is_file() {
        return cfg_py.to_string();
    }

    let venv_py = app_local_data_dir()
        .join("venv")
        .join("Scripts")
        .join("python.exe");
    if venv_py.is_file() {
        return venv_py.to_string_lossy().to_string();
    }

    "python".to_string()
}

pub fn resolve_tool_bin(tool: &str) -> String {
    let exe_name = if cfg!(windows) && !tool.ends_with(".exe") {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    };

    let rt = load_runtime_env();
    let ff_dir = rt.ffmpeg_dir.trim();
    if !ff_dir.is_empty() {
        let cand = std::path::Path::new(ff_dir).join(&exe_name);
        if cand.is_file() {
            return cand.to_string_lossy().to_string();
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for cand in [dir.join("bin").join(&exe_name), dir.join(&exe_name)] {
                if cand.is_file() {
                    return cand.to_string_lossy().to_string();
                }
            }
        }
    }

    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let trimmed = local.trim();
        if !trimmed.is_empty() {
            let winget_cand = std::path::PathBuf::from(trimmed)
                .join("Microsoft")
                .join("WinGet")
                .join("Links")
                .join(&exe_name);
            if winget_cand.is_file() {
                return winget_cand.to_string_lossy().to_string();
            }
        }
    }

    tool.to_string()
}

pub fn apply_runtime_env_to_cmd(cmd: &mut tokio::process::Command) {
    let rt = load_runtime_env();
    let repo_dir = rt.omnivoice_repo_dir.trim();
    if std::env::var_os("OMNIVOICE_REPO_DIR").is_none() && !repo_dir.is_empty() {
        cmd.env("OMNIVOICE_REPO_DIR", repo_dir);
    }

    let hf_home = rt.hf_home.trim();
    if std::env::var_os("HF_HOME").is_none() && !hf_home.is_empty() {
        cmd.env("HF_HOME", hf_home);
    }

    let mut extra_dirs = Vec::new();
    let ff_dir = rt.ffmpeg_dir.trim();
    if !ff_dir.is_empty() && std::path::Path::new(ff_dir).is_dir() {
        extra_dirs.push(std::path::PathBuf::from(ff_dir));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let trimmed = local.trim();
        if !trimmed.is_empty() {
            let links = std::path::PathBuf::from(trimmed)
                .join("Microsoft")
                .join("WinGet")
                .join("Links");
            if links.is_dir() {
                extra_dirs.push(links);
            }
        }
    }

    if !extra_dirs.is_empty() {
        let mut combined = extra_dirs;
        if let Some(existing) = std::env::var_os("PATH") {
            combined.extend(std::env::split_paths(&existing));
        }
        if let Ok(joined) = std::env::join_paths(combined) {
            cmd.env("PATH", joined);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_runtime_resolvers_fallback_cleanly() {
        let work_dir = resolve_work_dir();
        assert!(!work_dir.as_os_str().is_empty());

        let py = resolve_python_bin();
        assert!(!py.trim().is_empty());

        let ff = resolve_tool_bin("ffmpeg");
        assert!(ff.contains("ffmpeg"));
    }
}
