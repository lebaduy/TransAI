// =============================================================================
// AbsentMotion Canvas Timeline & Edit Engine for CKH Studio
// Ported from AbsentMotion (Am.kt, Timeline.kt, DeskTimelineRuler.kt)
// =============================================================================

import {
  AM_PALETTE,
  collectSnapTargetsSec,
  clampGroupMoveDelta,
  computeTrimmedSegment,
  deskRulerLabel,
  deskRulerSteps,
  frameTimeSec,
  nearestFrame,
  snapMoveTarget,
  timecode,
  timeToX,
  xToTime,
} from "./amTimelineMath.js";
import {
  cloneProject,
  createTrack,
  getTracksForTimelineDisplay,
  moveSegmentBetweenTracks,
  pruneEmptyTracks,
  recomputeTimeline,
  removeSegments,
  reorderTrackLayer,
  snapToFrame,
} from "./model.js";

const RULER_H = 32;
const ROW_GAP = 4;
const ROW_PAD_V = 4;
const HEADER_PAD_X = 8;
const DEFAULT_HEADER_W = 176;
const MIN_HEADER_W = 128;
const MAX_HEADER_W = 280;
const SPLITTER_W = 5;
const TRIM_GRIP_W = 9;
const SCROLLBAR_THICK = 7;
const MIN_PX_PER_SEC = 4;
const MAX_PX_PER_SEC = 480;

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arcTo(x + w, y, x + w, y + rad, rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
  ctx.lineTo(x + rad, y + h);
  ctx.arcTo(x, y + h, x, y + h - rad, rad);
  ctx.lineTo(x, y + rad);
  ctx.arcTo(x, y, x + rad, y, rad);
  ctx.closePath();
}

function segmentColors(track, seg) {
  const kind = track?.kind || seg?.type || "effect";
  if (kind === "main" || seg?.type === "video") {
    return {
      fill: AM_PALETTE.mainBar,
      stripe: AM_PALETTE.mainBarStripe,
      accent: AM_PALETTE.cool,
      text: AM_PALETTE.onDark,
    };
  }
  if (kind === "subtitle" || kind === "text" || seg?.type === "subtitle" || seg?.type === "text") {
    return {
      fill: AM_PALETTE.textBar,
      stripe: AM_PALETTE.textBarStripe,
      accent: AM_PALETTE.gold,
      text: AM_PALETTE.onBar,
    };
  }
  if (kind === "voice" || kind === "audio" || seg?.type === "voice" || seg?.type === "audio") {
    return {
      fill: AM_PALETTE.audioBar,
      stripe: "#5C4BB3",
      accent: AM_PALETTE.audioWave,
      text: AM_PALETTE.onAudioBar,
    };
  }
  if (kind === "sticker" || kind === "image" || seg?.type === "sticker" || seg?.type === "image") {
    return {
      fill: AM_PALETTE.layerBar,
      stripe: AM_PALETTE.layerBarStripe,
      accent: "#9AE2D1",
      text: AM_PALETTE.onBar,
    };
  }
  return {
    fill: AM_PALETTE.effectBar,
    stripe: AM_PALETTE.effectBarStripe,
    accent: AM_PALETTE.cool,
    text: AM_PALETTE.onDark,
  };
}

function rowHeightForTrack(track) {
  if (!track) return 42;
  if (track.kind === "main") return 50;
  if (track.kind === "voice" || track.kind === "audio") return 44;
  return 40;
}

function segmentDisplayTitle(track, seg) {
  if (!seg) return "";
  if (track?.kind === "main" || seg.type === "video") {
    const base = (seg.sourcePath || seg.name || "Main Video").split(/[/\\]/).pop();
    return base || seg.name || "Clip";
  }
  if (track?.kind === "subtitle" || seg.type === "subtitle" || seg.type === "text") {
    const idPrefix = seg.legacySegId != null ? `#${seg.legacySegId} ` : "";
    const txt = (seg.translatedText || seg.text || seg.originalText || "").trim() || "(Trống)";
    return `${idPrefix}${txt}`;
  }
  if (track?.kind === "voice" || seg.type === "voice") {
    const idPrefix = seg.legacySegId != null ? `#${seg.legacySegId} ` : "";
    const spd = seg.appliedSpeedup && Math.abs(seg.appliedSpeedup - 1) > 0.03 ? ` (${Number(seg.appliedSpeedup).toFixed(2)}x)` : "";
    const spk = seg.speaker ? `[${seg.speaker}] ` : "";
    const txt = (seg.translatedText || seg.text || "").trim();
    return `${idPrefix}${spk}${txt || (seg.sourcePath ? seg.sourcePath.split(/[/\\]/).pop() : "Voice")}${spd}`;
  }
  if (track?.kind === "audio" || seg.type === "audio") {
    const base = (seg.sourcePath || seg.name || "Audio").split(/[/\\]/).pop();
    return base;
  }
  return seg.name || seg.effectId || "Layer";
}

function toImgSrc(raw) {
  if (!raw || typeof raw !== "string") return "";
  if (raw.startsWith("data:") || raw.startsWith("http") || raw.startsWith("asset:") || raw.startsWith("blob:")) {
    return raw;
  }
  return window.__TAURI__?.core?.convertFileSrc?.(raw) || raw;
}

export class LayeredTimeline {
  constructor(store) {
    this.store = store;

    // Host DOM refs
    this._hostEl = document.getElementById("layered-tl-viewport");
    this._canvas = document.getElementById("am-timeline-canvas");
    this._ctx = this._canvas ? this._canvas.getContext("2d") : null;
    this._timingStripEl = document.getElementById("am-timing-strip");
    this._renameInputEl = document.getElementById("am-tl-rename-input");
    this._lockMenuEl = document.getElementById("am-lock-menu");
    this._layerCountEl = document.getElementById("nle-layer-count");
    this._ctxMenuEl = null;

    // View & layout state
    this.headerWidth = DEFAULT_HEADER_W;
    this.pxPerSec = 22;
    this.scrollX = 0;
    this.scrollY = 0;
    this.playheadSec = 0;
    this.snapEnabled = true;

    // Transient interaction state
    this._dragState = null;
    this._hoverInfo = null;
    this._snapLineSec = null;
    this._marqueeRect = null;
    this._dropLineSec = null;
    this._liftState = null; // { trackId, startY, currentY, targetIdx }
    this._clipboard = []; // [{ trackKind, seg }]
    this._renamingTrackId = null;
    this._lockMenuTrackId = null;
    this._rafPending = false;

    // Layout geometry caches rebuilt on each draw
    this._layout = {
      width: 0,
      height: 0,
      contentW: 0,
      contentH: 0,
      maxScrollX: 0,
      maxScrollY: 0,
      rows: [], // { track, y, h, visualIndex }
      segRects: [], // { track, seg, x, y, w, h, leftGripX, rightGripX }
      headerHits: [], // { track, rowRect, lockRect, eyeRect, labelRect, liftRect, visualIndex }
      hBarRect: null,
      vBarRect: null,
    };

    // Media caches (async IPC)
    this._filmstripCache = new Map(); // videoPath -> { state, imgs: HTMLImageElement[] }
    this._waveCache = new Map(); // wavPath -> { state, bins: number[] }
    this._waveQueue = [];
    this._waveActive = 0;

    this._onPlayheadEvent = (e) => {
      const sec = Number(e.detail?.sec);
      if (!Number.isFinite(sec)) return;
      this.playheadSec = Math.max(0, sec);
      if (e.detail?.playing) {
        this._ensurePlayheadVisible();
      }
      this._requestDraw();
    };

    this._onZoomEvent = (e) => {
      const pct = Number(e.detail?.zoomPct);
      if (Number.isFinite(pct) && pct > 0) {
        this._applyZoomPct(pct, { fromExternal: true });
      }
    };

    this._init();
  }

  init() {
    // Constructor already binds events and schedules initial draw; keep idempotent for initEditorUI.js
    if (!this._booted) {
      this._init();
    } else {
      this._requestDraw();
    }
  }

  _init() {
    if (this._booted) return;
    this._booted = true;
    if (!this._hostEl || !this._canvas || !this._ctx) return;

    this._bindToolbar();
    this._bindCanvasEvents();
    this._bindInlineRename();
    this._bindLockMenu();
    this._bindKeyboard();

    this.store.subscribe((_proj, meta) => {
      this._syncToolbarFlags();
      if (meta?.reason === "selection" || meta?.reason === "hydrate" || meta?.reason === "history") {
        this._updateSelectionPillAndButtons();
      }
      this._requestDraw();
    });

    window.addEventListener("dub:playhead", this._onPlayheadEvent);
    window.addEventListener("dub:zoom", this._onZoomEvent);

    this._resizeObserver = new ResizeObserver(() => {
      this._resizeCanvas();
      this._requestDraw();
    });
    this._resizeObserver.observe(this._hostEl);

    this._resizeCanvas();
    this._syncToolbarFlags();
    this._requestDraw();
  }

  destroy() {
    window.removeEventListener("dub:playhead", this._onPlayheadEvent);
    window.removeEventListener("dub:zoom", this._onZoomEvent);
    this._resizeObserver?.disconnect();
    this._hideContextMenu();
  }

  getPxPerSec() {
    return this.pxPerSec;
  }

  timeAtClientX(clientX) {
    if (!this._canvas) return 0;
    const rect = this._canvas.getBoundingClientRect();
    const lx = clientX - rect.left - this.headerWidth;
    return xToTime(lx, this.pxPerSec, this.scrollX);
  }

  segmentIdAtClientPoint(clientX, clientY) {
    if (!this._canvas) return null;
    const rect = this._canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const hit = this._hitTestSegment(x, y);
    return hit ? hit.seg.id : null;
  }

  setZoom(pct, { anchorClientX = null, fromExternal = false } = {}) {
    this._applyZoomPct(pct, { anchorClientX, fromExternal });
  }

  zoomToFit() {
    const laneW = Math.max(120, (this._layout.width || this._hostEl?.clientWidth || 800) - this.headerWidth - 28);
    const total = this._projectTotalDuration();
    const targetPps = Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, laneW / Math.max(1, total)));
    this.scrollX = 0;
    const pct = Math.round((targetPps / 22) * 100);
    this._applyZoomPct(pct, { keepScrollZero: true });
  }

  render() {
    this._requestDraw();
  }

  _applyZoomPct(pct, { anchorClientX = null, fromExternal = false, keepScrollZero = false } = {}) {
    const clampedPct = Math.max(20, Math.min(1800, Math.round(pct)));
    const nextPps = Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, 22 * (clampedPct / 100)));
    const oldPps = this.pxPerSec || 22;

    if (!keepScrollZero && this._canvas) {
      const rect = this._canvas.getBoundingClientRect();
      const laneW = Math.max(1, rect.width - this.headerWidth);
      const localX =
        anchorClientX != null
          ? Math.max(0, Math.min(laneW, anchorClientX - rect.left - this.headerWidth))
          : Math.max(0, Math.min(laneW, timeToX(this.playheadSec, oldPps, this.scrollX)));
      const anchorSec = xToTime(localX, oldPps, this.scrollX);
      this.pxPerSec = nextPps;
      this.scrollX = Math.max(0, anchorSec * nextPps - localX);
    } else {
      this.pxPerSec = nextPps;
      if (keepScrollZero) this.scrollX = 0;
    }

    const slider = document.getElementById("tl-zoom-slider");
    if (slider) {
      if (Number(slider.min || 100) > 25) slider.min = "25";
      if (Number(slider.max || 800) < 1200) slider.max = "1200";
      slider.value = String(Math.max(25, Math.min(1200, clampedPct)));
    }
    const lbl = document.getElementById("tl-zoom-label");
    if (lbl) lbl.textContent = `${clampedPct}%`;

    if (!fromExternal && window.dubAppBridge?.setZoomPct) {
      window.dubAppBridge.setZoomPct(clampedPct);
    }
    this._requestDraw();
  }

  _resizeCanvas() {
    if (!this._hostEl || !this._canvas) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = Math.max(240, this._hostEl.clientWidth || 800);
    const h = Math.max(160, this._hostEl.clientHeight || 220);
    if (this._canvas.width !== Math.round(w * dpr) || this._canvas.height !== Math.round(h * dpr)) {
      this._canvas.width = Math.round(w * dpr);
      this._canvas.height = Math.round(h * dpr);
      this._canvas.style.width = `${w}px`;
      this._canvas.style.height = `${h}px`;
    }
  }

  _projectTotalDuration() {
    const tl = this.store.project?.timeline;
    let maxEnd = Number(tl?.duration) || 0;
    for (const tr of tl?.tracks || []) {
      for (const s of tr.segments || []) {
        const end = (Number(s.start) || 0) + (Number(s.duration) || 0);
        if (end > maxEnd) maxEnd = end;
      }
    }
    const snapDuration = window.dubAppBridge?.getLegacySnapshot?.()?.probe?.duration_sec || 0;
    return Math.max(10, maxEnd, snapDuration);
  }

  _fps() {
    return Math.max(1, Number(this.store.project?.timeline?.fps) || 30);
  }

  _ensurePlayheadVisible() {
    if (!this._layout.width || this._dragState) return;
    const laneW = Math.max(80, this._layout.width - this.headerWidth - SCROLLBAR_THICK);
    const phX = timeToX(this.playheadSec, this.pxPerSec, this.scrollX);
    if (phX > laneW - 18 || phX < 0) {
      this.scrollX = Math.max(0, this.playheadSec * this.pxPerSec - laneW * 0.18);
    }
  }

  // ---------------------------------------------------------------------------
  // Toolbar Bindings
  // ---------------------------------------------------------------------------
  _bindToolbar() {
    const snapBtn = document.getElementById("btn-tl-snap");
    if (snapBtn) {
      snapBtn.addEventListener("click", () => {
        this.snapEnabled = !this.snapEnabled;
        this._syncToolbarFlags();
      });
    }

    const lockMainBtn = document.getElementById("btn-tl-lock-main");
    if (lockMainBtn) {
      lockMainBtn.addEventListener("click", () => {
        this.store.dispatch((draft) => {
          draft.timeline.unlockMainTrack = !draft.timeline.unlockMainTrack;
        }, "Khóa/Mở Main Track");
      });
    }

    const magnetBtn = document.getElementById("btn-tl-magnet");
    if (magnetBtn) {
      magnetBtn.addEventListener("click", () => {
        this.store.dispatch((draft) => {
          draft.timeline.mainTrackMagnet = !draft.timeline.mainTrackMagnet;
        }, "Từ tính Main Track");
      });
    }

    const autoLayerBtn = document.getElementById("btn-tl-auto-layer");
    if (autoLayerBtn) {
      autoLayerBtn.addEventListener("click", () => {
        this.store.dispatch((draft) => {
          draft.timeline.autoNewLayerPerEffect = !draft.timeline.autoNewLayerPerEffect;
        }, "Tách Layer hiệu ứng");
      });
    }

    const addTrackBtn = document.getElementById("btn-tl-add-track");
    if (addTrackBtn) {
      addTrackBtn.addEventListener("click", () => this.addEmptyTrack("sticker"));
    }

    const bmBtn = document.getElementById("btn-tl-bookmark");
    if (bmBtn) {
      bmBtn.addEventListener("click", () => this.toggleBookmarkAt(this.playheadSec));
    }

    const delBtn = document.getElementById("btn-tl-delete-selected");
    if (delBtn) {
      delBtn.addEventListener("click", () => this.deleteSelected({ ripple: false }));
    }

    const dupBtn = document.getElementById("btn-tl-duplicate");
    if (dupBtn) {
      dupBtn.addEventListener("click", () => this.duplicateSelection());
    }
  }

  _syncToolbarFlags() {
    const tl = this.store.project?.timeline;
    const snapBtn = document.getElementById("btn-tl-snap");
    if (snapBtn) snapBtn.classList.toggle("is-active", this.snapEnabled);

    const lockMainBtn = document.getElementById("btn-tl-lock-main");
    if (lockMainBtn && tl) {
      const unlocked = Boolean(tl.unlockMainTrack);
      lockMainBtn.classList.toggle("is-active", unlocked);
      const lbl = lockMainBtn.querySelector("span");
      if (lbl) lbl.textContent = unlocked ? "Main: Mở" : "Main: Khóa";
    }

    const magnetBtn = document.getElementById("btn-tl-magnet");
    if (magnetBtn && tl) {
      magnetBtn.classList.toggle("is-active", tl.mainTrackMagnet !== false);
    }

    const autoLayerBtn = document.getElementById("btn-tl-auto-layer");
    if (autoLayerBtn && tl) {
      autoLayerBtn.classList.toggle("is-active", tl.autoNewLayerPerEffect !== false);
    }

    const chkLink = document.getElementById("btn-toggle-link");
    if (chkLink && tl) {
      chkLink.classList.toggle("linked", tl.linkageEnabled !== false);
    }

    if (this._layerCountEl && tl) {
      this._layerCountEl.textContent = String((tl.tracks || []).length);
    }
  }

  _updateSelectionPillAndButtons() {
    const count = this.store.selectedSegmentIds.size;
    const selPill = document.getElementById("selection-count-pill");
    const delBtn = document.getElementById("btn-tl-delete-selected");
    const dupBtn = document.getElementById("btn-tl-duplicate");
    if (count > 0 && selPill) {
      selPill.textContent = count === 1 ? "Đã chọn 1 clip" : `Đã chọn ${count} clip`;
      selPill.classList.remove("hidden");
    }
    if (delBtn && count > 0) {
      delBtn.disabled = false;
    }
    if (dupBtn) {
      dupBtn.disabled = count === 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Canvas Pointer, Wheel & Context Menu Gestures
  // ---------------------------------------------------------------------------
  _bindCanvasEvents() {
    const c = this._canvas;

    c.addEventListener("pointerdown", (e) => {
      this._hideLockMenu();
      this._hideContextMenu();
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // Middle mouse button: 2D Grab-Pan anywhere on canvas
      if (e.button === 1) {
        e.preventDefault();
        c.setPointerCapture(e.pointerId);
        this._dragState = {
          mode: "pan2d",
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startScrollX: this.scrollX,
          startScrollY: this.scrollY,
        };
        c.style.cursor = "grabbing";
        return;
      }

      if (e.button !== 0) return;

      // 1. Header Splitter resize
      if (Math.abs(x - this.headerWidth) <= SPLITTER_W) {
        c.setPointerCapture(e.pointerId);
        this._dragState = {
          mode: "resize-header",
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startWidth: this.headerWidth,
        };
        return;
      }

      // 2. Scrollbar hit
      if (this._layout.hBarRect && this._pointInRect(x, y, this._layout.hBarTrackRect)) {
        c.setPointerCapture(e.pointerId);
        const trackRect = this._layout.hBarTrackRect;
        if (!this._pointInRect(x, y, this._layout.hBarRect)) {
          const ratio = Math.max(0, Math.min(1, (x - trackRect.x) / Math.max(1, trackRect.w)));
          this.scrollX = ratio * this._layout.maxScrollX;
          this._requestDraw();
        }
        this._dragState = {
          mode: "scroll-h",
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startScrollX: this.scrollX,
        };
        return;
      }
      if (this._layout.vBarRect && this._pointInRect(x, y, this._layout.vBarTrackRect)) {
        c.setPointerCapture(e.pointerId);
        const trackRect = this._layout.vBarTrackRect;
        if (!this._pointInRect(x, y, this._layout.vBarRect)) {
          const ratio = Math.max(0, Math.min(1, (y - trackRect.y) / Math.max(1, trackRect.h)));
          this.scrollY = ratio * this._layout.maxScrollY;
          this._requestDraw();
        }
        this._dragState = {
          mode: "scroll-v",
          pointerId: e.pointerId,
          startClientY: e.clientY,
          startScrollY: this.scrollY,
        };
        return;
      }

      // 3. Left Header Column (Pill Track Headers)
      if (x < this.headerWidth && y >= RULER_H) {
        this._handleHeaderPointerDown(x, y, e);
        return;
      }

      // 4. Ruler Scrub / Bookmark click
      if (x >= this.headerWidth && y < RULER_H) {
        c.setPointerCapture(e.pointerId);
        const t = xToTime(x - this.headerWidth, this.pxPerSec, this.scrollX);
        const snapped = frameTimeSec(nearestFrame(t, this._fps()), this._fps());
        this._seekExternal(snapped);
        this._dragState = {
          mode: "scrub",
          pointerId: e.pointerId,
        };
        return;
      }

      // 5. Track Lanes (Clip Bar / Trim Grips / Empty Space Marquee)
      if (x >= this.headerWidth && y >= RULER_H) {
        const hit = this._hitTestSegment(x, y);
        if (hit) {
          this._handleSegmentPointerDown(hit, x, y, e);
        } else {
          // Empty lane: start marquee or click-to-seek
          c.setPointerCapture(e.pointerId);
          this._dragState = {
            mode: "marquee",
            pointerId: e.pointerId,
            startX: x,
            startY: y,
            curX: x,
            curY: y,
            active: false,
            additive: e.ctrlKey || e.metaKey || e.shiftKey,
            baseIds: new Set(this.store.selectedSegmentIds),
          };
        }
      }
    });

    c.addEventListener("pointermove", (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (this._dragState) {
        this._handleDragMove(x, y, e);
        return;
      }
      this._updateHoverCursor(x, y);
    });

    const endDrag = (e) => {
      if (!this._dragState) return;
      if (e && this._dragState.pointerId != null && c.hasPointerCapture?.(this._dragState.pointerId)) {
        try {
          c.releasePointerCapture(this._dragState.pointerId);
        } catch (_) {}
      }
      this._finishDrag(e);
    };

    c.addEventListener("pointerup", endDrag);
    c.addEventListener("pointercancel", endDrag);

    c.addEventListener("dblclick", (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (x < this.headerWidth && y >= RULER_H) {
        const hh = this._layout.headerHits.find((h) => this._pointInRect(x, y, h.rowRect));
        if (hh && hh.track.kind !== "main") {
          this._openInlineRename(hh);
        }
        return;
      }

      if (x >= this.headerWidth && y < RULER_H) {
        const t = xToTime(x - this.headerWidth, this.pxPerSec, this.scrollX);
        this.toggleBookmarkAt(t);
        return;
      }

      if (x >= this.headerWidth && y >= RULER_H) {
        const hit = this._hitTestSegment(x, y);
        if (hit?.seg) {
          this._focusAppInspectorForSegment(hit.track, hit.seg);
        }
      }
    });

    c.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      this._openContextMenu(x, y, e.clientX, e.clientY);
    });

    c.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          const nextPct = Math.round(((this.pxPerSec * factor) / 22) * 100);
          this._applyZoomPct(nextPct, { anchorClientX: e.clientX });
          return;
        }
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          this.scrollX = Math.max(0, Math.min(this._layout.maxScrollX, this.scrollX + delta));
        } else {
          if (this._layout.maxScrollY > 0) {
            this.scrollY = Math.max(0, Math.min(this._layout.maxScrollY, this.scrollY + e.deltaY));
          } else {
            this.scrollX = Math.max(0, Math.min(this._layout.maxScrollX, this.scrollX + e.deltaY));
          }
        }
        this._requestDraw();
      },
      { passive: false }
    );
  }

  _handleHeaderPointerDown(x, y, e) {
    const hh = this._layout.headerHits.find((h) => this._pointInRect(x, y, h.rowRect));
    if (!hh) return;

    const tr = hh.track;
    this.store.selectTrack(tr.id);

    // Eye / Mute icon toggle
    if (this._pointInRect(x, y, hh.eyeRect)) {
      const isAudio = tr.kind === "voice" || tr.kind === "audio";
      this.store.dispatch((draft) => {
        const target = (draft.timeline.tracks || []).find((t) => t.id === tr.id);
        if (!target) return;
        if (isAudio) target.muted = !target.muted;
        else target.hidden = !target.hidden;
      }, isAudio ? "Bật/Tắt tiếng Track" : "Ẩn/Hiện Track");
      this._pushLegacySync();
      return;
    }

    // Lock menu icon
    if (this._pointInRect(x, y, hh.lockRect)) {
      this._openLockMenu(tr, hh.lockRect);
      return;
    }

    // Lift reorder drag (any non-main track)
    if (tr.kind !== "main") {
      this._canvas.setPointerCapture(e.pointerId);
      this._dragState = {
        mode: "lift-track",
        pointerId: e.pointerId,
        trackId: tr.id,
        startY: y,
        curY: y,
        active: false,
      };
    }
  }

  _handleSegmentPointerDown(hit, x, y, e) {
    const { track, seg, rect } = hit;
    const isMainLocked = track.kind === "main" && !this.store.project?.timeline?.unlockMainTrack;
    const isFullLocked = track.locked === true || track.lockMode === "locked";

    // Handle selection
    const toggle = e.ctrlKey || e.metaKey || e.shiftKey;
    if (!toggle && !this.store.selectedSegmentIds.has(seg.id)) {
      const idsToSelect = [seg.id];
      if (this.store.project?.timeline?.linkageEnabled !== false && seg.linkedGroupId) {
        for (const t of this.store.project.timeline.tracks || []) {
          for (const s of t.segments || []) {
            if (s.linkedGroupId === seg.linkedGroupId && s.id !== seg.id) {
              idsToSelect.push(s.id);
            }
          }
        }
      }
      this.store.setSelectedSegments(idsToSelect);
    } else if (toggle) {
      this.store.selectSegment(seg.id, true);
    }
    this._syncAppSelectionForSegment(track, seg);

    // Determine edge trim vs move
    const nearLeft = x - rect.x <= TRIM_GRIP_W && rect.w >= 16;
    const nearRight = rect.x + rect.w - x <= TRIM_GRIP_W && rect.w >= 16;

    if (isFullLocked || isMainLocked) {
      // Locked track: still allow selecting + seeking if clicked
      return;
    }

    this._canvas.setPointerCapture(e.pointerId);

    if (nearLeft || nearRight) {
      const edge = nearLeft ? "left" : "right";
      this._dragState = {
        mode: "trim",
        pointerId: e.pointerId,
        trackId: track.id,
        segId: seg.id,
        edge,
        startX: x,
        started: false,
        origSeg: JSON.parse(JSON.stringify(seg)),
        hitLimit: false,
      };
      return;
    }

    // Move drag (multi-select & time-lock aware)
    const isTimeLocked = track.lockMode === "timing";
    const dragIds = new Set(this.store.selectedSegmentIds);
    if (!dragIds.has(seg.id)) dragIds.add(seg.id);

    const origSegments = new Map();
    for (const t of this.store.project?.timeline?.tracks || []) {
      for (const s of t.segments || []) {
        if (dragIds.has(s.id)) {
          origSegments.set(s.id, {
            trackId: t.id,
            trackKind: t.kind,
            lockMode: t.lockMode || (t.locked ? "locked" : "unlocked"),
            seg: JSON.parse(JSON.stringify(s)),
          });
        }
      }
    }

    this._dragState = {
      mode: "move",
      pointerId: e.pointerId,
      primarySegId: seg.id,
      primaryTrackId: track.id,
      primaryTrackKind: track.kind,
      isTimeLocked,
      startX: x,
      startY: y,
      started: false,
      origSegments,
      hoverTrackId: track.id,
    };
  }

  _handleDragMove(x, y, e) {
    const st = this._dragState;
    if (!st) return;

    if (st.mode === "pan2d") {
      const dx = e.clientX - st.startClientX;
      const dy = e.clientY - st.startClientY;
      this.scrollX = Math.max(0, Math.min(this._layout.maxScrollX, st.startScrollX - dx));
      this.scrollY = Math.max(0, Math.min(this._layout.maxScrollY, st.startScrollY - dy));
      this._requestDraw();
      return;
    }

    if (st.mode === "resize-header") {
      const dx = e.clientX - st.startClientX;
      this.headerWidth = Math.max(MIN_HEADER_W, Math.min(MAX_HEADER_W, Math.round(st.startWidth + dx)));
      this._requestDraw();
      return;
    }

    if (st.mode === "scroll-h") {
      const trackW = Math.max(1, this._layout.hBarTrackRect?.w || 1);
      const dx = e.clientX - st.startClientX;
      this.scrollX = Math.max(
        0,
        Math.min(this._layout.maxScrollX, st.startScrollX + (dx / trackW) * this._layout.contentW)
      );
      this._requestDraw();
      return;
    }

    if (st.mode === "scroll-v") {
      const trackH = Math.max(1, this._layout.vBarTrackRect?.h || 1);
      const dy = e.clientY - st.startClientY;
      this.scrollY = Math.max(
        0,
        Math.min(this._layout.maxScrollY, st.startScrollY + (dy / trackH) * this._layout.contentH)
      );
      this._requestDraw();
      return;
    }

    if (st.mode === "scrub") {
      const t = xToTime(x - this.headerWidth, this.pxPerSec, this.scrollX);
      const snapped = frameTimeSec(nearestFrame(t, this._fps()), this._fps());
      this._seekExternal(snapped);
      return;
    }

    if (st.mode === "lift-track") {
      if (Math.abs(y - st.startY) > 4) st.active = true;
      st.curY = y;
      if (st.active) {
        const nonMainRows = this._layout.rows.filter((r) => r.track.kind !== "main");
        let targetVisualIdx = nonMainRows.length;
        for (let i = 0; i < nonMainRows.length; i++) {
          const mid = nonMainRows[i].y + nonMainRows[i].h * 0.5;
          if (y < mid) {
            targetVisualIdx = i;
            break;
          }
        }
        this._liftState = {
          trackId: st.trackId,
          curY: y,
          targetIdx: targetVisualIdx,
        };
      }
      this._requestDraw();
      return;
    }

    if (st.mode === "marquee") {
      if (Math.hypot(x - st.startX, y - st.startY) > 5) st.active = true;
      st.curX = Math.max(this.headerWidth, x);
      st.curY = Math.max(RULER_H, y);
      if (st.active) {
        const minX = Math.min(st.startX, st.curX);
        const minY = Math.min(st.startY, st.curY);
        const maxX = Math.max(st.startX, st.curX);
        const maxY = Math.max(st.startY, st.curY);
        this._marqueeRect = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
        const nextIds = st.additive ? new Set(st.baseIds) : new Set();
        for (const item of this._layout.segRects) {
          if (
            item.x < maxX &&
            item.x + item.w > minX &&
            item.y < maxY &&
            item.y + item.h > minY
          ) {
            nextIds.add(item.seg.id);
          }
        }
        this.store.setSelectedSegments(Array.from(nextIds), { silent: false });
      }
      this._requestDraw();
      return;
    }

    if (st.mode === "trim") {
      if (Math.abs(x - st.startX) < 3 && !st.started) return;
      if (!st.started) {
        st.started = true;
        this.store.beginDrag("Trim clip");
      }
      const fps = this._fps();
      const bypassSnap = !this.snapEnabled || e.altKey;
      const targets = collectSnapTargetsSec(this.store.project?.timeline?.tracks || [], {
        excludeIds: new Set([st.segId]),
        playheadSec: this.playheadSec,
        bookmarks: this.store.project?.timeline?.markers || [],
      });
      const pointerTime = xToTime(x - this.headerWidth, this.pxPerSec, this.scrollX);
      const snapThresholdSec = 8 / Math.max(1, this.pxPerSec);
      const origDurSource = this._resolveMaxSourceDuration(st.origSeg);

      const res = computeTrimmedSegment(st.origSeg, st.edge, pointerTime, {
        fps,
        maxSourceDur: origDurSource,
        snapTargetsSec: targets,
        snapThresholdSec,
        bypassSnap,
      });

      this._snapLineSec = res.snapLineSec;
      st.hitLimit = res.hitMinLimit || res.hitMaxLimit;

      this.store.updateDrag((draft) => {
        for (const t of draft.timeline.tracks || []) {
          const s = (t.segments || []).find((seg) => seg.id === st.segId);
          if (s) {
            s.start = res.start;
            s.duration = res.duration;
            if (s.sourceOffset !== undefined || s.type === "video" || s.type === "audio") {
              s.sourceOffset = res.sourceOffset;
            }
            if (s.type === "video" && Number.isFinite(s.trimStart)) {
              const offsetDiff = res.sourceOffset - (st.origSeg.sourceOffset ?? 0);
              s.trimStart = Math.max(0, (st.origSeg.trimStart || 0) + offsetDiff);
              s.trimEnd = Math.max(s.trimStart + 0.05, s.trimStart + res.duration * (s.speed || 1));
            }
            break;
          }
        }
        recomputeTimeline(draft);
        return draft;
      });

      this._showTimingStrip({
        title: `Trim ${st.edge === "left" ? "In" : "Out"}`,
        startSec: res.start,
        endSec: res.start + res.duration,
        durSec: res.duration,
        deltaSec: res.duration - (st.origSeg.duration || 0),
        fps,
        warning: st.hitLimit,
      });
      this._requestDraw();
      return;
    }

    if (st.mode === "move") {
      if (Math.hypot(x - st.startX, y - st.startY) < 4 && !st.started) return;
      if (!st.started) {
        st.started = true;
        this.store.beginDrag("Di chuyển clip");
      }

      const fps = this._fps();
      const bypassSnap = !this.snapEnabled || e.altKey;
      const origList = Array.from(st.origSegments.values()).map((o) => o.seg);
      const rawDeltaSec = st.isTimeLocked ? 0 : (x - st.startX) / Math.max(1, this.pxPerSec);

      const primaryOrig = st.origSegments.get(st.primarySegId)?.seg;
      let deltaSec = clampGroupMoveDelta(origList, rawDeltaSec, fps);

      if (!st.isTimeLocked && primaryOrig) {
        const targets = collectSnapTargetsSec(this.store.project?.timeline?.tracks || [], {
          excludeIds: new Set(st.origSegments.keys()),
          playheadSec: this.playheadSec,
          bookmarks: this.store.project?.timeline?.markers || [],
        });
        const thresholdSec = 8 / Math.max(1, this.pxPerSec);
        const snap = snapMoveTarget(
          Math.max(0, primaryOrig.start + rawDeltaSec),
          primaryOrig.duration,
          targets,
          thresholdSec,
          bypassSnap
        );
        this._snapLineSec = snap.snapLineSec;
        if (snap.snapLineSec != null) {
          deltaSec = clampGroupMoveDelta(origList, snap.timeSec - primaryOrig.start, fps);
        }
      } else {
        this._snapLineSec = null;
      }

      // Check vertical track reassignment for single-track drags
      const hoverRow = this._layout.rows.find((r) => y >= r.y && y <= r.y + r.h);
      if (hoverRow && hoverRow.track.id !== st.hoverTrackId && st.origSegments.size === 1) {
        const dstTrack = hoverRow.track;
        if (
          dstTrack.kind === st.primaryTrackKind &&
          !dstTrack.locked &&
          dstTrack.lockMode !== "locked"
        ) {
          st.hoverTrackId = dstTrack.id;
        }
      }

      this.store.updateDrag((draft) => {
        for (const [id, info] of st.origSegments.entries()) {
          if (info.lockMode === "timing" || info.lockMode === "locked") continue;
          for (const t of draft.timeline.tracks || []) {
            const targetSeg = (t.segments || []).find((s) => s.id === id);
            if (targetSeg) {
              const nextStart = Math.max(0, frameTimeSec(nearestFrame(info.seg.start + deltaSec, fps), fps));
              targetSeg.start = nextStart;
              if (
                st.origSegments.size === 1 &&
                st.hoverTrackId &&
                t.id !== st.hoverTrackId
              ) {
                moveSegmentBetweenTracks(draft, id, st.hoverTrackId, nextStart);
              }
              break;
            }
          }
        }
        recomputeTimeline(draft);
        return draft;
      });

      if (primaryOrig) {
        const curStart = Math.max(0, primaryOrig.start + deltaSec);
        this._showTimingStrip({
          title: st.isTimeLocked ? "Time-Locked" : "Move",
          startSec: curStart,
          endSec: curStart + (primaryOrig.duration || 0),
          durSec: primaryOrig.duration || 0,
          deltaSec,
          fps,
        });
      }
      this._requestDraw();
    }
  }

  _finishDrag(e) {
    const st = this._dragState;
    this._dragState = null;
    this._snapLineSec = null;
    this._hideTimingStrip();

    if (this._canvas) this._canvas.style.cursor = "default";

    if (!st) return;

    if (st.mode === "lift-track") {
      if (st.active && this._liftState) {
        const visualOrder = this.store.project?.timeline
          ? getTracksForTimelineDisplay(this.store.project.timeline).filter((t) => t.kind !== "main")
          : [];
        const srcIdx = visualOrder.findIndex((t) => t.id === st.trackId);
        const dstIdx = Math.max(0, Math.min(visualOrder.length - 1, this._liftState.targetIdx));
        if (srcIdx !== -1 && srcIdx !== dstIdx) {
          const allVisual = getTracksForTimelineDisplay(this.store.project.timeline);
          const targetTrack = visualOrder[dstIdx];
          const rawTargetIndex = allVisual.findIndex((t) => t.id === targetTrack?.id);
          if (rawTargetIndex !== -1) {
            this.store.dispatch((draft) => {
              reorderTrackLayer(draft, st.trackId, rawTargetIndex);
            }, "Sắp xếp lại Layer");
          }
        }
      }
      this._liftState = null;
      this._requestDraw();
      return;
    }

    if (st.mode === "marquee") {
      if (!st.active) {
        // Plain click on empty space: clear selection & seek playhead
        if (!st.additive) {
          this.store.clearSelection();
          window.dubAppBridge?.selectLegacyVideoClip?.(-1);
        }
        const t = xToTime(st.startX - this.headerWidth, this.pxPerSec, this.scrollX);
        this._seekExternal(frameTimeSec(nearestFrame(t, this._fps()), this._fps()));
      }
      this._marqueeRect = null;
      this._requestDraw();
      return;
    }

    if ((st.mode === "trim" || st.mode === "move") && st.started) {
      this.store.endDrag();
      this._pushLegacySync();
      this._requestDraw();
      return;
    }

    // Plain click on a segment (no movement): seek optional or update focus
    if ((st.mode === "trim" || st.mode === "move") && !st.started && e) {
      this._requestDraw();
    }
  }

  _updateHoverCursor(x, y) {
    if (!this._canvas) return;
    if (Math.abs(x - this.headerWidth) <= SPLITTER_W) {
      this._canvas.style.cursor = "col-resize";
      return;
    }
    if (x >= this.headerWidth && y < RULER_H) {
      this._canvas.style.cursor = "ew-resize";
      return;
    }
    if (x < this.headerWidth && y >= RULER_H) {
      const hh = this._layout.headerHits.find((h) => this._pointInRect(x, y, h.rowRect));
      if (hh && (this._pointInRect(x, y, hh.eyeRect) || this._pointInRect(x, y, hh.lockRect))) {
        this._canvas.style.cursor = "pointer";
      } else if (hh && hh.track.kind !== "main") {
        this._canvas.style.cursor = "grab";
      } else {
        this._canvas.style.cursor = "default";
      }
      return;
    }
    const hit = this._hitTestSegment(x, y);
    if (hit) {
      const isMainLocked = hit.track.kind === "main" && !this.store.project?.timeline?.unlockMainTrack;
      if (hit.track.locked || isMainLocked) {
        this._canvas.style.cursor = "pointer";
      } else if ((x - hit.rect.x <= TRIM_GRIP_W || hit.rect.x + hit.rect.w - x <= TRIM_GRIP_W) && hit.rect.w >= 16) {
        this._canvas.style.cursor = "ew-resize";
      } else {
        this._canvas.style.cursor = "grab";
      }
      return;
    }
    this._canvas.style.cursor = "default";
  }

  _resolveMaxSourceDuration(seg) {
    if (!seg) return null;
    if (seg.type === "voice" && Number.isFinite(seg.rawDur) && seg.rawDur > 0) {
      return seg.rawDur;
    }
    if (seg.type === "video") {
      const snap = window.dubAppBridge?.getLegacySnapshot?.();
      const clip = (snap?.videoClips || []).find((c) => c.source_path === seg.sourcePath);
      const dur = clip?.source_duration ?? clip?.orig_dur;
      if (clip && Number.isFinite(dur) && dur > 0) {
        return dur;
      }
      if (Number.isFinite(snap?.probe?.duration_sec) && snap.probe.duration_sec > 0) {
        return snap.probe.duration_sec;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Edit Operations (Split, Trim, Copy/Cut/Paste/Duplicate, Ripple Delete, Bookmark)
  // ---------------------------------------------------------------------------
  splitAtPlayheadSmart() {
    const t = frameTimeSec(nearestFrame(this.playheadSec, this._fps()), this._fps());
    const tracks = this.store.project?.timeline?.tracks || [];
    const selected = this.store.selectedSegmentIds;

    let candidates = [];
    for (const tr of tracks) {
      if (tr.locked || tr.lockMode === "locked") continue;
      if (tr.kind === "main" && !this.store.project?.timeline?.unlockMainTrack) {
        // Allow main split via Split button / S key if user specifically selected it or no non-main under playhead
        for (const seg of tr.segments || []) {
          if (selected.has(seg.id) && t > seg.start + 0.05 && t < seg.start + seg.duration - 0.05) {
            candidates.push({ track: tr, seg });
          }
        }
        continue;
      }
      for (const seg of tr.segments || []) {
        if ((selected.size === 0 || selected.has(seg.id)) && t > seg.start + 0.05 && t < seg.start + seg.duration - 0.05) {
          candidates.push({ track: tr, seg });
        }
      }
    }

    // Fallback: if nothing matched selected/non-main, split main video under playhead (matching S shortcut expectation)
    if (candidates.length === 0) {
      for (const tr of tracks) {
        for (const seg of tr.segments || []) {
          if (t > seg.start + 0.05 && t < seg.start + seg.duration - 0.05) {
            candidates.push({ track: tr, seg });
          }
        }
      }
    }

    if (candidates.length === 0) {
      window.dubAppBridge?.splitMainAtPlayhead?.();
      return false;
    }

    const newIds = [];
    this.store.dispatch((draft) => {
      for (const c of candidates) {
        const tr = (draft.timeline.tracks || []).find((x) => x.id === c.track.id);
        if (!tr) continue;
        const idx = (tr.segments || []).findIndex((x) => x.id === c.seg.id);
        if (idx === -1) continue;
        const left = tr.segments[idx];
        const origEnd = left.start + left.duration;
        const leftDur = snapToFrame(t - left.start, draft.timeline.fps);
        const rightDur = snapToFrame(origEnd - t, draft.timeline.fps);
        if (leftDur < 0.05 || rightDur < 0.05) continue;

        const right = cloneProject(left);
        right.id = `${left.id}_s${Date.now().toString(36).slice(-4)}${Math.floor(Math.random() * 99)}`;
        right.start = t;
        right.duration = rightDur;

        if (left.type === "video" || left.type === "audio") {
          const spd = Math.max(0.1, Number(left.speed) || 1);
          right.sourceOffset = (Number(left.sourceOffset) || 0) + leftDur * spd;
          if (Number.isFinite(left.trimStart)) {
            right.trimStart = left.trimStart + leftDur * spd;
            right.trimEnd = left.trimEnd;
            left.trimEnd = right.trimStart;
          }
        }
        left.duration = leftDur;
        tr.segments.splice(idx + 1, 0, right);
        newIds.push(right.id);
      }
      recomputeTimeline(draft);
    }, "Cắt clip tại Playhead");

    if (newIds.length > 0) {
      this.store.setSelectedSegments(newIds);
      this._pushLegacySync();
    }
    return true;
  }

  trimSelectedToPlayhead(edge = "left") {
    const t = frameTimeSec(nearestFrame(this.playheadSec, this._fps()), this._fps());
    const tracks = this.store.project?.timeline?.tracks || [];
    const selected = this.store.selectedSegmentIds;

    let targets = [];
    for (const tr of tracks) {
      if (tr.locked || tr.lockMode === "locked") continue;
      for (const seg of tr.segments || []) {
        if (selected.has(seg.id)) {
          targets.push({ track: tr, seg });
        }
      }
    }
    if (targets.length === 0) {
      // Fall back to segment under playhead on main track
      const mainTr = tracks.find((tr) => tr.kind === "main");
      const under = (mainTr?.segments || []).find((s) => t >= s.start && t <= s.start + s.duration);
      if (under) targets.push({ track: mainTr, seg: under });
    }
    if (targets.length === 0) return false;

    const fps = this._fps();
    let changed = false;
    this.store.dispatch((draft) => {
      for (const item of targets) {
        const tr = (draft.timeline.tracks || []).find((x) => x.id === item.track.id);
        const s = tr?.segments?.find((x) => x.id === item.seg.id);
        if (!s) continue;
        const maxSource = this._resolveMaxSourceDuration(s);
        const res = computeTrimmedSegment(s, edge, t, {
          fps,
          maxSourceDur: maxSource,
          bypassSnap: true,
        });
        if (res.start !== s.start || res.duration !== s.duration) {
          if (s.type === "video" && Number.isFinite(s.trimStart)) {
            const diff = res.sourceOffset - (s.sourceOffset ?? 0);
            s.trimStart = Math.max(0, (s.trimStart || 0) + diff);
            s.trimEnd = s.trimStart + res.duration * (s.speed || 1);
          }
          s.start = res.start;
          s.duration = res.duration;
          s.sourceOffset = res.sourceOffset;
          changed = true;
        }
      }
      recomputeTimeline(draft);
    }, edge === "left" ? "Cắt đầu tới Playhead" : "Cắt đuôi từ Playhead");

    if (changed) this._pushLegacySync();
    return changed;
  }

  deleteSelected({ ripple = false } = {}) {
    const ids = Array.from(this.store.selectedSegmentIds);
    if (ids.length === 0) {
      window.dubAppBridge?.deleteLegacySelection?.();
      return;
    }

    const idSet = new Set(ids);
    const affectedTracks = [];
    for (const tr of this.store.project?.timeline?.tracks || []) {
      const removed = (tr.segments || []).filter((s) => idSet.has(s.id));
      if (removed.length > 0) {
        const minStart = Math.min(...removed.map((s) => s.start || 0));
        const totalDur = removed.reduce((acc, s) => acc + (s.duration || 0), 0);
        affectedTracks.push({ trackId: tr.id, minStart, totalDur });
      }
    }

    this.store.dispatch((draft) => {
      removeSegments(draft, ids);
      if (ripple) {
        for (const info of affectedTracks) {
          const tr = (draft.timeline.tracks || []).find((t) => t.id === info.trackId);
          if (!tr) continue;
          for (const s of tr.segments || []) {
            if (s.start > info.minStart) {
              s.start = Math.max(0, snapToFrame(s.start - info.totalDur, draft.timeline.fps));
            }
          }
        }
      }
      pruneEmptyTracks(draft);
      recomputeTimeline(draft);
    }, ripple ? "Xóa & Dồn (Ripple Delete)" : "Xóa clip đã chọn");

    this.store.clearSelection();
    this._pushLegacySync();
  }

  copySelection() {
    const ids = this.store.selectedSegmentIds;
    if (ids.size === 0) return false;
    const copied = [];
    for (const tr of this.store.project?.timeline?.tracks || []) {
      for (const s of tr.segments || []) {
        if (ids.has(s.id)) {
          copied.push({ trackId: tr.id, trackKind: tr.kind, seg: cloneProject(s) });
        }
      }
    }
    if (copied.length > 0) {
      this._clipboard = copied;
      return true;
    }
    return false;
  }

  cutSelection() {
    if (this.copySelection()) {
      this.deleteSelected({ ripple: false });
      return true;
    }
    return false;
  }

  pasteClipboard({ inPlace = false } = {}) {
    if (!this._clipboard || this._clipboard.length === 0) return false;
    const fps = this._fps();
    const minOrigStart = Math.min(...this._clipboard.map((c) => c.seg.start || 0));
    const offset = inPlace ? 0 : frameTimeSec(nearestFrame(this.playheadSec, fps), fps) - minOrigStart;
    const newIds = [];

    this.store.dispatch((draft) => {
      for (const item of this._clipboard) {
        const clone = cloneProject(item.seg);
        clone.id = `${clone.type || "seg"}_${Date.now().toString(36).slice(-4)}${Math.floor(Math.random() * 999)}`;
        delete clone.legacySegId;
        delete clone.legacyBlurId;
        clone.start = Math.max(0, snapToFrame((clone.start || 0) + offset, fps));

        let dst =
          (draft.timeline.tracks || []).find((t) => t.id === item.trackId && !t.locked) ||
          (draft.timeline.tracks || []).find((t) => t.kind === item.trackKind && !t.locked);
        if (!dst) {
          dst = createTrack({
            kind: item.trackKind === "main" ? "video" : item.trackKind,
            name: `${item.trackKind} #${(draft.timeline.tracks || []).length + 1}`,
          });
          draft.timeline.tracks.push(dst);
        }
        dst.segments.push(clone);
        newIds.push(clone.id);
      }
      recomputeTimeline(draft);
    }, inPlace ? "Dán tại vị trí gốc" : "Dán tại Playhead");

    if (newIds.length > 0) {
      this.store.setSelectedSegments(newIds);
      this._pushLegacySync();
    }
    return true;
  }

  duplicateSelection() {
    if (!this.copySelection()) return false;
    const maxEnd = Math.max(...this._clipboard.map((c) => (c.seg.start || 0) + (c.seg.duration || 0)));
    const fps = this._fps();
    const minStart = Math.min(...this._clipboard.map((c) => c.seg.start || 0));
    const delta = maxEnd - minStart;
    const newIds = [];

    this.store.dispatch((draft) => {
      for (const item of this._clipboard) {
        const clone = cloneProject(item.seg);
        clone.id = `${clone.type || "seg"}_${Date.now().toString(36).slice(-4)}${Math.floor(Math.random() * 999)}`;
        delete clone.legacySegId;
        delete clone.legacyBlurId;
        clone.start = Math.max(0, snapToFrame((clone.start || 0) + delta, fps));
        const dst = (draft.timeline.tracks || []).find((t) => t.id === item.trackId);
        if (dst) {
          dst.segments.push(clone);
          newIds.push(clone.id);
        }
      }
      recomputeTimeline(draft);
    }, "Nhân bản clip (Ctrl+D)");

    if (newIds.length > 0) {
      this.store.setSelectedSegments(newIds);
      this._pushLegacySync();
    }
    return true;
  }

  toggleBookmarkAt(sec) {
    const t = frameTimeSec(nearestFrame(sec, this._fps()), this._fps());
    this.store.dispatch((draft) => {
      if (!Array.isArray(draft.timeline.markers)) draft.timeline.markers = [];
      const idx = draft.timeline.markers.findIndex((m) => Math.abs((m.time ?? m) - t) < 0.15);
      if (idx !== -1) {
        draft.timeline.markers.splice(idx, 1);
      } else {
        draft.timeline.markers.push({
          id: `bm_${Date.now().toString(36)}`,
          time: t,
          label: `M${draft.timeline.markers.length + 1}`,
          color: AM_PALETTE.bookmark,
        });
      }
    }, "Đánh dấu Bookmark");
  }

  addEmptyTrack(kind = "sticker") {
    this.store.dispatch((draft) => {
      const idx = (draft.timeline.tracks || []).length + 1;
      const tr = createTrack({
        kind,
        name: kind === "audio" ? `Nhạc nền #${idx}` : `Layer #${idx}`,
        zIndex: idx,
      });
      draft.timeline.tracks.push(tr);
      recomputeTimeline(draft);
    }, "Thêm Layer mới");
  }

  // ---------------------------------------------------------------------------
  // Lock Menu & Inline Rename Popups
  // ---------------------------------------------------------------------------
  _bindInlineRename() {
    if (!this._renameInputEl) return;
    const commit = () => {
      if (!this._renamingTrackId) return;
      const trackId = this._renamingTrackId;
      const val = this._renameInputEl.value.trim();
      this._renamingTrackId = null;
      this._renameInputEl.classList.add("hidden");
      if (val) {
        this.store.dispatch((draft) => {
          const tr = (draft.timeline.tracks || []).find((t) => t.id === trackId);
          if (tr) tr.name = val;
        }, "Đổi tên Layer");
      }
    };
    this._renameInputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this._renamingTrackId = null;
        this._renameInputEl.classList.add("hidden");
      }
    });
    this._renameInputEl.addEventListener("blur", commit);
  }

  _openInlineRename(headerHit) {
    if (!this._renameInputEl) return;
    this._renamingTrackId = headerHit.track.id;
    const r = headerHit.rowRect;
    this._renameInputEl.value = headerHit.track.name || "";
    this._renameInputEl.style.left = `${r.x + 12}px`;
    this._renameInputEl.style.top = `${r.y + 6}px`;
    this._renameInputEl.style.width = `${Math.max(76, r.w - 60)}px`;
    this._renameInputEl.classList.remove("hidden");
    this._renameInputEl.focus();
    this._renameInputEl.select();
  }

  _bindLockMenu() {
    if (!this._lockMenuEl) return;
    this._lockMenuEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-lock-mode]");
      if (!btn || !this._lockMenuTrackId) return;
      const mode = btn.dataset.lockMode;
      const trackId = this._lockMenuTrackId;
      this._hideLockMenu();
      this.store.dispatch((draft) => {
        const tr = (draft.timeline.tracks || []).find((t) => t.id === trackId);
        if (!tr) return;
        tr.lockMode = mode;
        tr.locked = mode === "locked";
        if (tr.kind === "main") {
          draft.timeline.unlockMainTrack = mode !== "locked";
        }
      }, "Đổi chế độ Khóa");
    });

    window.addEventListener("pointerdown", (e) => {
      if (this._lockMenuEl && !this._lockMenuEl.classList.contains("hidden") && !e.target.closest("#am-lock-menu")) {
        this._hideLockMenu();
      }
      if (this._ctxMenuEl && !e.target.closest("#nle-context-menu")) {
        this._hideContextMenu();
      }
    });
  }

  _openLockMenu(track, anchorRect) {
    if (!this._lockMenuEl) return;
    this._lockMenuTrackId = track.id;
    const curMode =
      track.kind === "main"
        ? this.store.project?.timeline?.unlockMainTrack
          ? track.lockMode || "unlocked"
          : "locked"
        : track.lockMode || (track.locked ? "locked" : "unlocked");

    this._lockMenuEl.querySelectorAll("[data-lock-mode]").forEach((el) => {
      el.classList.toggle("active", el.dataset.lockMode === curMode);
    });
    this._lockMenuEl.style.left = `${Math.max(8, anchorRect.x - 10)}px`;
    this._lockMenuEl.style.top = `${Math.max(RULER_H, anchorRect.y + anchorRect.h + 4)}px`;
    this._lockMenuEl.classList.remove("hidden");
  }

  _hideLockMenu() {
    this._lockMenuTrackId = null;
    this._lockMenuEl?.classList.add("hidden");
  }

  // ---------------------------------------------------------------------------
  // Context Menu & Keyboard Shortcuts
  // ---------------------------------------------------------------------------
  _openContextMenu(x, y, clientX, clientY) {
    this._hideContextMenu();
    const hit = x >= this.headerWidth && y >= RULER_H ? this._hitTestSegment(x, y) : null;
    const hdr = x < this.headerWidth && y >= RULER_H ? this._layout.headerHits.find((h) => this._pointInRect(x, y, h.rowRect)) : null;

    if (hit && !this.store.selectedSegmentIds.has(hit.seg.id)) {
      this.store.selectSegment(hit.seg.id, false);
    }

    const items = [];
    if (hit) {
      items.push({ label: "Cắt tại Playhead (S)", action: () => this.splitAtPlayheadSmart() });
      items.push({ label: "Cắt đầu tới Playhead ([)", action: () => this.trimSelectedToPlayhead("left") });
      items.push({ label: "Cắt đuôi từ Playhead (])", action: () => this.trimSelectedToPlayhead("right") });
      items.push({ sep: true });
      items.push({ label: "Cắt (Ctrl+X)", action: () => this.cutSelection() });
      items.push({ label: "Sao chép (Ctrl+C)", action: () => this.copySelection() });
      items.push({ label: "Nhân bản (Ctrl+D)", action: () => this.duplicateSelection() });
      items.push({ sep: true });
      items.push({ label: "Xóa (Del)", action: () => this.deleteSelected({ ripple: false }) });
      items.push({ label: "Xóa & Dồn (Shift+Del)", danger: true, action: () => this.deleteSelected({ ripple: true }) });
    } else if (hdr) {
      if (hdr.track.kind !== "main") {
        items.push({ label: "Đổi tên Layer", action: () => this._openInlineRename(hdr) });
      }
      const isAudio = hdr.track.kind === "voice" || hdr.track.kind === "audio";
      items.push({
        label: isAudio ? (hdr.track.muted ? "Bật tiếng" : "Tắt tiếng") : hdr.track.hidden ? "Hiện Layer" : "Ẩn Layer",
        action: () => {
          this.store.dispatch((draft) => {
            const t = draft.timeline.tracks.find((k) => k.id === hdr.track.id);
            if (!t) return;
            if (isAudio) t.muted = !t.muted;
            else t.hidden = !t.hidden;
          }, "Bật/Tắt Track");
          this._pushLegacySync();
        },
      });
      if (hdr.track.kind !== "main" && hdr.track.kind !== "subtitle" && hdr.track.kind !== "voice") {
        items.push({
          label: "Xóa Layer",
          danger: true,
          action: () => {
            this.store.dispatch((draft) => {
              draft.timeline.tracks = draft.timeline.tracks.filter((k) => k.id !== hdr.track.id);
              recomputeTimeline(draft);
            }, "Xóa Layer");
          },
        });
      }
    } else {
      if (this._clipboard.length > 0) {
        items.push({ label: "Dán tại Playhead (Ctrl+V)", action: () => this.pasteClipboard({ inPlace: false }) });
        items.push({ label: "Dán tại vị trí cũ (Ctrl+Shift+V)", action: () => this.pasteClipboard({ inPlace: true }) });
        items.push({ sep: true });
      }
      const clickSec = xToTime(Math.max(0, x - this.headerWidth), this.pxPerSec, this.scrollX);
      items.push({ label: "Đánh dấu / Bỏ Bookmark (M)", action: () => this.toggleBookmarkAt(clickSec) });
      items.push({ label: "Thêm Layer mới", action: () => this.addEmptyTrack("sticker") });
      items.push({ label: "Vừa khung (Fit)", action: () => this.zoomToFit() });
    }

    if (items.length === 0) return;

    const menu = document.createElement("div");
    menu.id = "nle-context-menu";
    menu.style.left = `${Math.min(window.innerWidth - 210, clientX)}px`;
    menu.style.top = `${Math.min(window.innerHeight - items.length * 30 - 16, clientY)}px`;

    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "am-ctx-sep";
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = item.danger ? "danger" : "";
      btn.textContent = item.label;
      btn.addEventListener("click", () => {
        this._hideContextMenu();
        item.action();
      });
      menu.appendChild(btn);
    }

    document.body.appendChild(menu);
    this._ctxMenuEl = menu;
  }

  _hideContextMenu() {
    if (this._ctxMenuEl) {
      this._ctxMenuEl.remove();
      this._ctxMenuEl = null;
    }
  }

  _bindKeyboard() {
    window.addEventListener("keydown", (e) => {
      const tag = (e.target?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) {
        return;
      }

      if (e.key === "Escape" && this._dragState) {
        e.preventDefault();
        this._dragState = null;
        this._snapLineSec = null;
        this._marqueeRect = null;
        this._liftState = null;
        this._hideTimingStrip();
        this.store.cancelDrag();
        this._requestDraw();
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      const low = e.key.toLowerCase();

      if (mod && low === "x") {
        if (this.store.selectedSegmentIds.size > 0) {
          e.preventDefault();
          this.cutSelection();
        }
        return;
      }
      if (mod && low === "c") {
        if (this.store.selectedSegmentIds.size > 0) {
          e.preventDefault();
          this.copySelection();
        }
        return;
      }
      if (mod && low === "v") {
        if (this._clipboard.length > 0) {
          e.preventDefault();
          this.pasteClipboard({ inPlace: e.shiftKey });
        }
        return;
      }
      if (mod && low === "d") {
        if (this.store.selectedSegmentIds.size > 0) {
          e.preventDefault();
          this.duplicateSelection();
        }
        return;
      }

      if (!mod && low === "n") {
        e.preventDefault();
        this.snapEnabled = !this.snapEnabled;
        this._syncToolbarFlags();
        return;
      }
      if (!mod && low === "m") {
        e.preventDefault();
        this.toggleBookmarkAt(this.playheadSec);
        return;
      }
      if (!mod && low === "s") {
        e.preventDefault();
        this.splitAtPlayheadSmart();
        return;
      }
      if (e.shiftKey && (e.code === "Delete" || e.code === "Backspace")) {
        if (this.store.selectedSegmentIds.size > 0) {
          e.preventDefault();
          this.deleteSelected({ ripple: true });
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // TimingStrip Floating Readout + External Sync Helpers
  // ---------------------------------------------------------------------------
  _showTimingStrip({ title, startSec, endSec, durSec, deltaSec, fps, warning = false }) {
    if (!this._timingStripEl) return;
    const fmt = (s) => timecode(nearestFrame(s, fps), fps);
    const sign = deltaSec >= 0 ? "+" : "-";
    const dFmt = `${sign}${Math.abs(deltaSec).toFixed(2)}s`;
    this._timingStripEl.innerHTML = `
      <span class="am-ts-cell am-ts-mode${warning ? " is-warn" : ""}">${title}</span>
      <span class="am-ts-cell"><b>IN</b> ${fmt(startSec)}</span>
      <span class="am-ts-cell"><b>OUT</b> ${fmt(endSec)}</span>
      <span class="am-ts-cell"><b>DUR</b> ${fmt(durSec)}</span>
      <span class="am-ts-cell"><b>Δ</b> ${dFmt}</span>
    `;
    this._timingStripEl.classList.remove("hidden");
  }

  _hideTimingStrip() {
    this._timingStripEl?.classList.add("hidden");
  }

  _seekExternal(sec) {
    this.playheadSec = Math.max(0, sec);
    this._requestDraw();
    if (window.dubAppBridge?.seekTo) {
      window.dubAppBridge.seekTo(this.playheadSec);
    }
  }

  _pushLegacySync() {
    if (window.dubAppBridge?.applyLayeredChangesToLegacyState) {
      const snap = this.store.extractLegacyState?.(this.store.project);
      if (snap) {
        window.dubAppBridge.applyLayeredChangesToLegacyState(snap);
      }
    }
  }

  _syncAppSelectionForSegment(track, seg) {
    if (!window.dubAppBridge) return;
    if (track.kind === "main") {
      const mainSegs = track.segments || [];
      const idx = mainSegs.findIndex((s) => s.id === seg.id);
      if (idx !== -1) window.dubAppBridge.selectLegacyVideoClip?.(idx);
    } else if (track.kind === "subtitle" || track.kind === "voice") {
      if (seg.legacySegId != null) {
        window.dubAppBridge.selectLegacyCueById?.(seg.legacySegId);
        window.dubAppBridge.focusSubtitleRow?.(seg.legacySegId);
      }
    } else if (seg.effectId === "blur-region") {
      const bid = seg.legacyBlurId ?? seg.id;
      window.dubAppBridge.selectLegacyBlur?.(bid);
    }
  }

  _focusAppInspectorForSegment(track, seg) {
    this._syncAppSelectionForSegment(track, seg);
    const layerBtn = document.querySelector('[data-right-tab="layer"]');
    if (track.kind === "subtitle") {
      document.querySelector('[data-right-tab="sub"]')?.click();
    } else if (track.kind === "voice" || track.kind === "audio") {
      document.querySelector('[data-right-tab="audio"]')?.click();
    } else if (layerBtn && !layerBtn.classList.contains("hidden")) {
      layerBtn.click();
    }
  }

  // ---------------------------------------------------------------------------
  // Hit-testing & Drawing Pipeline (AbsentMotion Visual Fidelity)
  // ---------------------------------------------------------------------------
  _hitTestSegment(x, y) {
    // Reverse order so top-rendered segments hit first
    const list = this._layout.segRects;
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (x >= item.x && x <= item.x + item.w && y >= item.y && y <= item.y + item.h) {
        return {
          track: item.track,
          seg: item.seg,
          rect: { x: item.x, y: item.y, w: item.w, h: item.h },
        };
      }
    }
    return null;
  }

  _pointInRect(x, y, r) {
    return Boolean(r) && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  }

  _requestDraw() {
    if (this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      this._draw();
    });
  }

  _draw() {
    if (!this._canvas || !this._ctx) return;
    this._resizeCanvas();
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const width = this._canvas.width / dpr;
    const height = this._canvas.height / dpr;
    const ctx = this._ctx;

    const tl = this.store.project?.timeline;
    const tracks = tl ? getTracksForTimelineDisplay(tl) : [];
    const totalDur = this._projectTotalDuration();
    const fps = this._fps();

    // Compute row positions & scroll bounds
    const laneW = Math.max(80, width - this.headerWidth - SCROLLBAR_THICK);
    const contentW = Math.max(laneW, totalDur * this.pxPerSec + 120);
    let yAcc = RULER_H + 6;
    const rowModels = tracks.map((tr, i) => {
      const h = rowHeightForTrack(tr);
      const row = { track: tr, rawY: yAcc, h, visualIndex: i };
      yAcc += h + ROW_GAP;
      return row;
    });
    const contentH = Math.max(height - RULER_H, yAcc - RULER_H + 16);
    const maxScrollX = Math.max(0, contentW - laneW);
    const maxScrollY = Math.max(0, contentH - (height - RULER_H - SCROLLBAR_THICK));

    this.scrollX = Math.max(0, Math.min(maxScrollX, this.scrollX));
    this.scrollY = Math.max(0, Math.min(maxScrollY, this.scrollY));

    this._layout.width = width;
    this._layout.height = height;
    this._layout.contentW = contentW;
    this._layout.contentH = contentH;
    this._layout.maxScrollX = maxScrollX;
    this._layout.maxScrollY = maxScrollY;
    this._layout.rows = [];
    this._layout.segRects = [];
    this._layout.headerHits = [];

    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. Background Well & Lane Base
    ctx.fillStyle = AM_PALETTE.timelineBg;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = AM_PALETTE.well;
    ctx.fillRect(0, 0, this.headerWidth, height);

    // 2. Lane Clipping Region (x >= headerWidth, y >= RULER_H)
    ctx.save();
    ctx.beginPath();
    ctx.rect(this.headerWidth, RULER_H, width - this.headerWidth, height - RULER_H);
    ctx.clip();

    // Vertical ruler-aligned subtle grid lines
    this._drawGridLines(ctx, laneW, height);

    // Draw rows & clip bars (normal pass first, lifted row skipped and drawn at top)
    let liftedRow = null;
    for (const rm of rowModels) {
      const y = rm.rawY - this.scrollY;
      rm.y = y;
      this._layout.rows.push(rm);
      if (this._liftState && this._liftState.trackId === rm.track.id) {
        liftedRow = rm;
        continue;
      }
      this._drawRowAndClips(ctx, rm, width, false);
    }

    if (liftedRow) {
      const liftedCopy = { ...liftedRow, y: Math.max(RULER_H + 2, this._liftState.curY - liftedRow.h * 0.5) };
      this._drawRowAndClips(ctx, liftedCopy, width, true);
    }

    // Gold magnetic snap line
    if (this._snapLineSec != null) {
      const sx = this.headerWidth + timeToX(this._snapLineSec, this.pxPerSec, this.scrollX);
      ctx.strokeStyle = AM_PALETTE.gold;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(sx, RULER_H);
      ctx.lineTo(sx, height);
      ctx.stroke();
    }

    // Bookmark vertical hairlines
    for (const bm of tl?.markers || []) {
      const t = Number(bm.time ?? bm);
      if (!Number.isFinite(t)) continue;
      const bx = this.headerWidth + timeToX(t, this.pxPerSec, this.scrollX);
      if (bx < this.headerWidth - 4 || bx > width + 4) continue;
      ctx.save();
      ctx.strokeStyle = "rgba(242, 106, 168, 0.35)";
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(bx, RULER_H);
      ctx.lineTo(bx, height);
      ctx.stroke();
      ctx.restore();
    }

    // Rubber-band Marquee
    if (this._marqueeRect) {
      const mr = this._marqueeRect;
      ctx.fillStyle = "rgba(109, 184, 255, 0.14)";
      ctx.fillRect(mr.x, mr.y, mr.w, mr.h);
      ctx.strokeStyle = AM_PALETTE.cool;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(mr.x, mr.y, mr.w, mr.h);
    }

    ctx.restore(); // end lanes clip

    // 3. Top Ruler (sticky vertical, scrolls horizontally for x >= headerWidth)
    this._drawDeskRuler(ctx, width, fps, tl?.markers || []);

    // 4. Sticky Left Track Headers (drawn over lanes for x < headerWidth)
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, RULER_H, this.headerWidth, height - RULER_H);
    ctx.clip();

    for (const rm of this._layout.rows) {
      if (this._liftState && this._liftState.trackId === rm.track.id) continue;
      this._drawTrackHeader(ctx, rm, false);
    }
    if (liftedRow) {
      const liftedCopy = { ...liftedRow, y: Math.max(RULER_H + 2, this._liftState.curY - liftedRow.h * 0.5) };
      this._drawTrackHeader(ctx, liftedCopy, true);
    }

    // Insertion target line during vertical lift reorder
    if (this._liftState) {
      const nonMain = this._layout.rows.filter((r) => r.track.kind !== "main");
      let lineY = RULER_H + 6;
      if (nonMain.length > 0) {
        if (this._liftState.targetIdx < nonMain.length) {
          lineY = nonMain[this._liftState.targetIdx].y - 2;
        } else {
          const last = nonMain[nonMain.length - 1];
          lineY = last.y + last.h + 2;
        }
      }
      ctx.strokeStyle = AM_PALETTE.cool;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(8, lineY);
      ctx.lineTo(this.headerWidth - 8, lineY);
      ctx.stroke();
    }
    ctx.restore();

    // 5. Sticky Header Corner (top-left above RULER_H)
    this._drawHeaderCorner(ctx, tracks.length);

    // 6. Splitter Divider Line
    ctx.fillStyle = AM_PALETTE.line;
    ctx.fillRect(this.headerWidth - 1, 0, 1.5, height);

    // 7. Playhead Line + Ruler Notch Cap (drawn at top over lanes & ruler, clipped >= headerWidth)
    this._drawPlayhead(ctx, width, height, fps);

    // 8. Overlay Scrollbars
    this._drawScrollbars(ctx, width, height, laneW);

    ctx.restore();
  }

  _drawGridLines(ctx, laneW, height) {
    const { major } = deskRulerSteps(this.pxPerSec);
    const startSec = Math.max(0, Math.floor(xToTime(0, this.pxPerSec, this.scrollX) / major) * major);
    const endSec = xToTime(laneW, this.pxPerSec, this.scrollX) + major;
    ctx.strokeStyle = "rgba(42, 45, 52, 0.55)";
    ctx.lineWidth = 1;
    for (let t = startSec; t <= endSec; t += major) {
      const gx = Math.round(this.headerWidth + timeToX(t, this.pxPerSec, this.scrollX)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, RULER_H);
      ctx.lineTo(gx, height);
      ctx.stroke();
    }
  }

  _drawRowAndClips(ctx, rm, width, isLifted) {
    const { track, y, h } = rm;
    const rowBg = isLifted
      ? "rgba(47, 50, 57, 0.65)"
      : this.store.selectedTrackId === track.id
      ? "rgba(42, 45, 52, 0.45)"
      : "rgba(31, 34, 40, 0.45)";
    ctx.fillStyle = rowBg;
    ctx.fillRect(this.headerWidth, y, width - this.headerWidth, h);

    ctx.fillStyle = AM_PALETTE.line;
    ctx.fillRect(this.headerWidth, y + h, width - this.headerWidth, 1);

    const segY = y + ROW_PAD_V;
    const segH = Math.max(18, h - ROW_PAD_V * 2);
    const isDimmed = Boolean(track.hidden || track.muted);

    for (const seg of track.segments || []) {
      const sx = this.headerWidth + timeToX(seg.start || 0, this.pxPerSec, this.scrollX);
      const sw = Math.max(6, (Number(seg.duration) || 0.1) * this.pxPerSec);
      if (sx + sw < this.headerWidth - 4 || sx > width + 4) continue;

      this._layout.segRects.push({ track, seg, x: sx, y: segY, w: sw, h: segH });
      this._drawBar(ctx, track, seg, sx, segY, sw, segH, isDimmed);
    }
  }

  _drawBar(ctx, track, seg, x, y, w, h, isDimmed) {
    const pal = segmentColors(track, seg);
    const isSelected = this.store.selectedSegmentIds.has(seg.id);

    ctx.save();
    if (isDimmed) ctx.globalAlpha = 0.42;

    roundRectPath(ctx, x, y, w, h, 6);
    ctx.fillStyle = pal.fill;
    ctx.fill();
    ctx.clip();

    // Bottom stripe accent (AbsentMotion TextBarStripe / LayerBarStripe style)
    ctx.fillStyle = pal.stripe;
    ctx.fillRect(x, y + h - 4, w, 4);

    // Media overlays: filmstrip for video, waveform for audio/voice
    if ((track.kind === "main" || seg.type === "video") && seg.sourcePath) {
      this._drawVideoFilmstripInsideBar(ctx, seg, x, y, w, h - 4);
    } else if ((track.kind === "voice" || track.kind === "audio" || seg.type === "voice" || seg.type === "audio") && seg.sourcePath) {
      this._drawAudioWaveInsideBar(ctx, seg, x, y, w, h - 4, pal.accent);
    }

    // Label text with left clip
    if (w >= 26) {
      const title = segmentDisplayTitle(track, seg);
      ctx.font = "600 11.5px 'Inter', 'Segoe UI', sans-serif";
      ctx.textBaseline = "middle";
      if (track.kind === "main" || seg.type === "video") {
        // Dark pill behind filename so filmstrip stays readable
        const textW = Math.min(w - 14, ctx.measureText(title).width + 10);
        ctx.fillStyle = "rgba(14, 15, 18, 0.72)";
        roundRectPath(ctx, x + 5, y + 4, textW, 17, 4);
        ctx.fill();
        ctx.fillStyle = pal.text;
        ctx.fillText(title, x + 10, y + 13, Math.max(10, w - 18));
      } else {
        ctx.fillStyle = pal.text;
        ctx.fillText(title, x + 7, y + Math.min(14, h * 0.45), Math.max(10, w - 14));
      }
    }

    // Keyframe diamond markers (Gold)
    const kfs = seg.keyframes || {};
    const kfTimes = new Set();
    for (const propList of Object.values(kfs)) {
      if (!Array.isArray(propList)) continue;
      for (const kf of propList) {
        if (Number.isFinite(kf?.time)) kfTimes.add(kf.time);
      }
    }
    if (kfTimes.size > 0) {
      ctx.fillStyle = AM_PALETTE.gold;
      ctx.strokeStyle = AM_PALETTE.deepest;
      ctx.lineWidth = 1;
      for (const kt of kfTimes) {
        const kx = x + Math.max(4, Math.min(w - 4, kt * this.pxPerSec));
        const ky = y + h - 7;
        ctx.beginPath();
        ctx.moveTo(kx, ky - 4);
        ctx.lineTo(kx + 4, ky);
        ctx.lineTo(kx, ky + 4);
        ctx.lineTo(kx - 4, ky);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }

    ctx.restore();

    // Selection outline & trim grips
    if (isSelected) {
      const isTrimWarn =
        this._dragState?.mode === "trim" &&
        this._dragState.segId === seg.id &&
        this._dragState.hitLimit;
      const borderCol = isTrimWarn ? AM_PALETTE.warning : AM_PALETTE.onDark;
      const gripCol = isTrimWarn ? AM_PALETTE.warning : AM_PALETTE.accent;

      ctx.save();
      roundRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, 6);
      ctx.strokeStyle = borderCol;
      ctx.lineWidth = 1.75;
      ctx.stroke();

      if (w >= 18) {
        ctx.fillStyle = gripCol;
        roundRectPath(ctx, x + 2, y + 4, 4, h - 8, 2);
        ctx.fill();
        roundRectPath(ctx, x + w - 6, y + 4, 4, h - 8, 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  _drawVideoFilmstripInsideBar(ctx, seg, x, y, w, h) {
    const path = seg.sourcePath;
    if (!path) return;
    let entry = this._filmstripCache.get(path);
    if (!entry) {
      entry = { state: "loading", imgs: [] };
      this._filmstripCache.set(path, entry);
      const invokeFn = window.__TAURI__?.core?.invoke;
      if (typeof invokeFn === "function") {
        invokeFn("get_video_filmstrip", { videoPath: path, count: 14 })
          .then((list) => {
            if (!Array.isArray(list) || list.length === 0) {
              entry.state = "empty";
              return;
            }
            const loadedImgs = [];
            let remaining = list.length;
            list.forEach((raw, idx) => {
              const img = new Image();
              img.onload = () => {
                loadedImgs[idx] = img;
                remaining -= 1;
                if (remaining === 0) {
                  entry.imgs = loadedImgs.filter(Boolean);
                  entry.state = entry.imgs.length > 0 ? "ready" : "empty";
                  this._requestDraw();
                }
              };
              img.onerror = () => {
                remaining -= 1;
                if (remaining === 0) {
                  entry.imgs = loadedImgs.filter(Boolean);
                  entry.state = entry.imgs.length > 0 ? "ready" : "empty";
                  this._requestDraw();
                }
              };
              img.src = toImgSrc(raw);
            });
          })
          .catch(() => {
            entry.state = "error";
          });
      } else {
        entry.state = "empty";
      }
    }

    if (entry.state !== "ready" || entry.imgs.length === 0) return;

    const tileW = Math.max(36, Math.round(h * (16 / 9)));
    const count = Math.ceil(w / tileW);
    ctx.save();
    ctx.globalAlpha *= 0.62;
    for (let i = 0; i < count; i++) {
      const tx = x + i * tileW;
      const ratio = count > 1 ? i / count : 0;
      const img = entry.imgs[Math.min(entry.imgs.length - 1, Math.floor(ratio * entry.imgs.length))];
      if (img && img.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, tx, y, tileW, h);
      }
    }
    ctx.restore();
  }

  _drawAudioWaveInsideBar(ctx, seg, x, y, w, h, waveColor) {
    const path = seg.sourcePath;
    if (!path) return;
    let entry = this._waveCache.get(path);
    if (!entry) {
      entry = { state: "queued", bins: [] };
      this._waveCache.set(path, entry);
      this._waveQueue.push(path);
      this._drainWaveQueue();
    }

    const bins = entry.state === "ready" ? entry.bins : null;
    if (!bins || bins.length === 0) return;

    const stepPx = 3;
    const numCols = Math.max(1, Math.floor(w / stepPx));
    const midY = y + h * 0.54;
    const maxAmp = Math.max(4, h * 0.38);

    ctx.fillStyle = waveColor;
    ctx.save();
    ctx.globalAlpha *= 0.85;
    for (let i = 0; i < numCols; i++) {
      const bIdx = Math.min(bins.length - 1, Math.floor((i / numCols) * bins.length));
      const amp = Math.max(0.08, Math.min(1, Number(bins[bIdx]) || 0)) * maxAmp;
      const bx = x + i * stepPx;
      ctx.fillRect(bx, midY - amp, 2, amp * 2);
    }
    ctx.restore();
  }

  _drainWaveQueue() {
    const invokeFn = window.__TAURI__?.core?.invoke;
    if (typeof invokeFn !== "function") return;
    while (this._waveActive < 4 && this._waveQueue.length > 0) {
      const wavPath = this._waveQueue.shift();
      const entry = this._waveCache.get(wavPath);
      if (!entry || entry.state !== "queued") continue;
      entry.state = "loading";
      this._waveActive += 1;
      invokeFn("analyze_wav_peaks", { wavPath, bucketCount: 120 })
        .then((res) => {
          if (res && Array.isArray(res.bins) && res.bins.length > 0) {
            entry.bins = res.bins;
            entry.state = "ready";
            this._requestDraw();
          } else {
            entry.state = "empty";
          }
        })
        .catch(() => {
          entry.state = "error";
        })
        .finally(() => {
          this._waveActive = Math.max(0, this._waveActive - 1);
          this._drainWaveQueue();
        });
    }
  }

  _drawDeskRuler(ctx, width, fps, markers) {
    ctx.fillStyle = AM_PALETTE.well;
    ctx.fillRect(this.headerWidth, 0, width - this.headerWidth, RULER_H);
    ctx.fillStyle = AM_PALETTE.line;
    ctx.fillRect(this.headerWidth, RULER_H - 1, width - this.headerWidth, 1);

    ctx.save();
    ctx.beginPath();
    ctx.rect(this.headerWidth, 0, width - this.headerWidth, RULER_H);
    ctx.clip();

    const { major, minor } = deskRulerSteps(this.pxPerSec);
    const laneW = Math.max(100, width - this.headerWidth);
    const startSec = Math.max(0, Math.floor(xToTime(0, this.pxPerSec, this.scrollX) / major) * major);
    const endSec = xToTime(laneW, this.pxPerSec, this.scrollX) + major;

    if (minor != null && minor > 0) {
      ctx.strokeStyle = AM_PALETTE.button;
      ctx.lineWidth = 1;
      for (let t = startSec; t <= endSec; t += minor) {
        const rx = Math.round(this.headerWidth + timeToX(t, this.pxPerSec, this.scrollX)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(rx, RULER_H - 7);
        ctx.lineTo(rx, RULER_H);
        ctx.stroke();
      }
    }

    ctx.strokeStyle = AM_PALETTE.fieldHi;
    ctx.fillStyle = AM_PALETTE.onDarkDim;
    ctx.font = "500 10.5px 'JetBrains Mono', 'Consolas', monospace";
    ctx.textBaseline = "top";
    ctx.lineWidth = 1;

    for (let t = startSec; t <= endSec; t += major) {
      const rx = Math.round(this.headerWidth + timeToX(t, this.pxPerSec, this.scrollX)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(rx, RULER_H - 14);
      ctx.lineTo(rx, RULER_H);
      ctx.stroke();
      ctx.fillText(deskRulerLabel(t, major), rx + 4, 5);
    }

    // Bookmark diamonds on ruler
    for (const bm of markers) {
      const t = Number(bm.time ?? bm);
      if (!Number.isFinite(t)) continue;
      const bx = this.headerWidth + timeToX(t, this.pxPerSec, this.scrollX);
      ctx.fillStyle = AM_PALETTE.bookmark;
      ctx.beginPath();
      ctx.moveTo(bx, RULER_H - 11);
      ctx.lineTo(bx + 5, RULER_H - 6);
      ctx.lineTo(bx, RULER_H - 1);
      ctx.lineTo(bx - 5, RULER_H - 6);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }

  _drawTrackHeader(ctx, rm, isLifted) {
    const { track, y, h } = rm;
    const pillX = HEADER_PAD_X;
    const pillY = y + 3;
    const pillW = Math.max(60, this.headerWidth - HEADER_PAD_X * 2 - 4);
    const pillH = Math.max(20, h - 6);

    const rowRect = { x: pillX, y: pillY, w: pillW, h: pillH };
    const eyeRect = { x: pillX + pillW - 22, y: pillY + (pillH - 18) * 0.5, w: 18, h: 18 };
    const lockRect = { x: eyeRect.x - 20, y: eyeRect.y, w: 18, h: 18 };

    this._layout.headerHits.push({
      track,
      rowRect,
      eyeRect,
      lockRect,
      visualIndex: rm.visualIndex,
    });

    ctx.save();
    if (isLifted) {
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 4;
    }

    roundRectPath(ctx, pillX, pillY, pillW, pillH, 7);
    ctx.fillStyle = isLifted
      ? AM_PALETTE.field
      : this.store.selectedTrackId === track.id
      ? AM_PALETTE.panelInset
      : AM_PALETTE.panel;
    ctx.fill();

    ctx.strokeStyle = isLifted || this.store.selectedTrackId === track.id ? AM_PALETTE.fieldHi : AM_PALETTE.line;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    // Colored kind indicator bar on left of pill
    const pal = segmentColors(track, null);
    ctx.fillStyle = pal.fill;
    roundRectPath(ctx, pillX + 3, pillY + 6, 3.5, pillH - 12, 2);
    ctx.fill();

    // Track Name
    ctx.fillStyle = track.hidden || track.muted ? AM_PALETTE.inactive : AM_PALETTE.onDark;
    ctx.font = "600 11.5px 'Inter', 'Segoe UI', sans-serif";
    ctx.textBaseline = "middle";
    const labelMaxW = Math.max(24, lockRect.x - (pillX + 12) - 4);
    ctx.fillText(track.name || track.kind, pillX + 12, pillY + pillH * 0.5, labelMaxW);

    // Lock Icon
    const isMain = track.kind === "main";
    const lockMode = isMain
      ? this.store.project?.timeline?.unlockMainTrack
        ? track.lockMode || "unlocked"
        : "locked"
      : track.lockMode || (track.locked ? "locked" : "unlocked");
    ctx.fillStyle =
      lockMode === "locked"
        ? AM_PALETTE.accent
        : lockMode === "timing"
        ? AM_PALETTE.gold
        : AM_PALETTE.inactive;
    ctx.font = "11px 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(lockMode === "locked" ? "🔒" : lockMode === "timing" ? "⏱" : "🔓", lockRect.x + 9, lockRect.y + 9);

    // Eye / Mute Icon
    const isAudio = track.kind === "voice" || track.kind === "audio";
    const isOff = isAudio ? Boolean(track.muted) : Boolean(track.hidden);
    ctx.fillStyle = isOff ? AM_PALETTE.warning : AM_PALETTE.onDarkDim;
    ctx.fillText(isAudio ? (isOff ? "🔇" : "🔊") : isOff ? "🚫" : "👁", eyeRect.x + 9, eyeRect.y + 9);
    ctx.textAlign = "left";
  }

  _drawHeaderCorner(ctx, trackCount) {
    ctx.fillStyle = AM_PALETTE.well;
    ctx.fillRect(0, 0, this.headerWidth, RULER_H);
    ctx.fillStyle = AM_PALETTE.line;
    ctx.fillRect(0, RULER_H - 1, this.headerWidth, 1);

    ctx.fillStyle = AM_PALETTE.faint;
    ctx.font = "700 10px 'Inter', 'Segoe UI', sans-serif";
    ctx.textBaseline = "middle";
    ctx.fillText("LAYERS", 12, RULER_H * 0.5);

    // Layer count badge
    ctx.fillStyle = AM_PALETTE.panelInset;
    roundRectPath(ctx, 64, 8, 24, 16, 4);
    ctx.fill();
    ctx.fillStyle = AM_PALETTE.caption;
    ctx.font = "600 10px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText(String(trackCount), 76, RULER_H * 0.5 + 0.5);
    ctx.textAlign = "left";

    // Current timecode miniature badge
    const tc = timecode(nearestFrame(this.playheadSec, this._fps()), this._fps());
    ctx.fillStyle = AM_PALETTE.accent;
    ctx.font = "600 10.5px 'JetBrains Mono', monospace";
    ctx.textAlign = "right";
    ctx.fillText(tc, this.headerWidth - 10, RULER_H * 0.5 + 0.5);
    ctx.textAlign = "left";
  }

  _drawPlayhead(ctx, width, height, fps) {
    const px = this.headerWidth + timeToX(this.playheadSec, this.pxPerSec, this.scrollX);
    if (px < this.headerWidth - 40 || px > width + 40) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(this.headerWidth, 0, width - this.headerWidth, height);
    ctx.clip();

    // Vertical beam
    ctx.strokeStyle = AM_PALETTE.accent;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.moveTo(px, RULER_H - 4);
    ctx.lineTo(px, height);
    ctx.stroke();

    // AbsentMotion notched timecode cap in ruler
    const tc = timecode(nearestFrame(this.playheadSec, fps), fps);
    ctx.font = "700 10px 'JetBrains Mono', monospace";
    const capW = Math.max(46, ctx.measureText(tc).width + 10);
    const capX = px - capW * 0.5;
    const capY = 12;
    const capH = 16;

    ctx.fillStyle = AM_PALETTE.accent;
    roundRectPath(ctx, capX, capY, capW, capH, 4);
    ctx.fill();

    // Bottom notch pointer
    ctx.beginPath();
    ctx.moveTo(px - 4, capY + capH);
    ctx.lineTo(px + 4, capY + capH);
    ctx.lineTo(px, capY + capH + 4);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = AM_PALETTE.deepest;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(tc, px, capY + capH * 0.5 + 0.5);
    ctx.textAlign = "left";

    ctx.restore();
  }

  _drawScrollbars(ctx, width, height, laneW) {
    // Horizontal overlay scrollbar
    if (this._layout.maxScrollX > 0) {
      const trackX = this.headerWidth + 4;
      const trackY = height - SCROLLBAR_THICK - 2;
      const trackW = Math.max(20, width - this.headerWidth - SCROLLBAR_THICK - 8);
      const ratio = Math.min(1, laneW / this._layout.contentW);
      const thumbW = Math.max(28, trackW * ratio);
      const scrollRatio = this.scrollX / this._layout.maxScrollX;
      const thumbX = trackX + scrollRatio * (trackW - thumbW);

      this._layout.hBarTrackRect = { x: trackX, y: trackY - 2, w: trackW, h: SCROLLBAR_THICK + 4 };
      this._layout.hBarRect = { x: thumbX, y: trackY, w: thumbW, h: SCROLLBAR_THICK };

      ctx.fillStyle = "rgba(26, 28, 33, 0.55)";
      roundRectPath(ctx, trackX, trackY, trackW, SCROLLBAR_THICK, 4);
      ctx.fill();

      ctx.fillStyle = AM_PALETTE.chosen;
      roundRectPath(ctx, thumbX, trackY, thumbW, SCROLLBAR_THICK, 4);
      ctx.fill();
    } else {
      this._layout.hBarTrackRect = null;
      this._layout.hBarRect = null;
    }

    // Vertical overlay scrollbar
    if (this._layout.maxScrollY > 0) {
      const trackX = width - SCROLLBAR_THICK - 2;
      const trackY = RULER_H + 4;
      const trackH = Math.max(20, height - RULER_H - SCROLLBAR_THICK - 8);
      const ratio = Math.min(1, (height - RULER_H) / this._layout.contentH);
      const thumbH = Math.max(24, trackH * ratio);
      const scrollRatio = this.scrollY / this._layout.maxScrollY;
      const thumbY = trackY + scrollRatio * (trackH - thumbH);

      this._layout.vBarTrackRect = { x: trackX - 2, y: trackY, w: SCROLLBAR_THICK + 4, h: trackH };
      this._layout.vBarRect = { x: trackX, y: thumbY, w: SCROLLBAR_THICK, h: thumbH };

      ctx.fillStyle = "rgba(26, 28, 33, 0.55)";
      roundRectPath(ctx, trackX, trackY, SCROLLBAR_THICK, trackH, 4);
      ctx.fill();

      ctx.fillStyle = AM_PALETTE.chosen;
      roundRectPath(ctx, trackX, thumbY, SCROLLBAR_THICK, thumbH, 4);
      ctx.fill();
    } else {
      this._layout.vBarTrackRect = null;
      this._layout.vBarRect = null;
    }
  }
}
