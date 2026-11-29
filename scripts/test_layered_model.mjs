import assert from "node:assert/strict";
import {
  addSegmentWithLayerRule,
  computeSegmentDuration,
  createEffectSegment,
  createMediaSegment,
  createProjectV2,
  createTextSegment,
  evaluateKeyframeTrack,
  formatTimecodeFrames,
  frameToTime,
  getTracksForTimelineDisplay,
  getVisualTracksBottomToTop,
  moveSegmentBetweenTracks,
  removeSegments,
  reorderTrackLayer,
  recomputeTimeline,
  snapToFrame,
  timeToFrame,
  upsertKeyframe,
  validateProjectV2,
} from "../ui/src/editor/model.js";
import {
  extractLegacyStateFromLayered,
  migrateLegacyProjectToLayered,
} from "../ui/src/editor/migrate.js";
import { HistoryManager } from "../ui/src/editor/history.js";
import {
  EFFECT_DEFINITIONS,
  evaluateEffectVisual,
  getEffectDef,
  listEffectsByCategory,
} from "../ui/src/editor/effects/registry.js";

// 1. Frame snapping & timecode formatting (30fps)
assert.equal(timeToFrame(1.0, 30), 30);
assert.equal(frameToTime(45, 30), 1.5);
assert.equal(snapToFrame(1.004, 30), 1.0);
assert.equal(formatTimecodeFrames(61.5, 30), "01:01:15");
assert.equal(formatTimecodeFrames(0.999, 30), "00:01:00");

// 2. Adding 3 effects at the same playhead -> 3 distinct effect layers in ascending zIndex
let proj = createProjectV2({ id: "p_fx", name: "FX Test", fps: 30 });
const mainClip = createMediaSegment({
  id: "m1",
  type: "video",
  sourcePath: "D:/v.mp4",
  sourceDuration: 12,
  inPoint: 0,
  outPoint: 12,
});
proj = addSegmentWithLayerRule(proj, { ...mainClip, trackKind: "main" }).project;
// Place mainClip cleanly on main track directly
proj.timeline.tracks[0].segments.push(mainClip);
proj = recomputeTimeline(proj);

for (const [fxId, fxName] of [
  ["shake", "Rung"],
  ["glitch", "Glitch"],
  ["rgb-split", "RGB Split"],
]) {
  const res = addSegmentWithLayerRule(
    proj,
    createEffectSegment({ type: "effect", effectId: fxId, name: fxName, start: 2.0, duration: 3.0 })
  );
  proj = res.project;
}

const effectTracks = getVisualTracksBottomToTop(proj.timeline).filter((t) => t.kind === "effect");
assert.equal(effectTracks.length, 3);
assert.ok(effectTracks[0].zIndex < effectTracks[1].zIndex && effectTracks[1].zIndex < effectTracks[2].zIndex);

// 3. Alt+Drop into clipEffects appends on segment without adding another track
const trackCountBefore = proj.timeline.tracks.length;
const altRes = addSegmentWithLayerRule(
  proj,
  createEffectSegment({ type: "effect", effectId: "vignette", name: "Vignette" }),
  { forceClipEffectOnSegmentId: "m1" }
);
proj = altRes.project;
assert.equal(altRes.addedAsClipEffect, true);
assert.equal(proj.timeline.tracks.length, trackCountBefore);
assert.equal(proj.timeline.tracks[0].segments[0].clipEffects.length, 1);

// 4. Add text & reorder below/above, insert between tracks, and auto-prune empty track
const textRes = addSegmentWithLayerRule(
  proj,
  createTextSegment({ type: "text", start: 1.0, duration: 4.0, text: "Tiêu đề" })
);
proj = textRes.project;
const pipRes = addSegmentWithLayerRule(
  proj,
  createMediaSegment({ id: "pip1", type: "video", sourcePath: "D:/ov.mp4", sourceDuration: 5, start: 1.0, outPoint: 5 })
);
proj = pipRes.project;

// Put text below PIP overlay & verify zIndex flips
const txtTrack = proj.timeline.tracks.find((t) => t.kind === "text");
const pipTrackBefore = proj.timeline.tracks.find((t) => t.kind === "video");
assert.ok(txtTrack.zIndex > pipTrackBefore.zIndex);
proj = reorderTrackLayer(proj, txtTrack.id, "bottom");
const txtAfter = proj.timeline.tracks.find((t) => t.kind === "text");
const pipAfter = proj.timeline.tracks.find((t) => t.kind === "video");
assert.ok(txtAfter.zIndex < pipAfter.zIndex, "Text layer should now sit below PIP overlay");

// Move a segment between two existing layers -> creates new track inserted cleanly, prunes empty old track
const fx0SegId = effectTracks[0].segments[0].id;
const visualTracksBeforeMove = getTracksForTimelineDisplay(proj.timeline).filter((t) => t.kind !== "voice" && t.kind !== "audio").length;
proj = moveSegmentBetweenTracks(proj, fx0SegId, { insertNewTrackAtVisualIndex: 0, newStartSec: 4.0 });
const visualTracksAfterMove = getTracksForTimelineDisplay(proj.timeline).filter((t) => t.kind !== "voice" && t.kind !== "audio").length;
assert.equal(visualTracksAfterMove, visualTracksBeforeMove); // new track inserted + emptied old track auto-pruned

// Remove all effect segments -> all effect tracks auto-prune, MAIN TRACK stays
const allFxIds = proj.timeline.tracks
  .filter((t) => t.kind === "effect")
  .flatMap((t) => t.segments.map((s) => s.id));
proj = removeSegments(proj, allFxIds);
assert.equal(proj.timeline.tracks.filter((t) => t.kind === "effect").length, 0);
assert.equal(proj.timeline.tracks.filter((t) => t.kind === "main").length, 1);

// 5. Main track magnetic ripple & linkage with upper segments
let linkProj = createProjectV2({ id: "p_lnk", name: "Link Test", fps: 30 });
const cA = createMediaSegment({ id: "cA", type: "video", sourcePath: "D:/a.mp4", sourceDuration: 5, inPoint: 0, outPoint: 5 });
const cB = createMediaSegment({ id: "cB", type: "video", sourcePath: "D:/b.mp4", sourceDuration: 5, inPoint: 0, outPoint: 5 });
linkProj.timeline.tracks[0].segments.push(cA, cB);
linkProj = recomputeTimeline(linkProj);
assert.equal(linkProj.timeline.tracks[0].segments[1].start, 5);

linkProj = addSegmentWithLayerRule(
  linkProj,
  createTextSegment({ id: "tB", type: "text", start: 6.0, duration: 2.0, text: "Theo clip B" })
).project;
assert.equal(linkProj.timeline.tracks.find((t) => t.kind === "text").segments[0].linkedMainSegmentId, "cB");

// Deleting cA ripples cB from 5s -> 0s AND moves linked tB from 6s -> 1s!
linkProj = removeSegments(linkProj, ["cA"]);
assert.equal(linkProj.timeline.tracks[0].segments[0].id, "cB");
assert.equal(linkProj.timeline.tracks[0].segments[0].start, 0);
assert.equal(linkProj.timeline.tracks.find((t) => t.kind === "text").segments[0].start, 1);

// 6. Keyframes & 5 Easing Modes
let kf = upsertKeyframe([], 0, 10, "linear");
kf = upsertKeyframe(kf, 2, 110, "linear");
assert.equal(evaluateKeyframeTrack(kf, 1, 0), 60);

let kfHold = upsertKeyframe([], 0, 10, "hold");
kfHold = upsertKeyframe(kfHold, 2, 110, "hold");
assert.equal(evaluateKeyframeTrack(kfHold, 1.5, 0), 10);
assert.equal(evaluateKeyframeTrack(kfHold, 2.0, 0), 110);

let kfEaseIn = upsertKeyframe([], 0, 0, "easeIn");
kfEaseIn = upsertKeyframe(kfEaseIn, 2, 100, "linear");
assert.equal(evaluateKeyframeTrack(kfEaseIn, 1, 0), 25); // (0.5)^2 * 100

// 7. Speed calculation
const fastClip = createMediaSegment({ inPoint: 0, outPoint: 6, speed: 2 });
assert.equal(computeSegmentDuration(fastClip, 30), 3);

// 8. Legacy v1 <-> Layered v2 Migration roundtrip (including unlinked hide_sub / hide_voice & blur_shapes)
const legacyInput = {
  meta: {
    id: "proj_legacy_1",
    name: "Delta Force M4A1",
    video_path: "D:/raw.mp4",
    probe: { width: 1920, height: 1080, duration_sec: 20, has_audio: true },
    no_vocals_path: "D:/nv.wav",
    extra_audios: [{ id: "bgm_1", path: "D:/bgm.mp3", volume: 0.3, start_sec: 1.5, loop_track: true }],
    video_clips: [
      { id: "clip_1", source_path: "D:/raw.mp4", source_duration: 20, trim_start: 1, trim_end: 11, width: 1920, height: 1080, has_audio: true },
    ],
    blur_shapes: [
      { id: "b1", enabled: true, shape: "rounded", x_pct: 50, y_pct: 85, w_pct: 35, h_pct: 12, blur_strength: 20, tint_opacity: 0.25, start_sec: 2, end_sec: 6 },
    ],
  },
  segments: [
    { id: 1, start_sec: 0.5, end_sec: 2.0, original_text: "orig1", translated_text: "sub only", wav_path: null, hide_sub: false, hide_voice: true },
    { id: 2, start_sec: 3.0, end_sec: 5.0, original_text: "orig2", translated_text: "voice only", wav_path: "D:/line_0002.wav", applied_speedup: 1.15, hide_sub: true, hide_voice: false },
    { id: 3, start_sec: 6.0, end_sec: 8.0, original_text: "orig3", translated_text: "both", wav_path: "D:/line_0003.wav", applied_speedup: 1.0, hide_sub: false, hide_voice: false },
  ],
  hardsub: { enabled: true, bg_mode: "image", bg_image_path: "D:/banner.png", pos_x_pct: 50, pos_y_pct: 88, banner_x_pct: 50, banner_y_pct: 88, banner_scale_pct: 76, bg_opacity: 0.9 },
  logo: { enabled: true, image_path: "D:/logo.png", position: "top-right", scale_pct: 12, opacity: 0.95, start_sec: 0, end_sec: 0, x_pct: 88, y_pct: 10 },
};

const migrated = migrateLegacyProjectToLayered(legacyInput);
assert.equal(migrated.version, 2);
assert.equal(migrated.timeline.tracks.filter((t) => t.kind === "effect").length, 1);
assert.ok(migrated.timeline.tracks.some((t) => t.kind === "sticker" && t.name === "Banner Phụ Đề"));
assert.ok(migrated.timeline.tracks.some((t) => t.kind === "sticker" && t.name === "Logo Thương Hiệu"));
assert.ok(validateProjectV2(JSON.stringify(migrated)));
assert.equal(validateProjectV2("{bad"), null);

const roundtrip = extractLegacyStateFromLayered(migrated);
assert.equal(roundtrip.videoClips.length, 1);
assert.equal(roundtrip.videoClips[0].trim_start, 1);
assert.equal(roundtrip.segments.length, 3);
assert.equal(roundtrip.segments[0].hide_voice, true);
assert.equal(roundtrip.segments[0].hide_sub, false);
assert.equal(roundtrip.segments[1].hide_sub, true);
assert.equal(roundtrip.segments[1].hide_voice, false);
assert.equal(roundtrip.segments[2].hide_sub, false);
assert.equal(roundtrip.segments[2].hide_voice, false);
assert.equal(roundtrip.blurShapes.length, 1);
assert.equal(roundtrip.blurShapes[0].shape, "rounded");
assert.equal(roundtrip.extraAudios.length, 1);

// 9. HistoryManager >= 120 steps + continuous drag coalescing
const hist = new HistoryManager(120);
let stateNum = { count: 0 };
for (let i = 1; i <= 120; i++) {
  hist.record(stateNum, `Step ${i}`);
  stateNum = { count: i };
}
assert.equal(hist.canUndo(), true);
for (let i = 0; i < 120; i++) {
  const u = hist.undo(stateNum);
  assert.ok(u);
  stateNum = u.state;
}
assert.equal(stateNum.count, 0);
assert.equal(hist.canUndo(), false);
assert.equal(hist.canRedo(), true);
for (let i = 0; i < 120; i++) {
  const r = hist.redo(stateNum);
  stateNum = r.state;
}
assert.equal(stateNum.count, 120);

hist.clear();
let dragState = { x: 0 };
hist.beginTransaction(dragState, "Drag Trim");
for (let px = 1; px <= 50; px++) {
  dragState = { x: px };
}
assert.equal(hist.commitTransaction(dragState), true);
assert.equal(hist.past.length, 1); // 50 pointermoves coalesced into 1 single Undo step!

// 10. Plugin Effect Registry & Multi-Category Separate Layer Guarantee
for (const cat of ["effect", "filter", "adjust", "transition", "text", "sticker"]) {
  assert.ok(listEffectsByCategory(cat).length >= 2, `Expected >=2 items for ${cat}`);
}
assert.ok(EFFECT_DEFINITIONS.length >= 25);

const blurDef = getEffectDef("blur-region");
assert.ok(blurDef);
const blurEval = evaluateEffectVisual(
  createEffectSegment({ type: "effect", effectId: "blur-region", params: { ...blurDef.defaultParams, blur_strength: 22 }, intensity: 1 }),
  0.5,
);
assert.equal(blurEval.blurRegion.blur_strength, 22);

const adjEval = evaluateEffectVisual(
  createEffectSegment({ type: "adjust", effectId: "color-adjust", params: { brightness: 1.2, contrast: 1.1, saturation: 1.0, temperature: 10, vignette: 0.4 }, intensity: 1 }),
  0,
);
assert.ok(adjEval.cssFilter.includes("brightness(1.200)"));
assert.equal(adjEval.vignetteAmount, 0.4);

const shakeEval = evaluateEffectVisual(
  createEffectSegment({ type: "effect", effectId: "shake", params: { amp: 10, speed: 5 }, intensity: 1 }),
  0.05,
);
assert.ok(Math.abs(shakeEval.shakeX) > 1);

let fxProj = createProjectV2({ id: "p_cat", name: "Multi Cat" });
fxProj = addSegmentWithLayerRule(fxProj, createEffectSegment({ type: "filter", effectId: "cinematic", start: 0, duration: 5 })).project;
fxProj = addSegmentWithLayerRule(fxProj, createEffectSegment({ type: "adjust", effectId: "color-adjust", start: 0, duration: 5 })).project;
fxProj = addSegmentWithLayerRule(fxProj, createEffectSegment({ type: "effect", effectId: "glitch", start: 0, duration: 3 })).project;
assert.equal(fxProj.timeline.tracks.filter((t) => ["filter", "adjust", "effect"].includes(t.kind)).length, 3);

console.log("ALL_LAYERED_MODEL_TESTS_PASSED");
