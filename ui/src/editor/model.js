export const TRACK_KINDS = [
  "main",
  "video",
  "sticker",
  "text",
  "subtitle",
  "adjust",
  "filter",
  "effect",
  "voice",
  "audio",
];

const VISUAL_KIND_ORDER = {
  main: 0,
  video: 100,
  sticker: 200,
  text: 300,
  subtitle: 400,
  adjust: 500,
  filter: 600,
  effect: 700,
};

let uidSeq = 1;
export function nextEditorId(prefix = "id") {
  uidSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${uidSeq}`;
}

export function cloneProject(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function isVisualTrack(kind) {
  return Object.prototype.hasOwnProperty.call(VISUAL_KIND_ORDER, kind);
}

export function isAudioTrack(kind) {
  return kind === "voice" || kind === "audio";
}

export function defaultBandRank(kind) {
  if (Object.prototype.hasOwnProperty.call(VISUAL_KIND_ORDER, kind)) {
    return VISUAL_KIND_ORDER[kind];
  }
  return kind === "voice" ? -100 : -200;
}

export function snapToFrame(sec, fps = 30) {
  const safeFps = Math.max(1, fps || 30);
  const f = Math.round(Math.max(0, Number(sec) || 0) * safeFps);
  return +(f / safeFps).toFixed(6);
}

export function timeToFrame(sec, fps = 30) {
  const safeFps = Math.max(1, fps || 30);
  return Math.round(Math.max(0, Number(sec) || 0) * safeFps);
}

export function frameToTime(frame, fps = 30) {
  const safeFps = Math.max(1, fps || 30);
  return +(Math.max(0, Math.round(frame || 0)) / safeFps).toFixed(6);
}

export function formatTimecodeFrames(sec, fps = 30) {
  const safeFps = Math.max(1, Math.round(fps || 30));
  const totalFrames = Math.round(Math.max(0, Number(sec) || 0) * safeFps);
  const ff = totalFrames % safeFps;
  const totalSecs = Math.floor(totalFrames / safeFps);
  const ss = totalSecs % 60;
  const mm = Math.floor(totalSecs / 60);
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}:${String(ff).padStart(2, "0")}`;
}

export function defaultTransform() {
  return {
    x: 50,
    y: 50,
    scale: 1,
    rotation: 0,
    opacity: 1,
    flipH: false,
    flipV: false,
    crop: { left: 0, top: 0, right: 0, bottom: 0, ratio: "free" },
  };
}

export function clampSpeed(speed) {
  const n = Number(speed);
  if (!Number.isFinite(n)) return 1;
  return Math.min(10, Math.max(0.1, n));
}

export function computeSegmentDuration(seg, fps = 30) {
  if (!seg) return 0;
  const minFrame = 1 / Math.max(1, fps || 30);
  const isMediaRange =
    (seg.type === "video" || seg.type === "audio") &&
    Number.isFinite(seg.outPoint) &&
    Number.isFinite(seg.inPoint) &&
    seg.outPoint > seg.inPoint;

  if (isMediaRange) {
    const srcSpan = Math.max(minFrame, seg.outPoint - seg.inPoint);
    const pts = seg.speedCurve?.points;
    if (Array.isArray(pts) && pts.length >= 2) {
      let dur = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const u0 = Math.max(0, Math.min(1, pts[i].u));
        const u1 = Math.max(u0, Math.min(1, pts[i + 1].u));
        const avgSpd = (clampSpeed(pts[i].speed) + clampSpeed(pts[i + 1].speed)) * 0.5;
        dur += (srcSpan * (u1 - u0)) / avgSpd;
      }
      return Math.max(minFrame, snapToFrame(dur, fps));
    }
    return Math.max(minFrame, snapToFrame(srcSpan / clampSpeed(seg.speed), fps));
  }

  return Math.max(minFrame, snapToFrame(seg.duration ?? 3.0, fps));
}

export function createTrack({
  id = null,
  kind = "effect",
  name = null,
  zIndex = null,
  locked = false,
  hidden = false,
  muted = false,
  height = null,
  segments = [],
} = {}) {
  const defaultNames = {
    main: "Track Chính",
    video: "Lớp Phủ Video",
    sticker: "Nhãn Dán / Overlay",
    text: "Văn Bản",
    subtitle: "Phụ Đề",
    adjust: "Điều Chỉnh Màu",
    filter: "Bộ Lọc",
    effect: "Hiệu Ứng",
    voice: "OmniVoice",
    audio: "Âm Thanh",
  };
  return {
    id: id || nextEditorId(`trk_${kind}`),
    kind,
    name: name || defaultNames[kind] || "Layer",
    zIndex: Number.isFinite(zIndex) ? zIndex : defaultBandRank(kind),
    locked: Boolean(locked),
    hidden: Boolean(hidden),
    muted: Boolean(muted),
    collapsed: false,
    height: Number.isFinite(height) ? height : kind === "main" ? 42 : 30,
    segments: Array.isArray(segments) ? segments : [],
  };
}

export function createMediaSegment({
  id = null,
  type = "video",
  sourceId = "",
  sourcePath = "",
  sourceDuration = 0,
  start = 0,
  inPoint = 0,
  outPoint = null,
  duration = null,
  speed = 1,
  volume = 1,
  transform = null,
  width = 1920,
  height = 1080,
  hasAudio = true,
  clipEffects = [],
  keyframes = {},
  transitionOut = null,
  linkedGroupId = null,
  linkedMainSegmentId = null,
  extra = {},
} = {}) {
  const cleanIn = Math.max(0, Number(inPoint) || 0);
  const resolvedOut = Number.isFinite(outPoint) ? outPoint : Math.max(cleanIn + 0.1, Number(sourceDuration) || Number(duration) || 3);
  return {
    id: id || nextEditorId(`seg_${type}`),
    type,
    sourceId: sourceId || sourcePath || "",
    sourcePath,
    sourceDuration: Number(sourceDuration) || resolvedOut,
    start: Math.max(0, Number(start) || 0),
    inPoint: cleanIn,
    outPoint: resolvedOut,
    duration: Number.isFinite(duration) ? duration : Math.max(0.1, (resolvedOut - cleanIn) / clampSpeed(speed)),
    speed: clampSpeed(speed),
    reverse: false,
    speedCurve: null,
    volume: Number.isFinite(volume) ? volume : 1,
    fadeIn: 0,
    fadeOut: 0,
    transform: { ...defaultTransform(), ...(transform || {}) },
    blendMode: "normal",
    width,
    height,
    hasAudio: Boolean(hasAudio),
    keyframes: { ...keyframes },
    clipEffects: Array.isArray(clipEffects) ? clipEffects : [],
    transitionOut,
    linkedGroupId,
    linkedMainSegmentId,
    ...extra,
  };
}

export function createTextSegment({
  id = null,
  type = "text",
  start = 0,
  duration = 3.0,
  text = "Văn bản mới",
  style = null,
  transform = null,
  linkedGroupId = null,
  linkedMainSegmentId = null,
  extra = {},
} = {}) {
  return {
    id: id || nextEditorId(`seg_${type}`),
    type,
    start: Math.max(0, Number(start) || 0),
    duration: Math.max(0.1, Number(duration) || 3.0),
    text,
    style: style ? { ...style } : { font_name: "Segoe UI", font_size: 44, bold: true, text_color: "#ffffff", outline_color: "#000000" },
    transform: { ...defaultTransform(), ...(transform || {}) },
    blendMode: "normal",
    keyframes: {},
    clipEffects: [],
    transitionOut: null,
    linkedGroupId,
    linkedMainSegmentId,
    ...extra,
  };
}

export function createStickerSegment({
  id = null,
  start = 0,
  duration = 3.0,
  sourcePath = "",
  name = "Sticker",
  transform = null,
  linkedMainSegmentId = null,
  extra = {},
} = {}) {
  return {
    id: id || nextEditorId("seg_stk"),
    type: "sticker",
    name,
    sourcePath,
    start: Math.max(0, Number(start) || 0),
    duration: Math.max(0.1, Number(duration) || 3.0),
    transform: { ...defaultTransform(), ...(transform || {}) },
    blendMode: "normal",
    keyframes: {},
    clipEffects: [],
    transitionOut: null,
    linkedMainSegmentId,
    ...extra,
  };
}

export function createEffectSegment({
  id = null,
  type = "effect",
  effectId = "blur-region",
  name = "Hiệu ứng",
  start = 0,
  duration = 3.0,
  params = {},
  intensity = 100,
  applyTo = "below",
  keyframes = {},
  linkedMainSegmentId = null,
  extra = {},
} = {}) {
  return {
    id: id || nextEditorId(`seg_${type}`),
    type,
    effectId,
    name,
    start: Math.max(0, Number(start) || 0),
    duration: Math.max(0.1, Number(duration) || 3.0),
    params: { ...params },
    intensity: Number.isFinite(intensity) ? Math.min(100, Math.max(0, intensity)) : 100,
    applyTo: applyTo || "below",
    keyframes: { ...keyframes },
    linkedMainSegmentId,
    ...extra,
  };
}

export function createProjectV2({
  id = "proj_default",
  name = "Dự án 1",
  fps = 30,
  width = 1920,
  height = 1080,
} = {}) {
  return {
    version: 2,
    id,
    name,
    timeline: {
      fps: Math.max(1, fps || 30),
      width: Math.max(64, width || 1920),
      height: Math.max(64, height || 1080),
      duration: 0,
      mainTrackMagnet: true,
      linkageEnabled: true,
      autoNewLayerPerEffect: true,
      unlockMainTrack: false,
      useProxy: false,
      inPoint: null,
      outPoint: null,
      markers: [],
      tracks: [
        createTrack({ id: "trk_main", kind: "main", name: "Main Video", zIndex: 0 }),
      ],
    },
  };
}

export function getVisualTracksBottomToTop(timeline) {
  return (timeline?.tracks || [])
    .filter((t) => isVisualTrack(t.kind))
    .slice()
    .sort((a, b) => (a.zIndex - b.zIndex) || (defaultBandRank(a.kind) - defaultBandRank(b.kind)));
}

export function getTracksForTimelineDisplay(timeline) {
  const visualDesc = getVisualTracksBottomToTop(timeline).reverse();
  const audioTracks = (timeline?.tracks || [])
    .filter((t) => !isVisualTrack(t.kind))
    .slice()
    .sort((a, b) => b.zIndex - a.zIndex || defaultBandRank(b.kind) - defaultBandRank(a.kind));
  return [...visualDesc, ...audioTracks];
}

export function findSegmentLocation(project, segmentId) {
  for (const track of project?.timeline?.tracks || []) {
    const idx = track.segments.findIndex((s) => s.id === segmentId);
    if (idx >= 0) return { track, segment: track.segments[idx], index: idx };
  }
  return null;
}

export function pruneEmptyTracks(project) {
  const next = cloneProject(project);
  next.timeline.tracks = next.timeline.tracks.filter(
    (t) => t.kind === "main" || (Array.isArray(t.segments) && t.segments.length > 0)
  );
  return next;
}

export function recomputeTimeline(project) {
  const next = cloneProject(project);
  const tl = next.timeline;
  const fps = Math.max(1, tl.fps || 30);

  let mainTrack = tl.tracks.find((t) => t.kind === "main");
  if (!mainTrack) {
    mainTrack = createTrack({ id: "trk_main", kind: "main", name: "Main Video", zIndex: 0 });
    tl.tracks.push(mainTrack);
  }

  // Record old main segment start times for linkage delta
  const mainStartShifts = new Map();
  if (tl.mainTrackMagnet !== false) {
    let cursor = 0;
    mainTrack.segments.forEach((seg, idx) => {
      const prevStart = seg.start || 0;
      const dur = computeSegmentDuration(seg, fps);
      const snappedStart = snapToFrame(cursor, fps);
      seg.start = snappedStart;
      seg.duration = dur;
      if (Math.abs(snappedStart - prevStart) > 0.0001) {
        mainStartShifts.set(seg.id, snappedStart - prevStart);
      }

      const transDur =
        idx < mainTrack.segments.length - 1 && seg.transitionOut?.duration > 0
          ? Math.min(dur * 0.45, snapToFrame(seg.transitionOut.duration, fps))
          : 0;
      cursor = Math.max(snappedStart + 1 / fps, snappedStart + dur - transDur);
    });
  } else {
    mainTrack.segments.forEach((seg) => {
      seg.start = snapToFrame(seg.start, fps);
      seg.duration = computeSegmentDuration(seg, fps);
    });
  }

  // Propagate main clip delta to linked upper/audio segments
  if (tl.linkageEnabled !== false && mainStartShifts.size > 0) {
    for (const track of tl.tracks) {
      if (track.kind === "main") continue;
      for (const seg of track.segments) {
        if (seg.linkedMainSegmentId && mainStartShifts.has(seg.linkedMainSegmentId)) {
          const delta = mainStartShifts.get(seg.linkedMainSegmentId);
          seg.start = Math.max(0, snapToFrame((seg.start || 0) + delta, fps));
        }
      }
    }
  }

  // Snap non-main segments and calculate canonical zIndex ordering
  let maxEnd = 0;
  for (const track of tl.tracks) {
    for (const seg of track.segments) {
      seg.start = snapToFrame(seg.start, fps);
      if (track.kind !== "main") {
        seg.duration = computeSegmentDuration(seg, fps);
      }
      maxEnd = Math.max(maxEnd, seg.start + (seg.duration || 0));
    }
    track.segments.sort((a, b) => a.start - b.start);
  }

  // Keep main anchored at zIndex 0 unless unlockMainTrack is enabled
  const visuals = tl.tracks
    .filter((t) => isVisualTrack(t.kind))
    .sort((a, b) => {
      if (!tl.unlockMainTrack) {
        if (a.kind === "main") return -1;
        if (b.kind === "main") return 1;
      }
      return (a.zIndex - b.zIndex) || (defaultBandRank(a.kind) - defaultBandRank(b.kind));
    });
  visuals.forEach((t, idx) => {
    t.zIndex = idx;
  });

  const audios = tl.tracks
    .filter((t) => !isVisualTrack(t.kind))
    .sort((a, b) => b.zIndex - a.zIndex || defaultBandRank(b.kind) - defaultBandRank(a.kind));
  audios.forEach((t, idx) => {
    t.zIndex = -(idx + 1);
  });

  tl.tracks = [...visuals, ...audios];
  tl.duration = snapToFrame(maxEnd, fps);
  return next;
}

function segmentOverlapsInterval(seg, start, end, eps = 0.001) {
  const s0 = seg.start || 0;
  const s1 = s0 + (seg.duration || 0);
  return s0 < end - eps && s1 > start + eps;
}

function findUnderlyingMainSegId(timeline, startSec) {
  const main = timeline.tracks.find((t) => t.kind === "main");
  if (!main) return null;
  const hit = main.segments.find((s) => startSec >= s.start - 0.01 && startSec < s.start + s.duration + 0.01);
  return hit ? hit.id : null;
}

/**
 * Core CapCut rule: Adding an effect/filter/adjust/text/sticker creates a new layer by default,
 * or looks for non-overlapping track of matching kind when autoNewLayerPerEffect is off.
 */
export function addSegmentWithLayerRule(
  project,
  segmentInput,
  { selectedMainSegmentId = null, forceClipEffectOnSegmentId = null } = {}
) {
  let next = cloneProject(project);
  const fps = Math.max(1, next.timeline.fps || 30);

  if (forceClipEffectOnSegmentId) {
    const loc = findSegmentLocation(next, forceClipEffectOnSegmentId);
    if (!loc) return { project, segmentId: null, addedAsClipEffect: false };
    const fxInst = {
      id: nextEditorId("clipfx"),
      effectId: segmentInput.effectId || "shake",
      name: segmentInput.name || "Hiệu ứng",
      category: segmentInput.type || "effect",
      params: { ...(segmentInput.params || {}) },
      intensity: segmentInput.intensity ?? 100,
      enabled: true,
      keyframes: {},
    };
    loc.segment.clipEffects = Array.isArray(loc.segment.clipEffects) ? loc.segment.clipEffects : [];
    loc.segment.clipEffects.push(fxInst);
    return {
      project: recomputeTimeline(next),
      segmentId: loc.segment.id,
      clipEffectId: fxInst.id,
      addedAsClipEffect: true,
    };
  }

  const seg = cloneProject(segmentInput);
  if (!seg.id) seg.id = nextEditorId(`seg_${seg.type || "fx"}`);
  seg.start = snapToFrame(seg.start ?? 0, fps);

  if (selectedMainSegmentId && ["effect", "filter", "adjust"].includes(seg.type) && !Number.isFinite(segmentInput.duration)) {
    const mLoc = findSegmentLocation(next, selectedMainSegmentId);
    if (mLoc) seg.duration = computeSegmentDuration(mLoc.segment, fps);
  }
  seg.duration = computeSegmentDuration(seg, fps);

  if (next.timeline.linkageEnabled !== false && !seg.linkedMainSegmentId) {
    seg.linkedMainSegmentId = findUnderlyingMainSegId(next.timeline, seg.start);
  }

  const targetKind =
    seg.type === "subtitle"
      ? "subtitle"
      : seg.type === "voice"
      ? "voice"
      : seg.type === "audio"
      ? "audio"
      : seg.type === "text"
      ? "text"
      : seg.type === "sticker" || seg.type === "image"
      ? "sticker"
      : seg.type === "video"
      ? "video"
      : seg.type === "filter"
      ? "filter"
      : seg.type === "adjust"
      ? "adjust"
      : "effect";

  const endSec = seg.start + seg.duration;
  const forceNewLayer =
    next.timeline.autoNewLayerPerEffect !== false &&
    ["effect", "filter", "adjust", "text", "sticker"].includes(targetKind);

  let destTrack = null;
  if (!forceNewLayer) {
    const candidates = next.timeline.tracks.filter((t) => t.kind === targetKind && !t.locked);
    destTrack = candidates.find((t) => !t.segments.some((existing) => segmentOverlapsInterval(existing, seg.start, endSec)));
  }

  if (!destTrack) {
    // Auto-create new layer positioned cleanly at top of matching band
    const band = defaultBandRank(targetKind);
    let targetZ;
    if (isVisualTrack(targetKind)) {
      const sameOrLower = next.timeline.tracks
        .filter((t) => isVisualTrack(t.kind) && defaultBandRank(t.kind) <= band);
      const maxBelowZ = sameOrLower.reduce((m, t) => Math.max(m, t.zIndex), 0);
      targetZ = maxBelowZ + 0.5;
    } else {
      const minAudioZ = next.timeline.tracks
        .filter((t) => !isVisualTrack(t.kind))
        .reduce((m, t) => Math.min(m, t.zIndex), 0);
      targetZ = minAudioZ - 1;
    }
    const existingCount = next.timeline.tracks.filter((t) => t.kind === targetKind).length;
    const baseName = targetKind === "effect" ? seg.name || "Hiệu ứng" : null;
    const trackName = existingCount > 0 ? `${baseName || targetKind} #${existingCount + 1}` : baseName;
    destTrack = createTrack({ kind: targetKind, name: trackName, zIndex: targetZ });
    next.timeline.tracks.push(destTrack);
  }

  destTrack.segments.push(seg);
  next = recomputeTimeline(next);
  return { project: next, segmentId: seg.id, trackId: destTrack.id, addedAsClipEffect: false };
}

export function moveSegmentBetweenTracks(
  project,
  segmentId,
  { targetTrackId = null, insertNewTrackAtVisualIndex = null, newStartSec = null } = {}
) {
  const loc = findSegmentLocation(project, segmentId);
  if (!loc || loc.track.locked) return project;

  let next = cloneProject(project);
  const fps = Math.max(1, next.timeline.fps || 30);
  const srcTrack = next.timeline.tracks.find((t) => t.id === loc.track.id);
  const seg = srcTrack.segments.splice(loc.index, 1)[0];
  if (Number.isFinite(newStartSec)) {
    seg.start = Math.max(0, snapToFrame(newStartSec, fps));
  }

  if (Number.isInteger(insertNewTrackAtVisualIndex) && isVisualTrack(srcTrack.kind)) {
    const visualsDesc = getVisualTracksBottomToTop(next.timeline).reverse();
    let newZ;
    if (insertNewTrackAtVisualIndex <= 0) {
      newZ = (visualsDesc[0]?.zIndex ?? 0) + 1;
    } else if (insertNewTrackAtVisualIndex >= visualsDesc.length) {
      newZ = (visualsDesc[visualsDesc.length - 1]?.zIndex ?? 0) + 0.5;
    } else {
      const aboveZ = visualsDesc[insertNewTrackAtVisualIndex - 1].zIndex;
      const belowZ = visualsDesc[insertNewTrackAtVisualIndex].zIndex;
      newZ = (aboveZ + belowZ) / 2;
    }
    const fresh = createTrack({ kind: srcTrack.kind, zIndex: newZ, segments: [seg] });
    next.timeline.tracks.push(fresh);
  } else if (targetTrackId) {
    const dest = next.timeline.tracks.find((t) => t.id === targetTrackId);
    if (!dest || dest.locked) return project;
    dest.segments.push(seg);
  } else {
    srcTrack.segments.push(seg);
  }

  next = pruneEmptyTracks(next);
  return recomputeTimeline(next);
}

export function removeSegments(project, segmentIds, { rippleAllTracks = false } = {}) {
  const idSet = new Set(segmentIds || []);
  if (!idSet.size) return project;

  let next = cloneProject(project);
  const deletedSpans = [];

  for (const track of next.timeline.tracks) {
    if (track.locked) continue;
    const kept = [];
    for (const seg of track.segments) {
      if (idSet.has(seg.id)) {
        deletedSpans.push({ start: seg.start, end: seg.start + (seg.duration || 0), trackId: track.id });
      } else {
        kept.push(seg);
      }
    }
    track.segments = kept;
  }

  if (rippleAllTracks && deletedSpans.length > 0) {
    const fps = Math.max(1, next.timeline.fps || 30);
    // Ripple each deleted span cleanly across all unlocked tracks
    const sorted = deletedSpans.sort((a, b) => b.start - a.start);
    for (const span of sorted) {
      const cut = span.end - span.start;
      if (cut <= 0) continue;
      for (const track of next.timeline.tracks) {
        if (track.kind === "main" || track.locked) continue;
        for (const seg of track.segments) {
          if (seg.start >= span.end - 0.001) {
            seg.start = Math.max(0, snapToFrame(seg.start - cut, fps));
          }
        }
      }
    }
  }

  next = pruneEmptyTracks(next);
  return recomputeTimeline(next);
}

export function reorderTrackLayer(project, trackId, actionOrVisualIdx) {
  let next = cloneProject(project);
  const tl = next.timeline;
  const visualsDesc = getVisualTracksBottomToTop(tl).reverse();
  const curIdx = visualsDesc.findIndex((t) => t.id === trackId);
  if (curIdx < 0) return project;

  const track = visualsDesc[curIdx];
  if (track.kind === "main" && !tl.unlockMainTrack) return project;

  const maxIdx = tl.unlockMainTrack ? visualsDesc.length - 1 : Math.max(0, visualsDesc.length - 2);
  let targetIdx = curIdx;
  if (actionOrVisualIdx === "up") targetIdx = Math.max(0, curIdx - 1);
  else if (actionOrVisualIdx === "down") targetIdx = Math.min(maxIdx, curIdx + 1);
  else if (actionOrVisualIdx === "top") targetIdx = 0;
  else if (actionOrVisualIdx === "bottom") targetIdx = maxIdx;
  else if (Number.isInteger(actionOrVisualIdx)) {
    targetIdx = Math.max(0, Math.min(maxIdx, actionOrVisualIdx));
  }

  if (targetIdx === curIdx) return project;
  const [moved] = visualsDesc.splice(curIdx, 1);
  visualsDesc.splice(targetIdx, 0, moved);

  // Reassign zIndex bottom-to-top
  const bottomUp = visualsDesc.slice().reverse();
  bottomUp.forEach((t, idx) => {
    const ref = tl.tracks.find((x) => x.id === t.id);
    if (ref) ref.zIndex = idx;
  });

  return recomputeTimeline(next);
}

export function applyEasing(tNorm, easing = "linear") {
  const t = Math.min(1, Math.max(0, tNorm));
  if (easing === "hold") return t >= 1 ? 1 : 0;
  if (easing === "easeIn") return t * t;
  if (easing === "easeOut") return 1 - (1 - t) * (1 - t);
  if (easing === "easeInOut") return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  return t;
}

export function evaluateKeyframeTrack(keyframes, localSec, fallbackValue = 0) {
  if (!Array.isArray(keyframes) || keyframes.length === 0) return fallbackValue;
  const sorted = keyframes.slice().sort((a, b) => a.t - b.t);
  if (localSec <= sorted[0].t) return sorted[0].value;
  if (localSec >= sorted[sorted.length - 1].t) return sorted[sorted.length - 1].value;

  for (let i = 0; i < sorted.length - 1; i++) {
    const k0 = sorted[i];
    const k1 = sorted[i + 1];
    if (localSec >= k0.t && localSec <= k1.t) {
      const span = k1.t - k0.t;
      if (span <= 1e-6) return k1.value;
      const ratio = applyEasing((localSec - k0.t) / span, k0.easing || "linear");
      return k0.value + (k1.value - k0.value) * ratio;
    }
  }
  return fallbackValue;
}

export function upsertKeyframe(keyframes, t, value, easing = "linear") {
  const list = Array.isArray(keyframes) ? keyframes.map((k) => ({ ...k })) : [];
  const existing = list.find((k) => Math.abs(k.t - t) <= 0.005);
  if (existing) {
    existing.t = t;
    existing.value = value;
    existing.easing = easing;
  } else {
    list.push({ t, value, easing });
  }
  list.sort((a, b) => a.t - b.t);
  return list;
}

export function validateProjectV2(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    try {
      parsed = JSON.parse(rawInput);
    } catch (_) {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== 2) return null;
  if (!parsed.timeline || !Array.isArray(parsed.timeline.tracks)) return null;

  const next = cloneProject(parsed);
  next.timeline.fps = Math.max(1, Number(next.timeline.fps) || 30);
  next.timeline.width = Math.max(64, Number(next.timeline.width) || 1920);
  next.timeline.height = Math.max(64, Number(next.timeline.height) || 1080);
  next.timeline.mainTrackMagnet = next.timeline.mainTrackMagnet !== false;
  next.timeline.linkageEnabled = next.timeline.linkageEnabled !== false;
  next.timeline.autoNewLayerPerEffect = next.timeline.autoNewLayerPerEffect !== false;
  next.timeline.markers = Array.isArray(next.timeline.markers) ? next.timeline.markers : [];
  next.timeline.tracks = next.timeline.tracks.filter((t) => t && TRACK_KINDS.includes(t.kind));

  if (!next.timeline.tracks.some((t) => t.kind === "main")) {
    next.timeline.tracks.push(createTrack({ id: "trk_main", kind: "main", name: "Main Video", zIndex: 0 }));
  }
  return recomputeTimeline(next);
}
