// Live Multi-Layer Preview Compositor (CapCut NLE Architecture)
// Reads ordered tracks bottom-to-top from EditorStore and renders overlays, PIPs, text,
// stickers, adjustments, filters, effects, and transitions onto the player canvas.

import {
  evaluateKeyframeTrack,
  formatTimecodeFrames,
  getVisualTracksBottomToTop,
} from "./model.js";
import { evaluateEffectVisual, getEffectDef } from "./effects/registry.js";

function toAssetUrl(filePath) {
  if (!filePath) return "";
  if (filePath.startsWith("http://") || filePath.startsWith("https://") || filePath.startsWith("data:") || filePath.startsWith("blob:") || filePath.startsWith("asset://")) {
    return filePath;
  }
  try {
    const tauri = window.__TAURI__;
    if (tauri?.core?.convertFileSrc) {
      return tauri.core.convertFileSrc(filePath);
    }
  } catch (_) {}
  const norm = String(filePath).replace(/\\/g, "/");
  return `asset://localhost/${encodeURIComponent(norm).replace(/%2F/g, "/")}`;
}

export class LayeredCompositor {
  constructor(store, options = {}) {
    this.store = store;
    this.getPlayheadSec = options.getPlayheadSec || (() => {
      if (window.dubAppBridge?.getPlayheadSec) return window.dubAppBridge.getPlayheadSec();
      const v = document.getElementById("preview-video");
      return v ? (Number(v.currentTime) || 0) : 0;
    });
    this._stageEl = null;
    this._layerNodes = new Map(); // trackId -> HTMLElement
    this._pipVideos = new Map();  // segId -> HTMLVideoElement
    this._rafId = null;
    this._destroyed = false;
    this._lastTimecodeStr = "";
  }

  init() {
    this._stageEl = document.getElementById("layered-fx-stage");
    if (this._stageEl) {
      // Critical: no z-index on container so children interleave with #sub-preview-overlay & #blur-shapes-layer
      this._stageEl.style.zIndex = "auto";
    }

    this._unsubStore = this.store.subscribe(() => {
      this.renderFrame();
    });

    const videoEl = document.getElementById("preview-video");
    if (videoEl) {
      this._onTimeUpdate = () => this.renderFrame();
      this._onPlay = () => this._startRafLoop();
      this._onPause = () => {
        this._stopRafLoop();
        this.renderFrame();
      };
      this._onMeta = () => this._updateResolutionPill();

      videoEl.addEventListener("timeupdate", this._onTimeUpdate);
      videoEl.addEventListener("seeked", this._onTimeUpdate);
      videoEl.addEventListener("play", this._onPlay);
      videoEl.addEventListener("pause", this._onPause);
      videoEl.addEventListener("ended", this._onPause);
      videoEl.addEventListener("loadedmetadata", this._onMeta);
    }

    this._onCustomPlayhead = () => this.renderFrame();
    window.addEventListener("dub:playhead", this._onCustomPlayhead);

    this._updateResolutionPill();
    this.renderFrame();
  }

  destroy() {
    this._destroyed = true;
    this._stopRafLoop();
    if (this._unsubStore) this._unsubStore();
    window.removeEventListener("dub:playhead", this._onCustomPlayhead);
    const videoEl = document.getElementById("preview-video");
    if (videoEl && this._onTimeUpdate) {
      videoEl.removeEventListener("timeupdate", this._onTimeUpdate);
      videoEl.removeEventListener("seeked", this._onTimeUpdate);
      videoEl.removeEventListener("play", this._onPlay);
      videoEl.removeEventListener("pause", this._onPause);
      videoEl.removeEventListener("ended", this._onPause);
      videoEl.removeEventListener("loadedmetadata", this._onMeta);
    }
  }

  _startRafLoop() {
    if (this._rafId !== null) return;
    const tick = () => {
      if (this._destroyed) return;
      this.renderFrame();
      const videoEl = document.getElementById("preview-video");
      if (videoEl && !videoEl.paused && !videoEl.ended) {
        this._rafId = requestAnimationFrame(tick);
      } else {
        this._rafId = null;
      }
    };
    this._rafId = requestAnimationFrame(tick);
  }

  _stopRafLoop() {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  _updateResolutionPill() {
    const pill = document.getElementById("preview-res-pill");
    const detRes = document.getElementById("det-res");
    const detFps = document.getElementById("det-fps");
    const tl = this.store.project?.timeline;
    const videoEl = document.getElementById("preview-video");
    const vw = videoEl?.videoWidth || tl?.width || 1920;
    const vh = videoEl?.videoHeight || tl?.height || 1080;
    const fps = tl?.fps || 30;
    if (pill) {
      const label = vh >= 2160 ? "4K" : vh >= 1080 ? "1080p" : vh >= 720 ? "720p" : `${vw}×${vh}`;
      pill.textContent = label;
    }
    if (detRes) detRes.textContent = `${vw} × ${vh}`;
    if (detFps) detFps.textContent = `${fps.toFixed(2)}fps`;
  }

  _updateTimecode(playheadSec) {
    const el = document.getElementById("transport-timecode");
    if (!el) return;
    const tl = this.store.project?.timeline;
    const fps = tl?.fps || 30;
    const videoEl = document.getElementById("preview-video");
    const total = Math.max(tl?.duration || 0, Number.isFinite(videoEl?.duration) ? videoEl.duration : 0);
    const nextStr = `${formatTimecodeFrames(playheadSec, fps)} / ${formatTimecodeFrames(total, fps)}`;
    if (nextStr !== this._lastTimecodeStr) {
      this._lastTimecodeStr = nextStr;
      el.textContent = nextStr;
    }
  }

  renderFrame() {
    if (this._destroyed) return;
    if (!this._stageEl) {
      this._stageEl = document.getElementById("layered-fx-stage");
    }
    const project = this.store.project;
    if (!project || !project.timeline) return;

    const t = Math.max(0, Number(this.getPlayheadSec()) || 0);
    this._updateTimecode(t);

    const visualTracks = getVisualTracksBottomToTop(project.timeline);
    const videoEl = document.getElementById("preview-video");

    // 1. Find Main track & accumulate motion/main-only transforms
    const mainTrack = visualTracks.find((tr) => tr.kind === "main");
    let mainClip = null;
    if (mainTrack && !mainTrack.hidden) {
      mainClip = mainTrack.segments.find((s) => t >= s.start && t < s.start + s.duration) || null;
    }

    let mainShakeX = 0;
    let mainShakeY = 0;
    let mainScale = 1;
    let mainOpacity = mainTrack?.hidden ? 0 : 1;
    const mainFilters = [];

    if (mainClip) {
      const localSec = Math.max(0, t - mainClip.start);
      const tr = mainClip.transform || {};
      const kfOpacity = evaluateKeyframeTrack(mainClip.keyframes?.opacity, localSec, tr.opacity ?? 1);
      const kfScale = evaluateKeyframeTrack(mainClip.keyframes?.scale, localSec, tr.scale ?? 1);
      mainOpacity *= kfOpacity;
      mainScale *= kfScale;

      // Attached clipEffects[] on main clip (if user Alt+Dropped an effect on clip)
      if (Array.isArray(mainClip.clipEffects)) {
        for (const ce of mainClip.clipEffects) {
          const ev = evaluateEffectVisual(ce, localSec);
          if (ev.cssFilter) mainFilters.push(ev.cssFilter);
          mainShakeX += ev.shakeX;
          mainShakeY += ev.shakeY;
          mainScale *= ev.zoomScale;
        }
      }

      // Check transitionOut approaching end of mainClip
      if (mainClip.transitionOut && mainClip.transitionOut.duration > 0) {
        const remaining = mainClip.start + mainClip.duration - t;
        const td = mainClip.transitionOut.duration;
        if (remaining >= 0 && remaining <= td) {
          const prog = 1 - remaining / td; // 0 -> 1
          const tid = mainClip.transitionOut.id;
          if (tid === "dissolve" || tid === "fade-black") {
            mainOpacity *= Math.max(0, 1 - prog);
          } else if (tid === "zoom-in") {
            mainScale *= 1 + prog * 0.25;
            mainOpacity *= Math.max(0, 1 - prog * 0.65);
          } else if (tid === "slide-left") {
            mainShakeX -= prog * 180;
          } else if (tid === "slide-right") {
            mainShakeX += prog * 180;
          } else if (tid === "blur-trans") {
            mainFilters.push(`blur(${(prog * 14).toFixed(1)}px)`);
          }
        }
      }
    }

    // Check active motion effects stacked above main (applyTo !== "none")
    for (const track of visualTracks) {
      if (track.hidden) continue;
      if (track.kind !== "effect" && track.kind !== "filter" && track.kind !== "adjust") continue;
      const seg = track.segments.find((s) => t >= s.start && t < s.start + s.duration);
      if (!seg) continue;
      const localSec = Math.max(0, t - seg.start);
      const ev = evaluateEffectVisual(seg, localSec);
      if (seg.applyTo === "main") {
        if (ev.cssFilter) mainFilters.push(ev.cssFilter);
      }
      if (ev.shakeX || ev.shakeY || ev.zoomScale !== 1) {
        mainShakeX += ev.shakeX;
        mainShakeY += ev.shakeY;
        mainScale *= ev.zoomScale;
      }
      if (ev.rgbOffset > 0) {
        mainFilters.push(`drop-shadow(${ev.rgbOffset}px 0 0 rgba(255,40,80,0.55)) drop-shadow(-${ev.rgbOffset}px 0 0 rgba(0,225,220,0.55))`);
      }
    }

    if (videoEl) {
      videoEl.style.opacity = String(Math.max(0, Math.min(1, mainOpacity)));
      videoEl.style.filter = mainFilters.length ? mainFilters.join(" ") : "";
      const hasTransform = Math.abs(mainShakeX) > 0.1 || Math.abs(mainShakeY) > 0.1 || Math.abs(mainScale - 1) > 0.002;
      videoEl.style.transform = hasTransform
        ? `translate(${mainShakeX.toFixed(1)}px, ${mainShakeY.toFixed(1)}px) scale(${mainScale.toFixed(3)})`
        : "";
    }

    // 2. Sync dynamic z-index & visibility of subtitle & banner layers
    const subTrack = visualTracks.find((tr) => tr.kind === "subtitle");
    const subZ = subTrack ? Math.max(20, subTrack.zIndex * 10 + 4) : 24;
    const subOverlayEl = document.getElementById("sub-preview-overlay");
    const bannerImg = document.getElementById("sub-banner-preview-img");
    const logoImg = document.getElementById("logo-preview-img");
    if (subOverlayEl) {
      subOverlayEl.style.zIndex = String(subZ);
      if (subTrack?.hidden) subOverlayEl.style.visibility = "hidden";
      else subOverlayEl.style.visibility = "";
    }
    if (bannerImg) bannerImg.style.zIndex = String(subZ - 1);
    if (logoImg) logoImg.style.zIndex = String(subZ + 2);

    if (!this._stageEl) return;

    // 3. Reconcile visual tracks into #layered-fx-stage
    const activeTrackIds = new Set();
    for (const track of visualTracks) {
      if (track.kind === "main" || track.kind === "subtitle") continue;
      if (track.hidden) continue;

      const activeSeg = track.segments.find((s) => t >= s.start && t < s.start + s.duration);
      if (!activeSeg) continue;

      activeTrackIds.add(track.id);
      const layerEl = this._ensureLayerEl(track);
      layerEl.style.zIndex = String(Math.max(2, track.zIndex * 10));
      this._renderTrackSegmentIntoLayer(layerEl, track, activeSeg, t);
    }

    // Remove stale layer DOM nodes
    for (const [trackId, el] of this._layerNodes.entries()) {
      if (!activeTrackIds.has(trackId)) {
        el.remove();
        this._layerNodes.delete(trackId);
      }
    }

    // Pause inactive PIP videos
    for (const [segId, vid] of this._pipVideos.entries()) {
      let stillActive = false;
      for (const track of visualTracks) {
        if (track.hidden || track.kind !== "video") continue;
        if (track.segments.some((s) => s.id === segId && t >= s.start && t < s.start + s.duration)) {
          stillActive = true;
          break;
        }
      }
      if (!stillActive && !vid.paused) {
        vid.pause();
      }
    }
  }

  _ensureLayerEl(track) {
    let el = this._layerNodes.get(track.id);
    if (!el) {
      el = document.createElement("div");
      el.className = "nle-comp-layer";
      el.dataset.trackId = track.id;
      el.dataset.kind = track.kind;
      el.style.position = "absolute";
      el.style.inset = "0";
      el.style.pointerEvents = "none";
      el.style.overflow = "hidden";
      this._stageEl.appendChild(el);
      this._layerNodes.set(track.id, el);
    }
    return el;
  }

  _renderTrackSegmentIntoLayer(layerEl, track, seg, playheadSec) {
    const localSec = Math.max(0, playheadSec - seg.start);
    const kind = track.kind;

    // Reset layer-level filter visuals unless reused carefully
    layerEl.style.backdropFilter = "";
    layerEl.style.webkitBackdropFilter = "";
    layerEl.style.background = "transparent";
    layerEl.style.boxShadow = "none";
    layerEl.style.mixBlendMode = "normal";

    if (kind === "effect" || kind === "filter" || kind === "adjust") {
      if (seg.applyTo === "main") {
        // Applied directly onto #preview-video above; clear backdrop
        layerEl.replaceChildren();
        return;
      }

      const ev = evaluateEffectVisual(seg, localSec);

      // Special case: blur-region box (skip if legacy DOM element already renders it to prevent double-blur)
      if (seg.effectId === "blur-region" && ev.blurRegion) {
        if (seg.extra?.legacyBlurId) {
          const legacyBox = document.querySelector(`#blur-shapes-layer .blur-shape-item[data-blur-id="${seg.extra.legacyBlurId}"]`);
          if (legacyBox) {
            layerEl.replaceChildren();
            return;
          }
        }
        this._renderBlurRegionBox(layerEl, seg, ev.blurRegion);
        return;
      }

      layerEl.replaceChildren();

      if (ev.cssFilter) {
        layerEl.style.backdropFilter = ev.cssFilter;
        layerEl.style.webkitBackdropFilter = ev.cssFilter;
      }
      if (ev.mosaicSize > 0) {
        const px = Math.max(2, Math.round(ev.mosaicSize * 0.45));
        layerEl.style.backdropFilter = `blur(${px}px)`;
        layerEl.style.webkitBackdropFilter = `blur(${px}px)`;
        layerEl.style.backgroundImage = `linear-gradient(to right, rgba(255,255,255,0.03) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.03) 1px, transparent 1px)`;
        layerEl.style.backgroundSize = `${Math.round(ev.mosaicSize)}px ${Math.round(ev.mosaicSize)}px`;
      }
      if (ev.tintBg) {
        layerEl.style.background = ev.tintBg;
      }
      if (ev.vignetteAmount > 0) {
        const a = Math.min(0.95, ev.vignetteAmount);
        layerEl.style.background = `radial-gradient(circle, transparent 42%, rgba(0,0,0,${a.toFixed(2)}) 100%)`;
      }
      if (ev.flashOpacity > 0) {
        layerEl.style.background = `rgba(255, 255, 255, ${ev.flashOpacity.toFixed(3)})`;
      }
      return;
    }

    if (kind === "text") {
      this._renderTextOverlay(layerEl, seg, localSec);
      return;
    }

    if (kind === "sticker") {
      this._renderStickerOverlay(layerEl, seg, localSec);
      return;
    }

    if (kind === "video") {
      this._renderPipVideoOverlay(layerEl, seg, localSec);
      return;
    }
  }

  _renderBlurRegionBox(layerEl, seg, br) {
    let box = layerEl.firstElementChild;
    if (!box || box.dataset.segId !== seg.id) {
      layerEl.replaceChildren();
      box = document.createElement("div");
      box.dataset.segId = seg.id;
      box.className = "comp-blur-region";
      box.style.position = "absolute";
      box.style.transform = "translate(-50%, -50%)";
      box.style.pointerEvents = "auto";
      box.style.cursor = "move";
      this._attachDraggableCanvasTransform(box, seg, true);
      layerEl.appendChild(box);
    }
    const radius = br.shape === "ellipse" ? "50%" : br.shape === "pill" ? "999px" : "8px";
    box.style.left = `${br.x_pct}%`;
    box.style.top = `${br.y_pct}%`;
    box.style.width = `${br.w_pct}%`;
    box.style.height = `${br.h_pct}%`;
    box.style.borderRadius = radius;
    box.style.backdropFilter = `blur(${br.blur_strength}px)`;
    box.style.webkitBackdropFilter = `blur(${br.blur_strength}px)`;
    box.style.backgroundColor = `rgba(9, 10, 15, ${br.tint_opacity})`;
    const isSel = this.store.selectedSegmentIds.has(seg.id);
    box.style.outline = isSel ? "1.5px solid #00B8B0" : "1px dashed rgba(201,169,110,0.35)";
  }

  _renderTextOverlay(layerEl, seg, localSec) {
    let box = layerEl.firstElementChild;
    if (!box || box.dataset.segId !== seg.id) {
      layerEl.replaceChildren();
      box = document.createElement("div");
      box.dataset.segId = seg.id;
      box.className = "comp-text-item";
      box.style.position = "absolute";
      box.style.transformOrigin = "center center";
      box.style.pointerEvents = "auto";
      box.style.cursor = "move";
      box.style.whiteSpace = "pre-wrap";
      box.style.textAlign = "center";
      box.style.userSelect = "none";
      this._attachDraggableCanvasTransform(box, seg, false);
      layerEl.appendChild(box);
    }

    const tr = seg.transform || {};
    const x = evaluateKeyframeTrack(seg.keyframes?.x, localSec, tr.x ?? 50);
    const y = evaluateKeyframeTrack(seg.keyframes?.y, localSec, tr.y ?? 28);
    const scale = evaluateKeyframeTrack(seg.keyframes?.scale, localSec, tr.scale ?? 1);
    const rot = evaluateKeyframeTrack(seg.keyframes?.rotation, localSec, tr.rotation ?? 0);
    const op = evaluateKeyframeTrack(seg.keyframes?.opacity, localSec, tr.opacity ?? 1);

    const st = seg.style || {};
    const stageH = layerEl.clientHeight || 540;
    const scaledPx = Math.max(12, Math.round((Number(st.fontSize || 42) / 1080) * stageH));

    box.textContent = seg.text || "";
    box.style.left = `${x}%`;
    box.style.top = `${y}%`;
    box.style.transform = `translate(-50%, -50%) scale(${scale}) rotate(${rot}deg)`;
    box.style.opacity = String(op);
    box.style.fontFamily = `"${st.fontFamily || "Segoe UI"}", sans-serif`;
    box.style.fontSize = `${scaledPx}px`;
    box.style.fontWeight = String(st.fontWeight || 700);
    box.style.color = st.color || "#FFFFFF";
    box.style.background = st.bgColor || "transparent";
    box.style.padding = st.padding || "3px 10px";
    box.style.borderRadius = st.radius || "6px";
    box.style.letterSpacing = `${st.letterSpacing || 0}px`;
    const sc = st.strokeColor && st.strokeColor !== "transparent" ? st.strokeColor : "#000000";
    box.style.textShadow = st.strokeColor === "transparent" ? "none" : `0 2px 6px ${sc}, 1px 1px 0 ${sc}, -1px -1px 0 ${sc}`;
    box.style.outline = this.store.selectedSegmentIds.has(seg.id) ? "1.5px solid #C9A96E" : "none";
  }

  _renderStickerOverlay(layerEl, seg, localSec) {
    let box = layerEl.firstElementChild;
    if (!box || box.dataset.segId !== seg.id) {
      layerEl.replaceChildren();
      box = document.createElement("div");
      box.dataset.segId = seg.id;
      box.className = "comp-sticker-item";
      box.style.position = "absolute";
      box.style.pointerEvents = "auto";
      box.style.cursor = "move";
      box.style.userSelect = "none";
      this._attachDraggableCanvasTransform(box, seg, false);
      layerEl.appendChild(box);
    }

    const def = seg.effectId ? getEffectDef(seg.effectId) : null;
    const emoji = seg.extra?.emoji || def?.defaultParams?.emoji || "";
    if (seg.sourcePath) {
      let img = box.querySelector("img");
      if (!img) {
        box.replaceChildren();
        img = document.createElement("img");
        img.draggable = false;
        img.style.maxWidth = "140px";
        img.style.maxHeight = "140px";
        img.style.display = "block";
        box.appendChild(img);
      }
      const url = toAssetUrl(seg.sourcePath);
      if (img.getAttribute("src") !== url) img.src = url;
    } else {
      box.textContent = emoji || "✨";
      box.style.fontSize = "56px";
      box.style.lineHeight = "1";
      box.style.filter = "drop-shadow(0 4px 10px rgba(0,0,0,0.65))";
    }

    const tr = seg.transform || {};
    const x = evaluateKeyframeTrack(seg.keyframes?.x, localSec, tr.x ?? 50);
    const y = evaluateKeyframeTrack(seg.keyframes?.y, localSec, tr.y ?? 50);
    const scale = evaluateKeyframeTrack(seg.keyframes?.scale, localSec, tr.scale ?? 1);
    const rot = evaluateKeyframeTrack(seg.keyframes?.rotation, localSec, tr.rotation ?? 0);
    const op = evaluateKeyframeTrack(seg.keyframes?.opacity, localSec, tr.opacity ?? 1);

    box.style.left = `${x}%`;
    box.style.top = `${y}%`;
    box.style.transform = `translate(-50%, -50%) scale(${scale}) rotate(${rot}deg)`;
    box.style.opacity = String(op);
    box.style.outline = this.store.selectedSegmentIds.has(seg.id) ? "1.5px solid #C9A96E" : "none";
  }

  _renderPipVideoOverlay(layerEl, seg, localSec) {
    let wrap = layerEl.firstElementChild;
    if (!wrap || wrap.dataset.segId !== seg.id) {
      layerEl.replaceChildren();
      wrap = document.createElement("div");
      wrap.dataset.segId = seg.id;
      wrap.className = "comp-pip-item";
      wrap.style.position = "absolute";
      wrap.style.width = "34%";
      wrap.style.aspectRatio = "16 / 9";
      wrap.style.borderRadius = "6px";
      wrap.style.overflow = "hidden";
      wrap.style.pointerEvents = "auto";
      wrap.style.cursor = "move";
      wrap.style.boxShadow = "0 8px 24px rgba(0,0,0,0.55)";

      const isImage = /\.(png|jpe?g|webp|gif|bmp)$/i.test(seg.sourcePath || "");
      if (isImage) {
        const img = document.createElement("img");
        img.src = toAssetUrl(seg.sourcePath);
        img.draggable = false;
        img.style.width = "100%";
        img.style.height = "100%";
        img.style.objectFit = "cover";
        wrap.appendChild(img);
      } else {
        let vid = this._pipVideos.get(seg.id);
        if (!vid) {
          vid = document.createElement("video");
          vid.src = toAssetUrl(seg.sourcePath);
          vid.muted = (seg.volume ?? 1) === 0;
          vid.playsInline = true;
          vid.preload = "auto";
          vid.style.width = "100%";
          vid.style.height = "100%";
          vid.style.objectFit = "cover";
          this._pipVideos.set(seg.id, vid);
        }
        wrap.appendChild(vid);
      }
      this._attachDraggableCanvasTransform(wrap, seg, false);
      layerEl.appendChild(wrap);
    }

    const vid = this._pipVideos.get(seg.id);
    if (vid && seg.sourcePath) {
      const targetSrcTime = Math.max(0, Number(seg.inPoint || 0) + localSec * Number(seg.speed || 1));
      if (Math.abs((vid.currentTime || 0) - targetSrcTime) > 0.25 && vid.readyState >= 1) {
        vid.currentTime = targetSrcTime;
      }
      const mainVid = document.getElementById("preview-video");
      const mainPlaying = mainVid && !mainVid.paused && !mainVid.ended;
      if (mainPlaying && vid.paused) vid.play().catch(() => {});
      else if (!mainPlaying && !vid.paused) vid.pause();
    }

    const tr = seg.transform || {};
    const x = evaluateKeyframeTrack(seg.keyframes?.x, localSec, tr.x ?? 72);
    const y = evaluateKeyframeTrack(seg.keyframes?.y, localSec, tr.y ?? 26);
    const scale = evaluateKeyframeTrack(seg.keyframes?.scale, localSec, tr.scale ?? 1);
    const rot = evaluateKeyframeTrack(seg.keyframes?.rotation, localSec, tr.rotation ?? 0);
    const op = evaluateKeyframeTrack(seg.keyframes?.opacity, localSec, tr.opacity ?? 1);

    wrap.style.left = `${x}%`;
    wrap.style.top = `${y}%`;
    wrap.style.transform = `translate(-50%, -50%) scale(${scale}) rotate(${rot}deg)`;
    wrap.style.opacity = String(op);
    wrap.style.outline = this.store.selectedSegmentIds.has(seg.id) ? "2px solid #00B8B0" : "1px solid rgba(255,255,255,0.18)";
  }

  _attachDraggableCanvasTransform(el, seg, isBlurParams) {
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      this.store.selectSegment(seg.id, false);
      const canvas = document.getElementById("video-canvas-overlay");
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const startClientX = ev.clientX;
      const startClientY = ev.clientY;
      const liveSeg = this._findSeg(seg.id) || seg;
      const initX = isBlurParams ? Number(liveSeg.params?.x_pct ?? 50) : Number(liveSeg.transform?.x ?? 50);
      const initY = isBlurParams ? Number(liveSeg.params?.y_pct ?? 50) : Number(liveSeg.transform?.y ?? 50);
      let began = false;

      el.setPointerCapture(ev.pointerId);
      const onMove = (me) => {
        const dxPct = ((me.clientX - startClientX) / rect.width) * 100;
        const dyPct = ((me.clientY - startClientY) / rect.height) * 100;
        if (!began && (Math.abs(dxPct) > 0.2 || Math.abs(dyPct) > 0.2)) {
          this.store.beginDrag("Di chuyển trên khung hình");
          began = true;
        }
        if (!began) return;
        const nx = Math.round(Math.max(2, Math.min(98, initX + dxPct)) * 10) / 10;
        const ny = Math.round(Math.max(2, Math.min(98, initY + dyPct)) * 10) / 10;
        this.store.updateDrag((draft) => {
          for (const tr of draft.timeline.tracks) {
            const s = tr.segments.find((x) => x.id === seg.id);
            if (s) {
              if (isBlurParams) {
                s.params = { ...(s.params || {}), x_pct: nx, y_pct: ny };
              } else {
                s.transform = { ...(s.transform || {}), x: nx, y: ny };
              }
              break;
            }
          }
        });
      };
      const onUp = () => {
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
        if (began) this.store.endDrag();
      };
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
    });
  }

  _findSeg(segId) {
    for (const tr of this.store.project?.timeline?.tracks || []) {
      const s = tr.segments.find((x) => x.id === segId);
      if (s) return s;
    }
    return null;
  }
}
