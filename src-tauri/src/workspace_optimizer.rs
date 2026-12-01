use crate::models::SrtSegment;
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioPeakSummary {
    pub sample_rate: u32,
    pub channels: u16,
    pub duration_sec: f64,
    pub peak: f32,
    pub rms_db: f32,
    pub bins: Vec<f32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanWorkspaceReport {
    pub files_removed: usize,
    pub bytes_freed: u64,
    pub formatted_freed: String,
    pub details: Vec<String>,
}

pub fn format_bytes_human(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.2} GB", b / GB)
    } else if b >= MB {
        format!("{:.2} MB", b / MB)
    } else if b >= KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

/// Fast native WAV peak + waveform downsampler powered by `hound`.
pub fn compute_wav_peaks(wav_path: &Path, bucket_count: usize) -> Result<AudioPeakSummary, String> {
    let reader = hound::WavReader::open(wav_path)
        .map_err(|e| format!("Không mở được WAV '{}': {e}", wav_path.display()))?;
    let spec = reader.spec();
    let channels = spec.channels.max(1);
    let sample_rate = spec.sample_rate.max(1);

    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader
            .into_samples::<f32>()
            .filter_map(Result::ok)
            .collect(),
        hound::SampleFormat::Int => {
            let max_val = ((1_i64 << spec.bits_per_sample.saturating_sub(1).clamp(1, 31)) - 1) as f32;
            reader
                .into_samples::<i32>()
                .filter_map(Result::ok)
                .map(|s| s as f32 / max_val.max(1.0))
                .collect()
        }
    };

    let frames = samples.len() / channels as usize;
    let duration_sec = frames as f64 / sample_rate as f64;
    let mut peak = 0.0_f32;
    let mut sum_sq = 0.0_f64;
    for &s in &samples {
        let a = s.abs();
        if a > peak {
            peak = a;
        }
        sum_sq += (s as f64) * (s as f64);
    }
    let rms = if samples.is_empty() {
        0.0
    } else {
        (sum_sq / samples.len() as f64).sqrt()
    };
    let rms_db = if rms > 1e-6 {
        (20.0 * rms.log10()) as f32
    } else {
        -96.0
    };

    let bin_n = bucket_count.clamp(8, 512);
    let mut bins = vec![0.0_f32; bin_n];
    if !samples.is_empty() {
        let chunk = (samples.len() / bin_n).max(1);
        for (idx, bin) in bins.iter_mut().enumerate() {
            let start = idx * chunk;
            if start >= samples.len() {
                break;
            }
            let end = ((idx + 1) * chunk).min(samples.len());
            let mut local_max = 0.0_f32;
            for &s in &samples[start..end] {
                local_max = local_max.max(s.abs());
            }
            *bin = (local_max * 1000.0).round() / 1000.0;
        }
    }

    Ok(AudioPeakSummary {
        sample_rate,
        channels,
        duration_sec: (duration_sec * 1000.0).round() / 1000.0,
        peak: (peak * 1000.0).round() / 1000.0,
        rms_db: (rms_db * 10.0).round() / 10.0,
        bins,
    })
}

fn parse_line_id(file_name: &str) -> Option<usize> {
    let stem = file_name.strip_prefix("line_")?.strip_suffix(".wav")?;
    stem.parse::<usize>().ok()
}

fn collect_keep_ids(project_dir: &Path) -> HashSet<usize> {
    let seg_file = project_dir.join("autosave_segments.json");
    if let Ok(raw) = std::fs::read_to_string(&seg_file) {
        if let Ok(segs) = serde_json::from_str::<Vec<SrtSegment>>(&raw) {
            return segs
                .into_iter()
                .filter(|s| !s.hide_voice)
                .map(|s| s.id)
                .collect();
        }
    }
    HashSet::new()
}

/// Remove cached filmstrips, temp artifacts, zero-byte audio files, and orphan `line_*.wav` files.
pub fn purge_workspace_junk_inner(root_dir: &Path) -> CleanWorkspaceReport {
    let mut files_removed = 0usize;
    let mut bytes_freed = 0u64;
    let mut details = Vec::new();

    // 1. Clean filmstrip & temporary cache directory
    let cache_dir = root_dir.join("cache");
    if cache_dir.is_dir() {
        let mut cache_removed = 0usize;
        if let Ok(entries) = std::fs::read_dir(&cache_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() {
                    let sz = p.metadata().map(|m| m.len()).unwrap_or(0);
                    if std::fs::remove_file(&p).is_ok() {
                        files_removed += 1;
                        bytes_freed += sz;
                        cache_removed += 1;
                    }
                }
            }
        }
        if cache_removed > 0 {
            details.push(format!("{cache_removed} ảnh filmstrip cache"));
        }
    }

    // 2. Clean loose .tmp / .log files at workspace root
    if let Ok(entries) = std::fs::read_dir(root_dir) {
        let mut tmp_removed = 0usize;
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
                if matches!(ext, "tmp" | "bak" | "log") {
                    let sz = p.metadata().map(|m| m.len()).unwrap_or(0);
                    if std::fs::remove_file(&p).is_ok() {
                        files_removed += 1;
                        bytes_freed += sz;
                        tmp_removed += 1;
                    }
                }
            }
        }
        if tmp_removed > 0 {
            details.push(format!("{tmp_removed} tệp tạm/log"));
        }
    }

    // 3. Clean orphan line_*.wav, corrupt 0-byte WAVs, and stale delogo/edited MP4s per project
    let projects_dir = root_dir.join("projects");
    if projects_dir.is_dir() {
        let mut orphan_wavs = 0usize;
        let mut stale_mp4s = 0usize;
        if let Ok(proj_entries) = std::fs::read_dir(&projects_dir) {
            for p_entry in proj_entries.flatten() {
                let proj_path = p_entry.path();
                if !proj_path.is_dir() {
                    continue;
                }

                let active_video_path = std::fs::read_to_string(proj_path.join("meta.json"))
                    .ok()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                    .and_then(|v| v.get("video_path").and_then(|p| p.as_str()).map(|s| s.to_string()))
                    .unwrap_or_default();
                let active_canon = if !active_video_path.trim().is_empty() {
                    Some(Path::new(active_video_path.trim()).to_path_buf())
                } else {
                    None
                };
                if let Ok(p_files) = std::fs::read_dir(&proj_path) {
                    for f_entry in p_files.flatten() {
                        let fp = f_entry.path();
                        if !fp.is_file() {
                            continue;
                        }
                        let fname = fp.file_name().and_then(|n| n.to_str()).unwrap_or("");
                        if (fname.starts_with("delogo_")
                            || fname.starts_with("edited_timeline_")
                            || fname.starts_with(".ckh_delogo_tmp_"))
                            && fname.ends_with(".mp4")
                        {
                            let is_active = active_canon
                                .as_ref()
                                .is_some_and(|act| act == &fp || act.to_string_lossy().eq_ignore_ascii_case(&fp.to_string_lossy()));
                            if !is_active {
                                let sz = fp.metadata().map(|m| m.len()).unwrap_or(0);
                                if std::fs::remove_file(&fp).is_ok() {
                                    files_removed += 1;
                                    bytes_freed += sz;
                                    stale_mp4s += 1;
                                }
                            }
                        }
                    }
                }

                let lines_dir = proj_path.join("omnivoice_lines");
                if !lines_dir.is_dir() {
                    continue;
                }
                let has_segments_file = proj_path.join("autosave_segments.json").is_file();
                let keep_ids = collect_keep_ids(&proj_path);

                if let Ok(wavs) = std::fs::read_dir(&lines_dir) {
                    for w_entry in wavs.flatten() {
                        let wp = w_entry.path();
                        if !wp.is_file() {
                            continue;
                        }
                        let sz = wp.metadata().map(|m| m.len()).unwrap_or(0);
                        let fname = wp.file_name().and_then(|n| n.to_str()).unwrap_or("");
                        let is_empty_wav = fname.ends_with(".wav") && sz <= 44;
                        let is_orphan_line = if has_segments_file {
                            parse_line_id(fname).is_some_and(|id| !keep_ids.contains(&id))
                        } else {
                            false
                        };
                        if is_empty_wav || is_orphan_line {
                            if std::fs::remove_file(&wp).is_ok() {
                                files_removed += 1;
                                bytes_freed += sz;
                                orphan_wavs += 1;
                            }
                        }
                    }
                }
            }
        }
        if orphan_wavs > 0 {
            details.push(format!("{orphan_wavs} file voice thừa/lỗi"));
        }
        if stale_mp4s > 0 {
            details.push(format!("{stale_mp4s} file video xóa sub/cắt thừa"));
        }
    }

    CleanWorkspaceReport {
        files_removed,
        bytes_freed,
        formatted_freed: format_bytes_human(bytes_freed),
        details,
    }
}

#[tauri::command]
pub fn analyze_wav_peaks(
    wav_path: String,
    bucket_count: Option<usize>,
) -> Result<AudioPeakSummary, String> {
    compute_wav_peaks(Path::new(wav_path.trim()), bucket_count.unwrap_or(120))
}

#[tauri::command]
pub fn clean_workspace_junk(
    state: tauri::State<'_, crate::AppState>,
) -> Result<CleanWorkspaceReport, String> {
    Ok(purge_workspace_junk_inner(&state.root_dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_wav_peaks() {
        let tmp = std::env::temp_dir().join(format!("dubstudio_wav_peak_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let wav_path = tmp.join("tone.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 16000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(&wav_path, spec).unwrap();
        for i in 0..8000 {
            let amp = if i < 4000 { 16383 } else { 4096 };
            writer.write_sample(amp).unwrap();
        }
        writer.finalize().unwrap();

        let summary = compute_wav_peaks(&wav_path, 16).unwrap();
        assert_eq!(summary.sample_rate, 16000);
        assert!((summary.duration_sec - 0.5).abs() < 0.01);
        assert!(summary.peak > 0.45 && summary.peak <= 0.55);
        assert_eq!(summary.bins.len(), 16);
        assert!(summary.bins[0] > summary.bins[12]);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_purge_workspace_junk_keeps_valid_keeps_only() {
        let tmp = std::env::temp_dir().join(format!("dubstudio_purge_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let cache = tmp.join("cache");
        let proj = tmp.join("projects").join("proj_1");
        let lines = proj.join("omnivoice_lines");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::create_dir_all(&lines).unwrap();

        std::fs::write(cache.join("thumb_1.jpg"), vec![1u8; 512]).unwrap();
        std::fs::write(tmp.join("old.tmp"), vec![2u8; 256]).unwrap();

        let segs = vec![SrtSegment {
            id: 1,
            start_sec: 0.0,
            end_sec: 1.5,
            original_text: "A".into(),
            translated_text: "B".into(),
            hide_voice: false,
            ..Default::default()
        }];
        std::fs::write(
            proj.join("autosave_segments.json"),
            serde_json::to_string(&segs).unwrap(),
        )
        .unwrap();

        let keep_wav = lines.join("line_0001.wav");
        let orphan_wav = lines.join("line_0002.wav");
        std::fs::write(&keep_wav, vec![9u8; 1024]).unwrap();
        std::fs::write(&orphan_wav, vec![9u8; 1024]).unwrap();

        let report = purge_workspace_junk_inner(&tmp);
        assert_eq!(report.files_removed, 3);
        assert_eq!(report.bytes_freed, 512 + 256 + 1024);
        assert!(keep_wav.is_file());
        assert!(!orphan_wav.is_file());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
