// =============================================================================
// AbsentMotion Timeline Math & Desk Ruler Engine (ported verbatim from Am.kt,
// Timeline.kt & DeskTimelineRuler.kt)
// =============================================================================

export const AM_PALETTE = {
  deepest: "#0E0F12",
  previewBg: "#14161A",
  well: "#1A1C21",
  timelineBg: "#1C1E24",
  topBar: "#22242A",
  panel: "#25272D",
  panelInset: "#2A2D34",
  button: "#2F3239",
  field: "#353941",
  fieldHi: "#40454F",
  chosen: "#4A505C",
  line: "#2A2D34",
  onDark: "#F2F3F5",
  onDarkDim: "#A6ACB8",
  caption: "#C0C5CE",
  faint: "#858B97",
  inactive: "#5A5F6A",
  accent: "#FF8F66",
  cool: "#6DB8FF",
  gold: "#FFD65C",
  warning: "#FF8A94",
  bookmark: "#F26AA8",
  layerBar: "#5BB4A0",
  layerBarStripe: "#52AB97",
  textBar: "#E8B64C",
  textBarStripe: "#DFAC40",
  audioBar: "#6A58C8",
  audioWave: "#D2CBF7",
  mainBar: "#24466F",
  mainBarStripe: "#1F3D61",
  effectBar: "#3E6B89",
  effectBarStripe: "#355D78",
  onBar: "#121316",
  onAudioBar: "#FFFFFF",
};

export const DESK_SECONDS = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 18000,
];

export const LABEL_GAP_PX = 80;
export const MINOR_GAP_PX = 8;

export function nearestFrame(sec, fps = 30) {
  const safeFps = Math.max(1, Number(fps) || 30);
  const safeSec = Math.max(0, Number(sec) || 0);
  return Math.max(0, Math.round(safeSec * safeFps));
}

export function frameTimeSec(frame, fps = 30) {
  const safeFps = Math.max(1, Number(fps) || 30);
  return Math.max(0, Math.round(Number(frame) || 0)) / safeFps;
}

export function timecode(frame, fps = 30) {
  const safeFps = Math.max(1, Math.round(Number(fps) || 30));
  const f = Math.max(0, Math.round(Number(frame) || 0));
  const totalSec = Math.floor(f / safeFps);
  const ff = f % safeFps;
  const hrs = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  const pad2 = (n) => String(n).padStart(2, "0");
  if (hrs > 0) {
    return `${hrs}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
  }
  return `${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
}

export function timecodeFromSec(sec, fps = 30) {
  return timecode(nearestFrame(sec, fps), fps);
}

export function timeToX(sec, pxPerSec, scrollX = 0) {
  return (Number(sec) || 0) * (Number(pxPerSec) || 22) - (Number(scrollX) || 0);
}

export function xToTime(x, pxPerSec, scrollX = 0) {
  const scale = Math.max(1, Number(pxPerSec) || 22);
  return Math.max(0, ((Number(x) || 0) + (Number(scrollX) || 0)) / scale);
}

export function deskRulerSteps(pxPerSec) {
  const pps = Math.max(1, Number(pxPerSec) || 22);
  const major = DESK_SECONDS.find((s) => s * pps >= LABEL_GAP_PX) ?? 18000;
  let minor =
    DESK_SECONDS.find((s) => s < major && major % s === 0 && s * pps >= MINOR_GAP_PX) ?? null;
  if (minor == null && major === 1) {
    if (0.5 * pps >= MINOR_GAP_PX) minor = 0.5;
    else if (0.2 * pps >= MINOR_GAP_PX) minor = 0.2;
  }
  return { major, minor };
}

export function deskRulerLabel(sec, majorStep = 1) {
  const whole = Math.max(0, Math.round(Number(sec) || 0));
  const hrs = Math.floor(whole / 3600);
  const mm = Math.floor((whole % 3600) / 60);
  const ss = whole % 60;
  const pad2 = (n) => String(n).padStart(2, "0");
  if (hrs > 0 || majorStep >= 3600) {
    return `${hrs}:${pad2(mm)}:${pad2(ss)}`;
  }
  return `${pad2(mm)}:${pad2(ss)}`;
}

export function collectSnapTargetsSec(
  tracks = [],
  { excludeIds = null, playheadSec = null, bookmarks = [], inPoint = null, outPoint = null } = {}
) {
  const excluded = excludeIds instanceof Set ? excludeIds : new Set(excludeIds || []);
  const set = new Set([0]);
  if (Number.isFinite(playheadSec) && playheadSec >= 0) {
    set.add(+playheadSec.toFixed(4));
  }
  if (Number.isFinite(inPoint) && inPoint >= 0) {
    set.add(+inPoint.toFixed(4));
  }
  if (Number.isFinite(outPoint) && outPoint >= 0) {
    set.add(+outPoint.toFixed(4));
  }
  for (const bm of bookmarks || []) {
    const t = typeof bm === "number" ? bm : bm?.time;
    if (Number.isFinite(t) && t >= 0) {
      set.add(+t.toFixed(4));
    }
  }
  for (const t of tracks || []) {
    for (const seg of t.segments || []) {
      if (excluded.has(seg.id)) continue;
      const start = Math.max(0, Number(seg.start) || 0);
      const end = start + Math.max(0, Number(seg.duration) || 0);
      set.add(+start.toFixed(4));
      set.add(+end.toFixed(4));
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

export function snapMoveTarget(
  candidateStartSec,
  durationSec,
  targetsSec = [],
  thresholdSec = 0.25,
  bypass = false
) {
  const cleanStart = Math.max(0, Number(candidateStartSec) || 0);
  if (bypass || !targetsSec || targetsSec.length === 0 || thresholdSec <= 0) {
    return { timeSec: cleanStart, snapLineSec: null };
  }
  const dur = Math.max(0, Number(durationSec) || 0);
  const cleanEnd = cleanStart + dur;
  let bestDist = thresholdSec;
  let snappedStart = cleanStart;
  let snapLineSec = null;

  for (const target of targetsSec) {
    const dStart = Math.abs(target - cleanStart);
    if (dStart < bestDist) {
      bestDist = dStart;
      snappedStart = Math.max(0, target);
      snapLineSec = target;
    }
    const dEnd = Math.abs(target - cleanEnd);
    if (dEnd < bestDist && target - dur >= 0) {
      bestDist = dEnd;
      snappedStart = Math.max(0, target - dur);
      snapLineSec = target;
    }
  }

  return { timeSec: snappedStart, snapLineSec };
}

export function clampGroupMoveDelta(segments = [], deltaSec = 0, fps = 30) {
  let minStart = Infinity;
  for (const seg of segments) {
    const s = Math.max(0, Number(seg.start) || 0);
    if (s < minStart) minStart = s;
  }
  if (!Number.isFinite(minStart)) return 0;
  const clamped = Math.max(-minStart, Number(deltaSec) || 0);
  return frameTimeSec(nearestFrame(minStart + clamped, fps), fps) - minStart;
}

export function computeTrimmedSegment(
  seg,
  edge,
  targetSec,
  {
    fps = 30,
    minDur = null,
    maxSourceDur = null,
    snapTargetsSec = [],
    snapThresholdSec = 0.25,
    bypassSnap = false,
  } = {}
) {
  const safeFps = Math.max(1, Number(fps) || 30);
  const frameSec = 1 / safeFps;
  const minDuration = Math.max(frameSec, Number(minDur) || frameSec * 3);
  const origStart = Math.max(0, Number(seg.start) || 0);
  const origDur = Math.max(minDuration, Number(seg.duration) || minDuration);
  const origEnd = origStart + origDur;
  const origOffset = Math.max(0, Number(seg.sourceOffset ?? seg.inPoint ?? 0) || 0);
  const speed = Math.max(0.1, Number(seg.speed) || 1);
  const hasBoundedSource =
    Number.isFinite(maxSourceDur) &&
    maxSourceDur > 0 &&
    (seg.type === "video" || seg.type === "audio" || seg.type === "voice");

  let candidate = Math.max(0, Number(targetSec) || 0);
  let snapLineSec = null;
  if (!bypassSnap && snapTargetsSec.length > 0 && snapThresholdSec > 0) {
    let best = snapThresholdSec;
    for (const t of snapTargetsSec) {
      const d = Math.abs(t - candidate);
      if (d < best) {
        best = d;
        candidate = t;
        snapLineSec = t;
      }
    }
  }
  candidate = frameTimeSec(nearestFrame(candidate, safeFps), safeFps);

  let start = origStart;
  let duration = origDur;
  let sourceOffset = origOffset;
  let hitMinLimit = false;
  let hitMaxLimit = false;

  if (edge === "left") {
    const earliestByOffset = hasBoundedSource ? Math.max(0, origStart - origOffset / speed) : 0;
    const latestAllowed = origEnd - minDuration;
    if (candidate <= earliestByOffset) {
      candidate = earliestByOffset;
      hitMinLimit = true;
    }
    if (candidate >= latestAllowed) {
      candidate = latestAllowed;
      hitMinLimit = true;
    }
    const shift = candidate - origStart;
    start = candidate;
    duration = Math.max(minDuration, origEnd - candidate);
    sourceOffset = Math.max(0, origOffset + shift * speed);
  } else {
    const earliestAllowed = origStart + minDuration;
    let latestBySource = Infinity;
    if (hasBoundedSource) {
      const remainingSource = Math.max(0, maxSourceDur - origOffset);
      latestBySource = origStart + remainingSource / speed;
    }
    if (candidate <= earliestAllowed) {
      candidate = earliestAllowed;
      hitMinLimit = true;
    }
    if (candidate >= latestBySource) {
      candidate = latestBySource;
      hitMaxLimit = true;
    }
    duration = Math.max(minDuration, candidate - origStart);
  }

  return {
    start: frameTimeSec(nearestFrame(start, safeFps), safeFps),
    duration: Math.max(minDuration, frameTimeSec(nearestFrame(duration, safeFps), safeFps)),
    sourceOffset: +Math.max(0, sourceOffset).toFixed(4),
    snapLineSec,
    hitMinLimit,
    hitMaxLimit,
  };
}
