import {
  cloneProject,
  createEffectSegment,
  createMediaSegment,
  createProjectV2,
  createStickerSegment,
  createTextSegment,
  createTrack,
  recomputeTimeline,
  snapToFrame,
} from "./model.js";

/**
 * Migrate a v1 AI Dubbing Studio project (meta + segments + hardsub + logo + blur_shapes)
 * into a layered v2 CapCut-style Project without altering v1 disk data.
 */
export function migrateLegacyProjectToLayered({
  meta = {},
  segments = [],
  hardsub = null,
  logo = null,
  fps = 30,
} = {}) {
  const width = meta.probe?.width || 1920;
  const height = meta.probe?.height || 1080;
  const proj = createProjectV2({
    id: meta.id || "proj_default",
    name: meta.name || "Dự án 1",
    fps,
    width,
    height,
  });

  const tracks = [];
  const mainTrack = createTrack({ id: "trk_main", kind: "main", name: "Main Video", zIndex: 0 });
  let mainAcc = 0;

  if (Array.isArray(meta.video_clips) && meta.video_clips.length > 0) {
    meta.video_clips.forEach((c) => {
      const seg = createMediaSegment({
        id: c.id,
        type: "video",
        sourceId: c.source_path,
        sourcePath: c.source_path,
        sourceDuration: c.source_duration || c.trim_end || 10,
        start: mainAcc,
        inPoint: c.trim_start || 0,
        outPoint: c.trim_end || c.source_duration || 10,
        speed: 1,
        width: c.width || width,
        height: c.height || height,
        hasAudio: c.has_audio !== false,
      });
      mainAcc += seg.duration;
      mainTrack.segments.push(seg);
    });
  } else if (meta.video_path) {
    const dur = Math.max(0.5, meta.probe?.duration_sec || 10);
    mainAcc = dur;
    mainTrack.segments.push(
      createMediaSegment({
        id: `clip_${meta.id || "main"}`,
        type: "video",
        sourceId: meta.video_path,
        sourcePath: meta.video_path,
        sourceDuration: dur,
        start: 0,
        inPoint: 0,
        outPoint: dur,
        width,
        height,
        hasAudio: meta.probe?.has_audio !== false,
      })
    );
  }
  tracks.push(mainTrack);

  const subSegs = [];
  const voiceSegs = [];
  (segments || []).forEach((s) => {
    const dur = Math.max(0.1, snapToFrame((s.end_sec || 0) - (s.start_sec || 0), fps));
    const bothVisible = !s.hide_sub && !s.hide_voice;
    const linkGroup = bothVisible ? `cue_${s.id}` : null;

    if (!s.hide_sub) {
      subSegs.push(
        createTextSegment({
          id: `sub_${s.id}`,
          type: "subtitle",
          start: s.start_sec || 0,
          duration: dur,
          text: s.translated_text || "",
          style: hardsub ? { ...hardsub } : null,
          transform: hardsub
            ? { x: hardsub.pos_x_pct ?? 50, y: hardsub.pos_y_pct ?? 88, scale: 1, rotation: 0, opacity: 1 }
            : null,
          linkedGroupId: linkGroup,
          extra: {
            legacySegId: s.id,
            originalText: s.original_text || "",
            translatedText: s.translated_text || "",
            speaker: s.speaker ?? null,
            mergedIntoId: s.merged_into_id ?? null,
            voiceStartSec: s.voice_start_sec ?? null,
          },
        })
      );
    }

    if (!s.hide_voice) {
      voiceSegs.push({
        id: `voice_${s.id}`,
        type: "voice",
        start: snapToFrame(s.start_sec || 0, fps),
        duration: dur,
        sourceId: s.wav_path || "",
        sourcePath: s.wav_path || "",
        speed: s.applied_speedup || 1.0,
        volume: 1.0,
        fadeIn: 0,
        fadeOut: 0,
        linkedGroupId: linkGroup,
        legacySegId: s.id,
        rawDur: s.raw_dur ?? null,
        finalDur: s.final_dur ?? null,
        appliedSpeedup: s.applied_speedup ?? null,
        originalText: s.original_text || "",
        translatedText: s.translated_text || "",
        speaker: s.speaker ?? null,
        mergedIntoId: s.merged_into_id ?? null,
        voiceStartSec: s.voice_start_sec ?? null,
      });
    }
  });

  const fullDur = Math.max(mainAcc, meta.probe?.duration_sec || 10, 3);
  let nextZ = 1;

  // Blur / Delogo regions sit directly above the video, UNDER banner, logo, and Vietnamese subtitles
  (meta.blur_shapes || []).forEach((bs, idx) => {
    const startS = Math.max(0, bs.start_sec || 0);
    const durS = bs.end_sec > startS && bs.end_sec > 0 ? bs.end_sec - startS : fullDur;
    const isDelogo = bs.shape === "delogo" || bs.shape === "stretch";
    tracks.push(
      createTrack({
        id: `trk_blur_${idx + 1}`,
        kind: "effect",
        name: `${isDelogo ? "Xóa Sub" : "Blur Che"} #${idx + 1}`,
        zIndex: nextZ++,
        hidden: bs.enabled === false,
        segments: [
          createEffectSegment({
            id: bs.id || `fx_blur_${idx + 1}`,
            type: "effect",
            effectId: "blur-region",
            name: `${isDelogo ? "Xóa Sub" : "Blur"} #${idx + 1}`,
            start: startS,
            duration: Math.max(0.2, durS),
            applyTo: "below",
            intensity: 100,
            params: {
              shape: bs.shape || "rounded",
              x_pct: bs.x_pct ?? 50,
              y_pct: bs.y_pct ?? 84,
              w_pct: bs.w_pct ?? 32,
              h_pct: bs.h_pct ?? 12,
              blur_strength: bs.blur_strength ?? 18,
              tint_opacity: bs.tint_opacity ?? 0.2,
            },
            extra: {
              legacyBlurId: bs.id || `blur_${idx + 1}`,
              fullSpanEndZero: !(bs.end_sec > startS && bs.end_sec > 0),
            },
          }),
        ],
      })
    );
  });

  // Image banner background under subtitles (if configured)
  if (hardsub && hardsub.enabled && hardsub.bg_mode === "image" && hardsub.bg_image_path) {
    tracks.push(
      createTrack({
        id: "trk_sub_banner",
        kind: "sticker",
        name: "Banner Phụ Đề",
        zIndex: nextZ++,
        segments: [
          createStickerSegment({
            id: "stk_sub_banner",
            name: "Banner Phụ Đề",
            sourcePath: hardsub.bg_image_path,
            start: 0,
            duration: fullDur,
            transform: {
              x: hardsub.banner_x_pct ?? 50,
              y: hardsub.banner_y_pct ?? 88,
              scale: (hardsub.banner_scale_pct ?? 76) / 100,
              rotation: 0,
              opacity: hardsub.bg_opacity ?? 0.92,
            },
            extra: { legacyBanner: true },
          }),
        ],
      })
    );
  }

  // Logo overlay layer
  if (logo && logo.enabled && logo.image_path) {
    const ls = Math.max(0, logo.start_sec || 0);
    const le = logo.end_sec > ls ? logo.end_sec : fullDur;
    tracks.push(
      createTrack({
        id: "trk_logo",
        kind: "sticker",
        name: "Logo Thương Hiệu",
        zIndex: nextZ++,
        segments: [
          createStickerSegment({
            id: "stk_logo",
            name: "Logo",
            sourcePath: logo.image_path,
            start: ls,
            duration: Math.max(0.2, le - ls),
            transform: {
              x: logo.x_pct ?? 88,
              y: logo.y_pct ?? 12,
              scale: (logo.scale_pct ?? 12) / 100,
              rotation: 0,
              opacity: logo.opacity ?? 0.95,
            },
            extra: { legacyLogo: true, position: logo.position || "top-right" },
          }),
        ],
      })
    );
  }

  // Subtitle layer sits at the TOP above Xóa Sub / Blur / Banner / Logo
  if (subSegs.length > 0) {
    tracks.push(
      createTrack({
        id: "trk_sub",
        kind: "subtitle",
        name: "Phụ đề Tiếng Việt",
        zIndex: nextZ++,
        segments: subSegs,
      })
    );
  }

  // Voice & Audio tracks below MAIN TRACK
  if (voiceSegs.length > 0) {
    tracks.push(
      createTrack({
        id: "trk_voice",
        kind: "voice",
        name: "OmniVoice AI",
        zIndex: -1,
        segments: voiceSegs,
      })
    );
  }

  let audioZ = -2;
  if (meta.no_vocals_path) {
    tracks.push(
      createTrack({
        id: "trk_novocals",
        kind: "audio",
        name: "Nhạc nền (Tách giọng)",
        zIndex: audioZ--,
        segments: [
          createMediaSegment({
            id: "aud_novocals",
            type: "audio",
            sourceId: meta.no_vocals_path,
            sourcePath: meta.no_vocals_path,
            sourceDuration: fullDur,
            start: 0,
            inPoint: 0,
            outPoint: fullDur,
            extra: { isNoVocals: true },
          }),
        ],
      })
    );
  }

  (meta.extra_audios || []).forEach((trk, idx) => {
    tracks.push(
      createTrack({
        id: `trk_extra_aud_${idx + 1}`,
        kind: "audio",
        name: `Âm thanh #${idx + 1}`,
        zIndex: audioZ--,
        segments: [
          createMediaSegment({
            id: trk.id || `aud_ex_${idx + 1}`,
            type: "audio",
            sourceId: trk.path,
            sourcePath: trk.path,
            sourceDuration: fullDur,
            start: trk.start_sec || 0,
            inPoint: 0,
            outPoint: fullDur,
            volume: trk.volume ?? 0.25,
            extra: { loopTrack: Boolean(trk.loop_track), isExtraAudio: true },
          }),
        ],
      })
    );
  });

  proj.timeline.tracks = tracks;
  return recomputeTimeline(proj);
}

/**
 * Extract legacy v1 structures back from layered Project v2 so Whisper, AI Translate,
 * OmniVoice TTS, and existing SRT/MP4 commands continue operating seamlessly.
 */
export function extractLegacyStateFromLayered(project) {
  const tl = project?.timeline;
  if (!tl) return null;

  const mainTrack = tl.tracks.find((t) => t.kind === "main");
  const videoClips = (mainTrack?.segments || []).map((seg) => ({
    id: seg.id,
    source_path: seg.sourcePath || seg.sourceId || "",
    source_duration: seg.sourceDuration || seg.outPoint || 10,
    trim_start: seg.inPoint || 0,
    trim_end: seg.outPoint || seg.sourceDuration || 10,
    width: seg.width || tl.width || 1920,
    height: seg.height || tl.height || 1080,
    has_audio: seg.hasAudio !== false,
  }));

  const byId = new Map();
  const subTracks = tl.tracks.filter((t) => t.kind === "subtitle");
  const voiceTracks = tl.tracks.filter((t) => t.kind === "voice");

  for (const t of subTracks) {
    for (const s of t.segments) {
      const legacyIdRaw = s.legacySegId ?? s.extra?.legacySegId;
      const legacyId = Number.isInteger(legacyIdRaw)
        ? legacyIdRaw
        : parseInt(String(s.id).replace(/\D+/g, ""), 10) || byId.size + 1;
      const origText = s.originalText ?? s.extra?.originalText ?? "";
      const transText =
        s.translatedText !== undefined
          ? s.translatedText
          : s.extra?.translatedText !== undefined
          ? s.extra.translatedText
          : (s.text || "");
      byId.set(legacyId, {
        id: legacyId,
        start_sec: +(s.start || 0).toFixed(3),
        end_sec: +((s.start || 0) + (s.duration || 0)).toFixed(3),
        original_text: origText,
        translated_text: transText,
        speaker: s.speaker ?? s.extra?.speaker ?? null,
        merged_into_id: s.mergedIntoId ?? s.extra?.mergedIntoId ?? null,
        voice_start_sec: s.voiceStartSec ?? s.extra?.voiceStartSec ?? null,
        wav_path: null,
        raw_dur: null,
        final_dur: null,
        applied_speedup: null,
        hide_sub: false,
        hide_voice: true,
      });
    }
  }

  for (const t of voiceTracks) {
    for (const v of t.segments) {
      const legacyIdRaw = v.legacySegId ?? v.extra?.legacySegId;
      const legacyId = Number.isInteger(legacyIdRaw)
        ? legacyIdRaw
        : parseInt(String(v.id).replace(/\D+/g, ""), 10) || byId.size + 1;
      const existing = byId.get(legacyId);
      if (existing) {
        existing.hide_voice = false;
        existing.wav_path = v.sourcePath || null;
        existing.raw_dur = v.rawDur ?? null;
        existing.final_dur = v.finalDur ?? null;
        existing.applied_speedup = v.appliedSpeedup ?? v.speed ?? 1.0;
        if (existing.speaker == null && (v.speaker ?? v.extra?.speaker) != null) {
          existing.speaker = v.speaker ?? v.extra?.speaker ?? null;
        }
        if (existing.merged_into_id == null && (v.mergedIntoId ?? v.extra?.mergedIntoId) != null) {
          existing.merged_into_id = v.mergedIntoId ?? v.extra?.mergedIntoId ?? null;
        }
        if (existing.voice_start_sec == null && (v.voiceStartSec ?? v.extra?.voiceStartSec) != null) {
          existing.voice_start_sec = v.voiceStartSec ?? v.extra?.voiceStartSec ?? null;
        }
      } else {
        byId.set(legacyId, {
          id: legacyId,
          start_sec: +(v.start || 0).toFixed(3),
          end_sec: +((v.start || 0) + (v.duration || 0)).toFixed(3),
          original_text: v.originalText ?? v.extra?.originalText ?? "",
          translated_text: v.translatedText ?? v.extra?.translatedText ?? "",
          speaker: v.speaker ?? v.extra?.speaker ?? null,
          merged_into_id: v.mergedIntoId ?? v.extra?.mergedIntoId ?? null,
          voice_start_sec: v.voiceStartSec ?? v.extra?.voiceStartSec ?? null,
          wav_path: v.sourcePath || null,
          raw_dur: v.rawDur ?? null,
          final_dur: v.finalDur ?? null,
          applied_speedup: v.appliedSpeedup ?? v.speed ?? 1.0,
          hide_sub: true,
          hide_voice: false,
        });
      }
    }
  }

  const segments = Array.from(byId.values()).sort((a, b) => a.start_sec - b.start_sec || a.id - b.id);

  const blurShapes = [];
  tl.tracks
    .filter((t) => t.kind === "effect")
    .forEach((t) => {
      t.segments.forEach((seg) => {
        if (seg.effectId === "blur-region") {
          const p = seg.params || {};
          blurShapes.push({
            id: seg.legacyBlurId ?? seg.extra?.legacyBlurId ?? seg.id,
            enabled: !t.hidden,
            shape: p.shape || "rounded",
            x_pct: p.x_pct ?? 50,
            y_pct: p.y_pct ?? 84,
            w_pct: p.w_pct ?? 32,
            h_pct: p.h_pct ?? 12,
            blur_strength: p.blur_strength ?? 18,
            tint_opacity: p.tint_opacity ?? 0.2,
            start_sec: seg.start || 0,
            end_sec: (seg.fullSpanEndZero ?? seg.extra?.fullSpanEndZero) ? 0 : +((seg.start || 0) + (seg.duration || 0)).toFixed(3),
          });
        }
      });
    });

  const extraAudios = [];
  tl.tracks
    .filter((t) => t.kind === "audio")
    .forEach((t) => {
      t.segments.forEach((seg) => {
        if (seg.isExtraAudio) {
          extraAudios.push({
            id: seg.id,
            path: seg.sourcePath || "",
            volume: seg.volume ?? 0.25,
            start_sec: seg.start || 0,
            loop_track: Boolean(seg.loopTrack),
          });
        }
      });
    });

  return cloneProject({ videoClips, segments, blurShapes, extraAudios });
}
