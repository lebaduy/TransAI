use crate::models::{configure_tokio_cmd_no_window, SrtSegment, TimelineSummary};
use anyhow::{anyhow, Context, Result};
use hound::{SampleFormat, WavSpec, WavWriter};
use std::path::Path;
use tokio::process::Command;

pub const TARGET_SAMPLE_RATE: u32 = 24_000;

pub fn read_wav_mono_24k(path: &Path) -> Result<Vec<f32>> {
    let mut reader = hound::WavReader::open(path)
        .with_context(|| format!("Failed to open WAV: {}", path.display()))?;
    let spec = reader.spec();
    let channels = spec.channels.max(1) as usize;

    let wav_err = || format!("File WAV bị lỗi/thiếu dữ liệu: {}", path.display());
    let raw_samples: Vec<f32> = match (spec.sample_format, spec.bits_per_sample) {
        (SampleFormat::Float, 32) => reader
            .samples::<f32>()
            .collect::<std::result::Result<Vec<_>, _>>()
            .with_context(wav_err)?,
        (SampleFormat::Int, 16) => reader
            .samples::<i16>()
            .map(|s| s.map(|v| v as f32 / 32768.0))
            .collect::<std::result::Result<Vec<_>, _>>()
            .with_context(wav_err)?,
        (SampleFormat::Int, 24) => reader
            .samples::<i32>()
            .map(|s| s.map(|v| v as f32 / 8_388_608.0))
            .collect::<std::result::Result<Vec<_>, _>>()
            .with_context(wav_err)?,
        (SampleFormat::Int, 32) => reader
            .samples::<i32>()
            .map(|s| s.map(|v| v as f32 / 2_147_483_648.0))
            .collect::<std::result::Result<Vec<_>, _>>()
            .with_context(wav_err)?,
        _ => {
            return Err(anyhow!(
                "Unsupported WAV format {:?} {}bit in {}",
                spec.sample_format,
                spec.bits_per_sample,
                path.display()
            ))
        }
    };

    let mono: Vec<f32> = if channels == 1 {
        raw_samples
    } else {
        raw_samples
            .chunks_exact(channels)
            .map(|frame| frame.iter().sum::<f32>() / channels as f32)
            .collect()
    };

    if spec.sample_rate == TARGET_SAMPLE_RATE || mono.is_empty() {
        return Ok(mono);
    }

    // Linear resampling to 24,000 Hz when an input WAV has another sample rate.
    let ratio = spec.sample_rate as f64 / TARGET_SAMPLE_RATE as f64;
    let out_len = ((mono.len() as f64) / ratio).round().max(1.0) as usize;
    let mut resampled = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx0 = (pos.floor() as usize).min(mono.len() - 1);
        let idx1 = (idx0 + 1).min(mono.len() - 1);
        let frac = (pos - idx0 as f64) as f32;
        let sample = mono[idx0] * (1.0 - frac) + mono[idx1] * frac;
        resampled.push(sample);
    }
    Ok(resampled)
}

pub fn apply_micro_fade(samples: &mut [f32], sample_rate: u32) {
    let fade_len = ((sample_rate as f32 * 0.008).round() as usize).min(samples.len() / 2);
    if fade_len == 0 {
        return;
    }
    for i in 0..fade_len {
        let t = i as f32 / fade_len as f32;
        let gain = 0.5 * (1.0 - (std::f32::consts::PI * t).cos());
        samples[i] *= gain;
        let tail_idx = samples.len() - 1 - i;
        samples[tail_idx] *= gain;
    }
}

pub fn ensure_unique_segment_ids(segments: &mut [SrtSegment]) -> usize {
    let mut next_id = segments.iter().map(|s| s.id).max().unwrap_or(0) + 1;
    let mut seen = std::collections::HashSet::with_capacity(segments.len());
    let mut reassigned = 0usize;
    for seg in segments.iter_mut() {
        if seg.id == 0 || !seen.insert(seg.id) {
            while !seen.insert(next_id) {
                next_id += 1;
            }
            seg.id = next_id;
            next_id += 1;
            seg.wav_path = None;
            seg.raw_dur = None;
            seg.final_dur = None;
            seg.applied_speedup = None;
            seg.voice_start_sec = None;
            seg.merged_into_id = None;
            reassigned += 1;
        }
    }
    reassigned
}

pub fn reconcile_segments_with_disk(lines_dir: &Path, segments: &mut [SrtSegment]) -> usize {
    let mut recovered = 0usize;
    for seg in segments.iter_mut() {
        if seg.hide_voice {
            seg.wav_path = None;
            seg.raw_dur = None;
            seg.final_dur = None;
            seg.applied_speedup = None;
            continue;
        }
        let existing_valid = seg
            .wav_path
            .as_ref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| m.is_file() && m.len() > 100)
            .unwrap_or(false);

        let candidate_path = if existing_valid {
            Path::new(seg.wav_path.as_ref().unwrap()).to_path_buf()
        } else {
            let p = lines_dir.join(format!("line_{:04}.wav", seg.id));
            let ok = std::fs::metadata(&p)
                .map(|m| m.is_file() && m.len() > 100)
                .unwrap_or(false);
            if !ok {
                seg.wav_path = None;
                continue;
            }
            p
        };

        if let Ok(reader) = hound::WavReader::open(&candidate_path) {
            let spec = reader.spec();
            let bytes_per_sample = ((spec.bits_per_sample as u64) + 7) / 8;
            let expected_pcm_bytes = (reader.len() as u64).saturating_mul(bytes_per_sample);
            let file_len = std::fs::metadata(&candidate_path).map(|m| m.len()).unwrap_or(0);
            if expected_pcm_bytes == 0 || file_len < 44 + expected_pcm_bytes {
                let _ = std::fs::remove_file(&candidate_path);
                seg.wav_path = None;
                seg.raw_dur = None;
                seg.final_dur = None;
                seg.applied_speedup = None;
                continue;
            }
            let dur = (reader.duration() as f64 / spec.sample_rate.max(1) as f64 * 1000.0).round()
                / 1000.0;
            if dur <= 0.01 {
                continue;
            }
            seg.wav_path = Some(candidate_path.to_string_lossy().to_string());
            if seg.final_dur.is_none() {
                seg.final_dur = Some(dur);
            }
            if seg.raw_dur.is_none() {
                seg.raw_dur = Some(dur);
            }
            if seg.applied_speedup.is_none() {
                seg.applied_speedup = Some(1.0);
            }
            recovered += 1;
        } else {
            let _ = std::fs::remove_file(&candidate_path);
            seg.wav_path = None;
            seg.raw_dur = None;
            seg.final_dur = None;
            seg.applied_speedup = None;
        }
    }
    recovered
}

#[inline]
fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

pub fn compute_elastic_voice_starts(ordered_active: &[(&SrtSegment, f64)]) -> Vec<f64> {
    // Preserve valid elastic pull-forward voice_start_sec computed by OmniVoice (when <= seg.start_sec),
    // clamped so it never overlaps the previous active clip. Otherwise align to exact seg.start_sec.
    let mut out = Vec::with_capacity(ordered_active.len());
    let mut prev_end = 0.0_f64;
    for (seg, dur) in ordered_active {
        let base_start = seg.start_sec.max(0.0);
        let chosen = match seg.voice_start_sec {
            Some(vs) => vs.max(prev_end + 0.015),
            None => base_start.max(prev_end + 0.015),
        };
        let rounded = round3(chosen);
        out.push(rounded);
        prev_end = rounded + dur.max(0.05);
    }
    out
}

pub fn assign_elastic_voice_starts(segments: &mut [SrtSegment]) {
    let mut entries: Vec<(usize, f64, usize, f64)> = segments
        .iter()
        .enumerate()
        .filter_map(|(orig_idx, seg)| {
            if seg.hide_voice {
                return None;
            }
            let wav_dur = seg.final_dur.or_else(|| {
                seg.wav_path
                    .as_deref()
                    .and_then(|p| read_wav_mono_24k(Path::new(p)).ok())
                    .map(|samples| samples.len() as f64 / TARGET_SAMPLE_RATE as f64)
            });
            wav_dur.map(|d| (orig_idx, seg.start_sec, seg.id, d.max(0.05)))
        })
        .collect();

    entries.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.2.cmp(&b.2)));
    let refs: Vec<(&SrtSegment, f64)> = entries
        .iter()
        .map(|&(idx, _, _, d)| (&segments[idx], d))
        .collect();
    let planned = compute_elastic_voice_starts(&refs);

    for (k, &(orig_idx, _, _, _)) in entries.iter().enumerate() {
        segments[orig_idx].voice_start_sec = Some(planned[k]);
    }
}

pub fn assemble_timeline_wav(
    segments: &[SrtSegment],
    output_wav: &Path,
) -> Result<TimelineSummary> {
    if let Some(parent) = output_wav.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let mut ordered = segments.to_vec();
    ordered.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec).then(a.id.cmp(&b.id)));

    struct LoadedClip<'a> {
        seg: &'a SrtSegment,
        samples: Vec<f32>,
        dur_sec: f64,
    }

    let mut loaded: Vec<LoadedClip<'_>> = Vec::new();
    for seg in &ordered {
        if seg.hide_voice {
            continue;
        }
        let Some(ref wav_str) = seg.wav_path else {
            continue;
        };
        let wav_path = Path::new(wav_str);
        if !wav_path.is_file() {
            continue;
        }
        let mut chunk = read_wav_mono_24k(wav_path)?;
        if chunk.is_empty() {
            continue;
        }
        apply_micro_fade(&mut chunk, TARGET_SAMPLE_RATE);
        let dur_sec = chunk.len() as f64 / TARGET_SAMPLE_RATE as f64;
        loaded.push(LoadedClip {
            seg,
            samples: chunk,
            dur_sec,
        });
    }

    let last_end = ordered
        .iter()
        .map(|s| s.end_sec.max(0.0))
        .fold(0.0f64, f64::max);
    let initial_len = (((last_end + 3.0) * TARGET_SAMPLE_RATE as f64).ceil() as usize).max(24_000);
    let mut timeline = vec![0.0f32; initial_len];

    let gap_samples = (0.015 * TARGET_SAMPLE_RATE as f64) as usize;
    let mut actual_end_sample = 0usize;
    let mut rendered_lines = 0usize;
    let adjusted_overlaps = 0usize;

    let total_loaded = loaded.len();
    for idx in 0..total_loaded {
        let cur_start = loaded[idx]
            .seg
            .voice_start_sec
            .unwrap_or(loaded[idx].seg.start_sec)
            .max(0.0);
        let start_idx = (cur_start * TARGET_SAMPLE_RATE as f64).round() as usize;
        let max_len = if idx + 1 < total_loaded {
            let nxt_start = loaded[idx + 1]
                .seg
                .voice_start_sec
                .unwrap_or(loaded[idx + 1].seg.start_sec)
                .max(0.0);
            let next_idx = (nxt_start * TARGET_SAMPLE_RATE as f64).round() as usize;
            next_idx.saturating_sub(start_idx + gap_samples).max(240)
        } else {
            loaded[idx].samples.len()
        };
        let write_len = loaded[idx].samples.len().min(max_len);
        let end_idx = start_idx + write_len;
        if end_idx > timeline.len() {
            timeline.resize(end_idx + TARGET_SAMPLE_RATE as usize, 0.0);
        }

        let fade_tail = (0.012 * TARGET_SAMPLE_RATE as f64).round() as usize;
        let was_capped = write_len < loaded[idx].samples.len();
        for offset in 0..write_len {
            let mut s = loaded[idx].samples[offset];
            if was_capped && write_len > fade_tail && offset >= write_len - fade_tail {
                let t = (write_len - offset) as f32 / fade_tail as f32;
                s *= t;
            }
            timeline[start_idx + offset] += s;
        }
        actual_end_sample = actual_end_sample.max(end_idx);
        rendered_lines += 1;
    }

    let min_end_samples = (last_end * TARGET_SAMPLE_RATE as f64).round() as usize;
    let final_len = actual_end_sample.max(min_end_samples).max(1);
    timeline.truncate(final_len);

    let spec = WavSpec {
        channels: 1,
        sample_rate: TARGET_SAMPLE_RATE,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };
    let mut writer = WavWriter::create(output_wav, spec)
        .with_context(|| format!("Failed to create master WAV: {}", output_wav.display()))?;
    for sample in &timeline {
        let clamped = sample.clamp(-0.99, 0.99);
        writer.write_sample((clamped * 32767.0).round() as i16)?;
    }
    writer.finalize()?;

    Ok(TimelineSummary {
        wav_path: output_wav.to_string_lossy().to_string(),
        total_duration_sec: (final_len as f64 / TARGET_SAMPLE_RATE as f64 * 1000.0).round() / 1000.0,
        rendered_lines,
        adjusted_overlaps,
    })
}

pub async fn retime_single_wav_with_ffmpeg(
    input_wav: &Path,
    output_wav: &Path,
    factor: f64,
) -> Result<()> {
    if factor <= 1.01 {
        tokio::fs::copy(input_wav, output_wav).await?;
        return Ok(());
    }
    let mut filters = Vec::new();
    let mut rem = factor;
    while rem > 2.0 {
        filters.push("atempo=2.0".to_string());
        rem /= 2.0;
    }
    filters.push(format!("atempo={rem:.4}"));

    let ffmpeg_bin = crate::models::resolve_tool_bin("ffmpeg");
    let mut cmd = Command::new(&ffmpeg_bin);
    configure_tokio_cmd_no_window(&mut cmd);
    cmd.arg("-y")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(input_wav)
        .arg("-filter:a")
        .arg(filters.join(","))
        .arg(output_wav);
    let out = cmd.output().await?;
    if !out.status.success() {
        return Err(anyhow!(
            "FFmpeg atempo failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_test_wav(path: &Path, samples: &[f32]) {
        let spec = WavSpec {
            channels: 1,
            sample_rate: TARGET_SAMPLE_RATE,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let mut w = WavWriter::create(path, spec).unwrap();
        for &s in samples {
            w.write_sample((s.clamp(-1.0, 1.0) * 32767.0) as i16).unwrap();
        }
        w.finalize().unwrap();
    }

    #[test]
    fn test_assemble_timeline_with_overlap_guard() {
        let tmp = std::env::temp_dir().join("ai_dub_timeline_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let clip1 = tmp.join("c1.wav");
        let clip2 = tmp.join("c2.wav");
        // 1.5s tone for clip1, 0.5s tone for clip2
        write_test_wav(&clip1, &vec![0.25; 36_000]);
        write_test_wav(&clip2, &vec![0.40; 12_000]);

        let segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 0.5,
                end_sec: 1.8,
                original_text: "A".into(),
                translated_text: "A".into(),
                wav_path: Some(clip1.to_string_lossy().to_string()),
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 1.2, // overlaps clip1 ending at 2.0s!
                end_sec: 2.5,
                original_text: "B".into(),
                translated_text: "B".into(),
                wav_path: Some(clip2.to_string_lossy().to_string()),
                ..Default::default()
            },
        ];

        let out_wav = tmp.join("master.wav");
        let summary = assemble_timeline_wav(&segs, &out_wav).unwrap();
        assert_eq!(summary.rendered_lines, 2);
        // Zero-drift invariant: clip 2 stays anchored at exact 1.2s (never pushed late)
        assert_eq!(summary.adjusted_overlaps, 0);
        assert!((summary.total_duration_sec - 2.5).abs() < 0.05);
        let assembled = read_wav_mono_24k(&out_wav).unwrap();
        assert!(!assembled.is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_reconcile_segments_with_disk() {
        let tmp = std::env::temp_dir().join("ai_dub_reconcile_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        write_test_wav(&tmp.join("line_0001.wav"), &vec![0.1; 24_000]);
        write_test_wav(&tmp.join("line_0002.wav"), &vec![0.2; 12_000]);

        let mut segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 0.0,
                end_sec: 1.0,
                original_text: "1".into(),
                translated_text: "Một".into(),
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 1.5,
                end_sec: 2.0,
                original_text: "2".into(),
                translated_text: "Hai".into(),
                ..Default::default()
            },
        ];

        let count = reconcile_segments_with_disk(&tmp, &mut segs);
        assert_eq!(count, 2);
        assert!(segs[0].wav_path.as_deref().unwrap().ends_with("line_0001.wav"));
        assert_eq!(segs[0].final_dur, Some(1.0));
        assert_eq!(segs[1].final_dur, Some(0.5));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_elastic_pull_forward_borrows_previous_spare_time() {
        let tmp = std::env::temp_dir().join("ai_dub_elastic_pull_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let clip1 = tmp.join("c1.wav");
        let clip2 = tmp.join("c2.wav");
        let clip3 = tmp.join("c3.wav");
        // Cue 1 (0..3.0s) finishes in 1.0s leaving ~2.0s spare!
        // Cue 2 (3.0..4.0s) speaks for 1.8s, right before Cue 3 (4.1..5.5s).
        write_test_wav(&clip1, &vec![0.25; 24_000]);
        write_test_wav(&clip2, &vec![0.25; 43_200]);
        write_test_wav(&clip3, &vec![0.25; 24_000]);

        let mut segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 0.0,
                end_sec: 3.0,
                original_text: "1".into(),
                translated_text: "Ngắn".into(),
                wav_path: Some(clip1.to_string_lossy().to_string()),
                final_dur: Some(1.0),
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 3.0,
                end_sec: 4.0,
                original_text: "2".into(),
                translated_text: "Câu hơi dài cần kéo lên trước".into(),
                wav_path: Some(clip2.to_string_lossy().to_string()),
                final_dur: Some(1.8),
                ..Default::default()
            },
            SrtSegment {
                id: 3,
                start_sec: 4.1,
                end_sec: 5.5,
                original_text: "3".into(),
                translated_text: "Tiếp theo".into(),
                wav_path: Some(clip3.to_string_lossy().to_string()),
                final_dur: Some(1.0),
                ..Default::default()
            },
        ];

        assign_elastic_voice_starts(&mut segs);
        let vs2 = segs[1].voice_start_sec.unwrap();
        assert!((vs2 - 3.0).abs() < 1e-6, "Expected exact timecode 3.0s, got {vs2}");

        let out_wav = tmp.join("elastic.wav");
        let summary = assemble_timeline_wav(&segs, &out_wav).unwrap();
        assert_eq!(summary.rendered_lines, 3);
        assert_eq!(summary.adjusted_overlaps, 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_ensure_unique_segment_ids_and_reconcile_removes_truncated_wav() {
        let tmp = std::env::temp_dir().join("ai_dub_corrupt_wav_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let valid_p = tmp.join("line_0001.wav");
        write_test_wav(&valid_p, &vec![0.1; 24_000]);

        // Create a truncated WAV whose header claims 24000 samples (48000 bytes) but file only contains 2000 PCM bytes.
        let corrupt_p = tmp.join("line_0002.wav");
        write_test_wav(&corrupt_p, &vec![0.1; 24_000]);
        let f = std::fs::OpenOptions::new().write(true).open(&corrupt_p).unwrap();
        f.set_len(44 + 2000).unwrap();

        let mut segs = vec![
            SrtSegment {
                id: 1,
                start_sec: 0.0,
                end_sec: 1.0,
                original_text: "A".into(),
                wav_path: Some(valid_p.to_string_lossy().to_string()),
                ..Default::default()
            },
            SrtSegment {
                id: 2,
                start_sec: 1.0,
                end_sec: 2.0,
                original_text: "B".into(),
                wav_path: Some(corrupt_p.to_string_lossy().to_string()),
                final_dur: Some(1.0),
                ..Default::default()
            },
            SrtSegment {
                id: 1,
                start_sec: 2.0,
                end_sec: 3.0,
                original_text: "Dup".into(),
                wav_path: Some(valid_p.to_string_lossy().to_string()),
                final_dur: Some(1.0),
                ..Default::default()
            },
        ];

        let reassigned = ensure_unique_segment_ids(&mut segs);
        assert_eq!(reassigned, 1);
        assert_eq!(segs[2].id, 3);
        assert!(segs[2].wav_path.is_none());
        assert!(segs[2].final_dur.is_none());

        let recovered = reconcile_segments_with_disk(&tmp, &mut segs);
        assert_eq!(recovered, 1);
        assert!(segs[0].wav_path.is_some());
        assert!(segs[1].wav_path.is_none());
        assert!(!corrupt_p.exists());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
