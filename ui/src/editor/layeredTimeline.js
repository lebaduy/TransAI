// Multi-Layer Interactive CapCut Desktop Timeline
// Renders 1 track row per Layer from EditorStore, supports filmstrip cache, magnetic snap,
// vertical drag across tracks / onto between-track gaps to spawn new layers, reorder zIndex,
// marquee selection, trim handles, and right-click context menu.

import {
  cloneProject,
  evaluateKeyframeTrack,
  getTracksForTimelineDisplay,
  moveSegmentBetweenTracks,
  pruneEmptyTracks,
  recomputeTimeline,
  removeSegments,
  reorderTrackLayer,
  snapToFrame,
  addSegmentWithLayerRule,
} from "./model.js";
import { getEffectDef } from "./effects/registry.js";

function fileNameFromPath(p) {
  if (!p) return "Clip";
  const parts = String(p).replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || "Clip";
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function toAssetUrl(filePath) {
  if (!filePath) return "";
  try {
    const tauri = window.__TAURI__;
    if (tauri?.core?.convertFileSrc) return tauri.core.convertFileSrc(filePath);
  } catch (_) {}
  const norm = String(filePath).replace(/\\/g, "/");
  return `asset://localhost/${encodeURIComponent(norm).replace(/%2F/g, "/")}`;
}

export class LayeredTimeline {
  constructor(store) {
    this.store = store;
    this.snapEnabled = true;
    this.zoomPct = 100;
    this._pxPerSec = 24;
    this._filmstripCache = new Map(); // sourcePath -> string[] URLs
    this._filmstripLoading = new Set();
    this._rowMetrics = []; // { track, top, bottom, height, visualIdx }
    this._contextSegId = null;
    this._playheadSec = 0;
  }

  init() {
    this._headersEl = document.getElementById("layered-tl-headers");
    this._viewportEl = document.getElementById("layered-tl-viewport");
    this._canvasEl = document.getElementById("layered-tl-canvas");
    this._rulerEl = document.getElementById("layered-tl-ruler");
    this._rowsEl = document.getElementById("layered-tl-rows");
    this._marqueeEl = document.getElementById("layered-tl-marquee");
    this._snapLineEl = document.getElementById("layered-tl-snap-line");
    this._dropLineEl = document.getElementById("layered-tl-drop-line");
    this._playheadEl = document.getElementById("layered-tl-playhead");
    this._playheadCapEl = document.getElementById("layered-tl-playhead-cap");
    this._ctxMenuEl = document.getElementById("nle-context-menu");

    this._syncScroll();
    this._bindRulerAndPlayhead();
    this._bindMarqueeAndEmptyClick();
    this._bindZoomControls();
    this._bindToolbarControls();
    this._bindContextMenu();
    this._bindShortcuts();

    this.store.subscribe((_proj, meta) => {
      this.render();
      if (meta?.reason !== "drag-move") {
        this._updateToolbarStates();
      }
    });

    window.addEventListener("dub:playhead", (ev) => {
      const t = ev.detail?.sec;
      if (Number.isFinite(t)) {
        this._playheadSec = Math.max(0, t);
        this._positionPlayhead();
      }
    });

    const videoEl = document.getElementById("preview-video");
    if (videoEl) {
      videoEl.addEventListener("timeupdate", () => {
        this._playheadSec = Number(videoEl.currentTime) || 0;
        this._positionPlayhead();
      });
    }

    this.render();
    this._updateToolbarStates();
  }

  getPxPerSec() {
    return this._pxPerSec;
  }

  setZoomPct(pct) {
    this.zoomPct = Math.max(25, Math.min(800, Math.round(pct)));
    this._pxPerSec = 22 * (this.zoomPct / 100);
    const slider = document.getElementById("tl-zoom-slider");
    const lbl = document.getElementById("tl-zoom-label");
    if (slider) {
      if (Number(slider.min || 100) > 25) slider.min = "25";
      slider.value = String(this.zoomPct);
    }
    if (lbl) lbl.textContent = `${this.zoomPct}%`;
    this.render();
  }

  fitToViewport() {
    if (!this._viewportEl) return;
    const dur = Math.max(10, Number(this.store.project?.timeline?.duration || 30));
    const usableW = Math.max(280, this._viewportEl.clientWidth - 48);
    const targetPxPerSec = usableW / dur;
    const targetPct = Math.round((targetPxPerSec / 22) * 100);
    if (window.dubAppBridge?.setZoomPct) {
      window.dubAppBridge.setZoomPct(targetPct);
    } else {
      this.setZoomPct(targetPct);
    }
    this._viewportEl.scrollLeft = 0;
  }

  _getCurrentPlayhead() {
    if (window.dubAppBridge?.getPlayheadSec) return window.dubAppBridge.getPlayheadSec();
    return this._playheadSec || 0;
  }

  _seekTo(sec) {
    const s = Math.max(0, sec);
    this._playheadSec = s;
    this._positionPlayhead();
    if (window.dubAppBridge?.seekTo) {
      window.dubAppBridge.seekTo(s);
    } else {
      const v = document.getElementById("preview-video");
      if (v) v.currentTime = s;
      window.dispatchEvent(new CustomEvent("dub:playhead", { detail: { sec: s } }));
    }
  }

  _syncScroll() {
    if (!this._viewportEl || !this._headersEl) return;
    this._viewportEl.addEventListener("scroll", () => {
      this._headersEl.scrollTop = this._viewportEl.scrollTop;
    });
    this._headersEl.addEventListener(
      "wheel",
      (ev) => {
        this._viewportEl.scrollTop += ev.deltaY;
      },
      { passive: true },
    );
  }

  _bindZoomControls() {
    const btnFit = document.getElementById("btn-zoom-fit");
    btnFit?.addEventListener("dblclick", () => this.fitToViewport());

    window.addEventListener("dub:zoom", (ev) => {
      const pct = Number(ev.detail?.zoomPct);
      if (Number.isFinite(pct) && pct !== this.zoomPct) {
        this.setZoomPct(pct);
      }
    });

    this._viewportEl?.addEventListener(
      "wheel",
      (ev) => {
        if (ev.ctrlKey || ev.metaKey) {
          ev.preventDefault();
          const rect = this._viewportEl.getBoundingClientRect();
          const cursorOffsetX = ev.clientX - rect.left;
          const timeAtCursor = (this._viewportEl.scrollLeft + cursorOffsetX) / this._pxPerSec;
          const factor = ev.deltaY < 0 ? 1.18 : 0.84;
          const nextPct = Math.max(25, Math.min(800, Math.round(this.zoomPct * factor)));
          if (window.dubAppBridge?.setZoomPct) {
            window.dubAppBridge.setZoomPct(nextPct);
          } else {
            this.setZoomPct(nextPct);
          }
          this._viewportEl.scrollLeft = Math.max(0, timeAtCursor * this._pxPerSec - cursorOffsetX);
        }
      },
      { passive: false },
    );
  }

  _bindRulerAndPlayhead() {
    const startScrub = (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      const updateAt = (clientX) => {
        if (!this._viewportEl) return;
        const rect = this._viewportEl.getBoundingClientRect();
        const x = clientX - rect.left + this._viewportEl.scrollLeft;
        const fps = this.store.project?.timeline?.fps || 30;
        const sec = snapToFrame(Math.max(0, x / this._pxPerSec), fps);
        this._seekTo(sec);
      };
      updateAt(ev.clientX);
      const onMove = (me) => updateAt(me.clientX);
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    this._rulerEl?.addEventListener("pointerdown", startScrub);
    this._playheadCapEl?.addEventListener("pointerdown", startScrub);
  }

  _bindMarqueeAndEmptyClick() {
    this._rowsEl?.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      if (ev.target.closest(".nle-seg")) return;
      if (!this._viewportEl || !this._rowsEl) return;

      const rowsRect = this._rowsEl.getBoundingClientRect();
      const startX = ev.clientX - rowsRect.left;
      const startY = ev.clientY - rowsRect.top;
      let dragging = false;

      if (!ev.ctrlKey && !ev.metaKey) {
        this.store.clearSelection();
      }

      const onMove = (me) => {
        const curX = me.clientX - rowsRect.left;
        const curY = me.clientY - rowsRect.top;
        if (!dragging && (Math.abs(curX - startX) > 5 || Math.abs(curY - startY) > 5)) {
          dragging = true;
          if (this._marqueeEl) this._marqueeEl.classList.remove("hidden");
        }
        if (!dragging || !this._marqueeEl) return;
        const left = Math.min(startX, curX);
        const top = Math.min(startY, curY);
        const width = Math.abs(curX - startX);
        const height = Math.abs(curY - startY);
        this._marqueeEl.style.left = `${left}px`;
        this._marqueeEl.style.top = `${top}px`;
        this._marqueeEl.style.width = `${width}px`;
        this._marqueeEl.style.height = `${height}px`;

        const minT = left / this._pxPerSec;
        const maxT = (left + width) / this._pxPerSec;
        const picked = [];
        for (const m of this._rowMetrics) {
          if (m.track.locked) continue;
          if (m.bottom < top || m.top > top + height) continue;
          for (const seg of m.track.segments) {
            if (seg.start + seg.duration >= minT && seg.start <= maxT) {
              picked.push(seg.id);
            }
          }
        }
        this.store.setSelectedSegments(picked);
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (this._marqueeEl) this._marqueeEl.classList.add("hidden");
        if (!dragging) {
          const fps = this.store.project?.timeline?.fps || 30;
          const sec = snapToFrame(Math.max(0, startX / this._pxPerSec), fps);
          this._seekTo(sec);
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  _bindToolbarControls() {
    document.getElementById("btn-tl-magnet")?.addEventListener("click", () => {
      this.store.dispatch((draft) => {
        draft.timeline.mainTrackMagnet = !draft.timeline.mainTrackMagnet;
      }, "Bật/tắt Main Track Magnet");
    });

    document.getElementById("btn-tl-snap")?.addEventListener("click", () => {
      this.snapEnabled = !this.snapEnabled;
      this._updateToolbarStates();
    });

    document.getElementById("btn-tl-linkage")?.addEventListener("click", () => {
      this.store.dispatch((draft) => {
        draft.timeline.linkageEnabled = !draft.timeline.linkageEnabled;
      }, "Bật/tắt Linkage");
    });

    document.getElementById("btn-tl-select-all")?.addEventListener("click", () => {
      const ids = [];
      for (const tr of this.store.project?.timeline?.tracks || []) {
        if (tr.locked) continue;
        for (const seg of tr.segments) ids.push(seg.id);
      }
      this.store.setSelectedSegments(ids);
    });

    document.getElementById("btn-tl-duplicate")?.addEventListener("click", () => {
      const firstId = Array.from(this.store.selectedSegmentIds)[0];
      if (firstId) this._runLayerAction("duplicate", firstId);
    });

    document.getElementById("btn-tl-delete-selected")?.addEventListener("click", () => {
      this.deleteCurrentSelectionOrLegacy();
    });
  }

  splitAtPlayheadSmart() {
    const firstId = Array.from(this.store.selectedSegmentIds)[0];
    if (firstId) {
      const found = this._findTrackBySegId(firstId);
      if (found && !found.track.locked && found.track.kind !== "main") {
        const t = this._getCurrentPlayhead();
        if (t > found.seg.start + 0.15 && t < found.seg.start + found.seg.duration - 0.15) {
          this._splitSegmentAtPlayhead(firstId);
          return;
        }
      }
    }
    window.dubAppBridge?.splitMainAtPlayhead?.();
  }

  deleteCurrentSelectionOrLegacy() {
    const ids = Array.from(this.store.selectedSegmentIds);
    if (ids.length === 1) {
      const found = this._findTrackBySegId(ids[0]);
      if (found?.track?.kind === "main" && window.dubAppBridge?.deleteSelectedVideoClip) {
        window.dubAppBridge.deleteSelectedVideoClip();
        return;
      }
    }
    if (ids.length > 0) {
      this._deleteCurrentSelection();
      return;
    }
    window.dubAppBridge?.deleteLegacySelection?.();
  }

  _updateToolbarStates() {
    const tl = this.store.project?.timeline;
    const mag = document.getElementById("btn-tl-magnet");
    const snap = document.getElementById("btn-tl-snap");
    const link = document.getElementById("btn-tl-linkage");
    if (mag) {
      mag.classList.toggle("active-toggle", Boolean(tl?.mainTrackMagnet));
      mag.classList.toggle("is-active", Boolean(tl?.mainTrackMagnet));
    }
    if (snap) {
      snap.classList.toggle("active-toggle", Boolean(this.snapEnabled));
      snap.classList.toggle("is-active", Boolean(this.snapEnabled));
    }
    if (link) {
      link.classList.toggle("active-toggle", Boolean(tl?.linkageEnabled));
      link.classList.toggle("is-active", Boolean(tl?.linkageEnabled));
    }
    const hasSel = this.store.selectedSegmentIds.size > 0;
    const dupBtn = document.getElementById("btn-tl-duplicate");
    if (dupBtn) dupBtn.disabled = !hasSel;
    const delBtn = document.getElementById("btn-tl-delete-selected");
    if (delBtn && hasSel) {
      delBtn.disabled = false;
    }
  }

  _bindContextMenu() {
    if (this._ctxMenuEl && !this._ctxMenuEl.children.length) {
      this._ctxMenuEl.innerHTML = `
        <button class="ws-menu-item" type="button" data-ctx="bring-up">↑ Đưa lên 1 lớp (Ctrl+])</button>
        <button class="ws-menu-item" type="button" data-ctx="send-down">↓ Đưa xuống 1 lớp (Ctrl+[)</button>
        <button class="ws-menu-item" type="button" data-ctx="bring-top">⤒ Lên trên cùng (Ctrl+Shift+])</button>
        <button class="ws-menu-item" type="button" data-ctx="send-bottom">⤓ Xuống dưới cùng (Ctrl+Shift+[)</button>
        <div class="ws-menu-divider"></div>
        <button class="ws-menu-item" type="button" data-ctx="split-here">✂ Tách tại kim đỏ (Ctrl+B)</button>
        <button class="ws-menu-item" type="button" data-ctx="duplicate">⧉ Nhân bản sang Layer mới (Ctrl+D)</button>
        <div class="ws-menu-divider"></div>
        <button class="ws-menu-item" type="button" data-ctx="delete">🗑 Xóa (Delete)</button>
      `;
    }

    document.addEventListener("pointerdown", (ev) => {
      if (this._ctxMenuEl && !this._ctxMenuEl.classList.contains("hidden") && !this._ctxMenuEl.contains(ev.target)) {
        this._ctxMenuEl.classList.add("hidden");
      }
    });

    this._ctxMenuEl?.addEventListener("click", (ev) => {
      const item = ev.target.closest("[data-ctx]");
      if (!item) return;
      const action = item.dataset.ctx;
      const segId = this._contextSegId || Array.from(this.store.selectedSegmentIds)[0];
      this._ctxMenuEl.classList.add("hidden");
      if (!segId) return;
      this._runLayerAction(action, segId);
    });
  }

  _openContextMenu(clientX, clientY, segId) {
    if (!this._ctxMenuEl) return;
    this._contextSegId = segId;
    this.store.selectSegment(segId, false);
    this._ctxMenuEl.classList.remove("hidden");
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const mw = 230;
    const mh = 260;
    this._ctxMenuEl.style.left = `${Math.min(vw - mw - 8, Math.max(8, clientX))}px`;
    this._ctxMenuEl.style.top = `${Math.min(vh - mh - 8, Math.max(8, clientY))}px`;
  }

  _runLayerAction(action, segId) {
    const found = this._findTrackBySegId(segId);
    if (!found) return;
    const { track, seg } = found;

    if (action === "bring-up" || action === "send-down" || action === "bring-top" || action === "send-bottom") {
      const map = { "bring-up": "up", "send-down": "down", "bring-top": "top", "send-bottom": "bottom" };
      this.store.dispatch((draft) => {
        reorderTrackLayer(draft, track.id, map[action]);
      }, "Đổi thứ tự layer");
      return;
    }

    if (action === "duplicate") {
      this.store.dispatch((draft) => {
        const clone = cloneProject(seg);
        delete clone.id;
        clone.start = Math.max(0, Number(seg.start || 0) + 0.25);
        clone.extra = { ...(clone.extra || {}) };
        delete clone.extra.legacyBlurId;
        delete clone.extra.legacyCueIdx;
        addSegmentWithLayerRule(draft, clone, {});
        recomputeTimeline(draft);
      }, `Nhân bản ${seg.name || seg.type}`);
      return;
    }

    if (action === "split-here") {
      this._splitSegmentAtPlayhead(seg.id);
      return;
    }

    if (action === "delete") {
      this.store.selectSegment(seg.id, false);
      this._deleteCurrentSelection();
    }
  }

  _splitSegmentAtPlayhead(segId) {
    const found = this._findTrackBySegId(segId);
    if (!found) return;
    const { track, seg } = found;
    if (track.locked) return;
    if (track.kind === "main" && window.dubAppBridge?.splitMainAtPlayhead) {
      window.dubAppBridge.splitMainAtPlayhead();
      return;
    }
    const t = this._getCurrentPlayhead();
    const minSplit = seg.start + 0.15;
    const maxSplit = seg.start + seg.duration - 0.15;
    if (t <= minSplit || t >= maxSplit) return;

    const firstDur = snapToFrame(t - seg.start, this.store.project?.timeline?.fps || 30);
    const secondDur = Math.max(0.15, seg.duration - firstDur);
    this.store.dispatch((draft) => {
      const tr = draft.timeline.tracks.find((x) => x.id === track.id);
      const s = tr?.segments.find((x) => x.id === seg.id);
      if (!s) return;
      s.duration = firstDur;
      if (s.type === "video" || s.type === "audio") {
        s.outPoint = Number(s.inPoint || 0) + firstDur * Number(s.speed || 1);
      }
      const right = cloneProject(s);
      right.id = `seg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      right.start = s.start + firstDur;
      right.duration = secondDur;
      if (right.type === "video" || right.type === "audio") {
        right.inPoint = Number(s.outPoint || 0);
        right.outPoint = right.inPoint + secondDur * Number(right.speed || 1);
      }
      tr.segments.push(right);
      tr.segments.sort((a, b) => a.start - b.start);
      recomputeTimeline(draft);
    }, "Tách clip tại kim đỏ");
    this._syncLegacyStateIfNeeded();
  }

  _deleteCurrentSelection() {
    const ids = Array.from(this.store.selectedSegmentIds);
    if (!ids.length) return;
    const legacySelectedNonCustom = ids.filter((id) => {
      const f = this._findTrackBySegId(id);
      return f && ["main", "subtitle", "voice"].includes(f.track.kind);
    });

    this.store.dispatch((draft) => {
      removeSegments(draft, ids, { rippleAllTracks: false });
      pruneEmptyTracks(draft);
      recomputeTimeline(draft);
    }, `Xóa ${ids.length} clip/layer`);
    this.store.clearSelection();

    if (legacySelectedNonCustom.length > 0 || ids.some((id) => id.includes("blur"))) {
      this._syncLegacyStateIfNeeded();
    }
  }

  _bindShortcuts() {
    document.addEventListener("keydown", (ev) => {
      const tag = ev.target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || ev.target?.isContentEditable) return;

      const selIds = Array.from(this.store.selectedSegmentIds);
      const firstId = selIds[0];

      if ((ev.ctrlKey || ev.metaKey) && (ev.key === "]" || ev.key === "[")) {
        if (!firstId) return;
        ev.preventDefault();
        if (ev.shiftKey) {
          this._runLayerAction(ev.key === "]" ? "bring-top" : "send-bottom", firstId);
        } else {
          this._runLayerAction(ev.key === "]" ? "bring-up" : "send-down", firstId);
        }
        return;
      }

      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "b") {
        if (firstId) {
          ev.preventDefault();
          this._splitSegmentAtPlayhead(firstId);
        }
        return;
      }

      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "d") {
        if (firstId) {
          ev.preventDefault();
          this._runLayerAction("duplicate", firstId);
        }
        return;
      }

      if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === "n") {
        this.snapEnabled = !this.snapEnabled;
        this._updateToolbarStates();
        return;
      }

      if (ev.key === "Delete" || ev.key === "Backspace") {
        if (selIds.length > 0) {
          const hasNonMainOrEffect = selIds.some((id) => {
            const f = this._findTrackBySegId(id);
            return f && f.track.kind !== "main";
          });
          if (hasNonMainOrEffect) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            this._deleteCurrentSelection();
          }
        }
      }
    });
  }

  _syncLegacyStateIfNeeded() {
    if (window.dubAppBridge?.applyLayeredChangesToLegacyState) {
      window.dubAppBridge.applyLayeredChangesToLegacyState(this.store.extractLegacyState());
    }
  }

  _findTrackBySegId(segId) {
    for (const tr of this.store.project?.timeline?.tracks || []) {
      const seg = tr.segments.find((s) => s.id === segId);
      if (seg) return { track: tr, seg };
    }
    return null;
  }

  _ensureFilmstripForPath(sourcePath) {
    if (!sourcePath) return;
    if (this._filmstripCache.has(sourcePath) || this._filmstripLoading.has(sourcePath)) return;
    const tauriInvoke = window.__TAURI__?.core?.invoke;
    if (!tauriInvoke) return;
    this._filmstripLoading.add(sourcePath);
    tauriInvoke("get_video_filmstrip", { videoPath: sourcePath, count: 20 })
      .then((paths) => {
        if (Array.isArray(paths) && paths.length > 0) {
          this._filmstripCache.set(sourcePath, paths.map((p) => toAssetUrl(p)));
          this.render();
        }
      })
      .catch(() => {})
      .finally(() => this._filmstripLoading.delete(sourcePath));
  }

  render() {
    if (!this._headersEl || !this._rowsEl || !this._canvasEl) return;
    const project = this.store.project;
    if (!project || !project.timeline) return;

    const tl = project.timeline;
    const tracks = getTracksForTimelineDisplay(tl);
    const totalDur = Math.max(20, Number(tl.duration || 0) + 6);
    const viewportW = this._viewportEl?.clientWidth || 700;
    const canvasW = Math.max(viewportW, Math.ceil(totalDur * this._pxPerSec));
    this._canvasEl.style.width = `${canvasW}px`;

    // Layer badge counter in toolbar
    const layerCountEl = document.getElementById("nle-layer-count");
    if (layerCountEl) layerCountEl.textContent = String(tracks.length);
    const statPill = document.getElementById("timeline-stat-pill");
    if (statPill) statPill.textContent = `${tracks.length} layer`;
    this._updateToolbarStates();

    this._renderRuler(totalDur, canvasW);

    const headerFrag = document.createDocumentFragment();
    const rowsFrag = document.createDocumentFragment();
    this._rowMetrics = [];

    let curY = 0;
    const visualTrackCount = tracks.filter((t) => t.kind !== "audio" && t.kind !== "voice").length;
    let visCursor = 0;

    for (const track of tracks) {
      const h = track.height || (track.kind === "main" ? 56 : 36);
      const isVisual = track.kind !== "audio" && track.kind !== "voice";
      const myVisIdx = isVisual ? visualTrackCount - 1 - visCursor++ : -1;

      this._rowMetrics.push({ track, top: curY, bottom: curY + h, height: h, visualIdx: myVisIdx });
      curY += h;

      // Header row
      const hdr = this._buildTrackHeader(track, h, myVisIdx);
      headerFrag.appendChild(hdr);

      // Lane row
      const row = document.createElement("div");
      row.className = `nle-layer-row kind-${track.kind}${track.kind === "main" ? " is-main" : ""}${track.id === this.store.selectedTrackId ? " is-selected-track" : ""}${track.hidden ? " is-hidden" : ""}${track.locked ? " is-locked-track" : ""}`;
      row.dataset.trackId = track.id;
      row.dataset.kind = track.kind;
      row.style.height = `${h}px`;

      for (const seg of track.segments) {
        row.appendChild(this._buildSegmentNode(track, seg));
      }
      rowsFrag.appendChild(row);
    }

    this._headersEl.replaceChildren(headerFrag);
    this._rowsEl.replaceChildren(rowsFrag);
    this._positionPlayhead();
  }

  _renderRuler(totalDur, canvasW) {
    if (!this._rulerEl) return;
    const frag = document.createDocumentFragment();
    // Choose adaptive major tick step
    const candidates = [1, 2, 5, 10, 15, 30, 60, 120];
    let step = 10;
    for (const c of candidates) {
      if (c * this._pxPerSec >= 68) {
        step = c;
        break;
      }
    }
    const subStep = step >= 10 ? step / 5 : step >= 2 ? 1 : 0.5;
    for (let t = 0; t <= totalDur; t += subStep) {
      const x = Math.round(t * this._pxPerSec);
      if (x > canvasW) break;
      const isMajor = Math.abs((t / step) - Math.round(t / step)) < 0.001;
      const tick = document.createElement("div");
      tick.style.position = "absolute";
      tick.style.left = `${x}px`;
      tick.style.bottom = "0";
      tick.style.width = "1px";
      tick.style.height = isMajor ? "11px" : "5px";
      tick.style.background = isMajor ? "rgba(255,255,255,0.28)" : "rgba(255,255,255,0.12)";
      if (isMajor) {
        const lbl = document.createElement("span");
        lbl.textContent = formatClock(t);
        lbl.style.position = "absolute";
        lbl.style.left = "4px";
        lbl.style.bottom = "8px";
        lbl.style.fontSize = "10px";
        lbl.style.color = "rgba(244,239,230,0.62)";
        lbl.style.fontFamily = "Consolas, monospace";
        lbl.style.whiteSpace = "nowrap";
        tick.appendChild(lbl);
      }
      frag.appendChild(tick);
    }
    this._rulerEl.replaceChildren(frag);
  }

  _buildTrackHeader(track, heightPx, visualIdx) {
    const hdr = document.createElement("div");
    hdr.className = `nle-track-header kind-${track.kind}${track.kind === "main" ? " is-main" : ""}${track.id === this.store.selectedTrackId ? " is-selected" : ""}${track.hidden ? " is-hidden" : ""}`;
    hdr.dataset.trackId = track.id;
    hdr.style.height = `${heightPx}px`;

    const leftWrap = document.createElement("div");
    leftWrap.className = "nle-th-left";

    const tag = document.createElement("span");
    tag.className = "nle-th-icon";
    const icons = { main: "🎞", video: "📺", text: "T", subtitle: "💬", sticker: "😊", effect: "✦", filter: "🎨", adjust: "🎚", voice: "🎙", audio: "♪" };
    tag.textContent = icons[track.kind] || "•";
    leftWrap.appendChild(tag);

    const nameSpan = document.createElement("span");
    nameSpan.className = "nle-th-name";
    nameSpan.textContent = track.name || track.kind;
    nameSpan.title = `${track.name} (Nháy đúp để đổi tên • Kéo lên/xuống để đổi Z-Index)`;
    nameSpan.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      const inp = document.createElement("input");
      inp.type = "text";
      inp.value = track.name || "";
      inp.style.cssText = "width:100%;font-size:11px;background:#0a0a0c;color:#f4efe6;border:1px solid #c9a96e;border-radius:4px;padding:1px 4px;";
      nameSpan.replaceWith(inp);
      inp.focus();
      inp.select();
      const commit = () => {
        const val = inp.value.trim();
        if (val && val !== track.name) {
          this.store.dispatch((draft) => {
            const tr = draft.timeline.tracks.find((x) => x.id === track.id);
            if (tr) tr.name = val;
          }, "Đổi tên layer");
        } else {
          this.render();
        }
      };
      inp.addEventListener("blur", commit);
      inp.addEventListener("keydown", (ke) => {
        if (ke.key === "Enter") inp.blur();
        if (ke.key === "Escape") { inp.value = track.name || ""; inp.blur(); }
      });
    });
    leftWrap.appendChild(nameSpan);
    hdr.appendChild(leftWrap);

    // Quick toggle controls (Lock / Eye / Mute)
    const actions = document.createElement("div");
    actions.className = "nle-th-actions";

    const mkBtn = (glyph, active, title, onClick) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `nle-th-btn${active ? " active" : ""}`;
      b.textContent = glyph;
      b.title = title;
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onClick();
      });
      return b;
    };

    if (track.kind !== "audio" && track.kind !== "voice") {
      actions.appendChild(
        mkBtn(track.hidden ? "🚫" : "👁", track.hidden, "Ẩn/Hiện layer này", () => {
          this.store.dispatch((draft) => {
            const tr = draft.timeline.tracks.find((x) => x.id === track.id);
            if (tr) tr.hidden = !tr.hidden;
          }, "Ẩn/Hiện layer");
          this._syncLegacyStateIfNeeded();
          window.dubAppBridge?.onTrackToggleChange?.();
        }),
      );
    }

    if (track.kind === "main" || track.kind === "video" || track.kind === "voice" || track.kind === "audio") {
      actions.appendChild(
        mkBtn(track.muted ? "🔇" : "🔊", track.muted, "Tắt/Bật tiếng track", () => {
          this.store.dispatch((draft) => {
            const tr = draft.timeline.tracks.find((x) => x.id === track.id);
            if (tr) tr.muted = !tr.muted;
          }, "Tắt/bật tiếng track");
          window.dubAppBridge?.onTrackToggleChange?.();
        }),
      );
    }

    actions.appendChild(
      mkBtn(track.locked ? "🔒" : "🔓", track.locked, "Khóa track", () => {
        this.store.dispatch((draft) => {
          const tr = draft.timeline.tracks.find((x) => x.id === track.id);
          if (tr) tr.locked = !tr.locked;
        }, "Khóa/Mở khóa track");
      }),
    );

    hdr.appendChild(actions);

    // Drag header vertically to reorder visual Z-Index layers
    if (track.kind !== "main" && track.kind !== "audio" && track.kind !== "voice" && visualIdx >= 0) {
      hdr.style.cursor = "grab";
      hdr.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0 || ev.target.closest("button") || ev.target.tagName === "INPUT") return;
        this.store.selectTrack(track.id);
        const startY = ev.clientY;
        let dragging = false;
        let targetVisualIdx = visualIdx;
        const rowsRect = this._rowsEl?.getBoundingClientRect();

        const onMove = (me) => {
          if (!dragging && Math.abs(me.clientY - startY) > 6) {
            dragging = true;
            hdr.style.opacity = "0.5";
          }
          if (!dragging || !rowsRect) return;
          const relY = me.clientY - rowsRect.top;
          let bestVis = visualIdx;
          let dropY = 0;
          for (const m of this._rowMetrics) {
            if (m.visualIdx < 0 || m.track.kind === "main") continue;
            if (relY >= m.top && relY <= m.bottom) {
              bestVis = m.visualIdx;
              dropY = relY < (m.top + m.bottom) / 2 ? m.top : m.bottom;
              break;
            }
          }
          targetVisualIdx = bestVis;
          if (this._dropLineEl) {
            this._dropLineEl.classList.remove("hidden");
            this._dropLineEl.style.top = `${dropY}px`;
          }
        };

        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          hdr.style.opacity = "";
          if (this._dropLineEl) this._dropLineEl.classList.add("hidden");
          if (dragging && targetVisualIdx !== visualIdx) {
            this.store.dispatch((draft) => {
              reorderTrackLayer(draft, track.id, targetVisualIdx);
            }, "Đổi thứ tự layer");
          }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });
    } else {
      hdr.addEventListener("click", () => this.store.selectTrack(track.id));
    }

    return hdr;
  }

  _buildSegmentNode(track, seg) {
    const el = document.createElement("div");
    const isSelected = this.store.selectedSegmentIds.has(seg.id);
    const kindCls = track.kind === "main" ? "kind-main" : `kind-${seg.type}`;
    el.className = `nle-seg ${kindCls}${isSelected ? " is-selected" : ""}`;
    el.dataset.segId = seg.id;
    el.dataset.trackId = track.id;

    const leftPx = Math.max(0, Number(seg.start || 0) * this._pxPerSec);
    const widthPx = Math.max(12, Number(seg.duration || 0.2) * this._pxPerSec);
    el.style.left = `${leftPx}px`;
    el.style.width = `${widthPx}px`;

    // Filmstrip thumbnails on MAIN TRACK / PIP video clips
    const isMediaStrip = (seg.type === "video" || track.kind === "main") && seg.sourcePath && !/\.(png|jpe?g|webp|gif)$/i.test(seg.sourcePath);
    if (isMediaStrip) {
      this._ensureFilmstripForPath(seg.sourcePath);
      const thumbs = this._filmstripCache.get(seg.sourcePath);
      if (thumbs && thumbs.length > 0) {
        const strip = document.createElement("div");
        strip.className = "nle-seg-filmstrip";
        const thumbCount = Math.max(2, Math.min(40, Math.ceil(widthPx / 48)));
        const srcDur = Math.max(0.1, Number(seg.sourceDuration || seg.outPoint || seg.duration || 10));
        const inPt = Number(seg.inPoint || 0);
        const outPt = Number(seg.outPoint || inPt + seg.duration);
        for (let i = 0; i < thumbCount; i++) {
          const frac = (inPt + ((i + 0.5) / thumbCount) * (outPt - inPt)) / srcDur;
          const idx = Math.max(0, Math.min(thumbs.length - 1, Math.floor(frac * thumbs.length)));
          const img = document.createElement("img");
          img.src = thumbs[idx];
          img.draggable = false;
          img.alt = "";
          strip.appendChild(img);
        }
        el.appendChild(strip);
      }
    }

    // Header band / label pill (CapCut top strip on Main Track, clean row label on other layers)
    const band = document.createElement("div");
    if (track.kind === "main") band.className = "nle-seg-header-band";
    else band.style.cssText = "position:relative;z-index:2;display:flex;align-items:center;justify-content:space-between;width:100%;height:100%;padding:0 7px;gap:6px;pointer-events:none;";

    const lbl = document.createElement("span");
    lbl.className = "nle-seg-label";
    if (seg.type === "text" || seg.type === "subtitle") {
      lbl.textContent = seg.text || (seg.type === "subtitle" ? "Phụ đề" : "Text");
    } else if (seg.type === "effect" || seg.type === "filter" || seg.type === "adjust") {
      const def = seg.effectId ? getEffectDef(seg.effectId) : null;
      lbl.textContent = seg.name || def?.name || seg.effectId || seg.type;
    } else if (seg.type === "sticker") {
      const def = seg.effectId ? getEffectDef(seg.effectId) : null;
      const emoji = seg.extra?.emoji || def?.defaultParams?.emoji || "✨";
      lbl.textContent = `${emoji} ${seg.name || fileNameFromPath(seg.sourcePath) || "Sticker"}`;
    } else if (seg.type === "voice") {
      const spd = Number(seg.speed || 1).toFixed(2);
      lbl.textContent = `🎙 ${seg.name || ""}${spd}x`;
    } else if (seg.type === "audio") {
      lbl.textContent = `♪ ${seg.name || fileNameFromPath(seg.sourcePath)}`;
    } else {
      lbl.textContent = `${fileNameFromPath(seg.sourcePath)} (${Number(seg.duration).toFixed(1)}s)`;
    }
    band.appendChild(lbl);

    // Transition or Clip-Effects badge
    if (seg.transitionOut) {
      const trBadge = document.createElement("span");
      trBadge.className = "nle-seg-badge";
      trBadge.textContent = `⇄ ${seg.transitionOut.name || seg.transitionOut.id}`;
      band.appendChild(trBadge);
    } else if (Array.isArray(seg.clipEffects) && seg.clipEffects.length > 0) {
      const ceBadge = document.createElement("span");
      ceBadge.className = "nle-seg-badge";
      ceBadge.textContent = `fx×${seg.clipEffects.length}`;
      band.appendChild(ceBadge);
    }
    el.appendChild(band);

    // Trim handles (unless locked)
    if (!track.locked) {
      const hl = document.createElement("div");
      hl.className = "nle-seg-trim left";
      hl.addEventListener("pointerdown", (ev) => this._startTrimDrag(ev, track, seg, "left"));
      el.appendChild(hl);

      const hr = document.createElement("div");
      hr.className = "nle-seg-trim right";
      hr.addEventListener("pointerdown", (ev) => this._startTrimDrag(ev, track, seg, "right"));
      el.appendChild(hr);
    }

    // Context menu
    el.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this._openContextMenu(ev.clientX, ev.clientY, seg.id);
    });

    // Double click text/subtitle to focus editor
    el.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      this.store.selectSegment(seg.id, false);
      if (seg.type === "subtitle") {
        const legacyId = seg.extra?.legacySegId ?? seg.legacySegId;
        if (legacyId != null) window.dubAppBridge?.focusSubtitleRow?.(legacyId);
      } else if (seg.type === "text") {
        window.dispatchEvent(new CustomEvent("dub:focus-layer-inspector", { detail: { segId: seg.id } }));
      }
    });

    // Drag segment (horizontally + vertically onto tracks / between-track gaps)
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ev.target.closest(".nle-seg-trim")) return;
      ev.stopPropagation();
      if (track.locked) {
        this.store.selectSegment(seg.id, ev.ctrlKey || ev.metaKey);
        return;
      }
      this._startSegmentDrag(ev, track, seg);
    });

    return el;
  }

  _collectSnapPoints(excludeSegId) {
    const pts = [0, this._getCurrentPlayhead()];
    for (const tr of this.store.project?.timeline?.tracks || []) {
      for (const s of tr.segments) {
        if (s.id === excludeSegId) continue;
        pts.push(s.start, s.start + s.duration);
      }
    }
    return pts;
  }

  _applyMagneticSnap(rawTime, segDur, snapPts) {
    if (!this.snapEnabled) {
      if (this._snapLineEl) this._snapLineEl.classList.add("hidden");
      return rawTime;
    }
    const threshSec = 8 / this._pxPerSec;
    let bestSnapTime = null;
    let bestDelta = threshSec;
    let snappedPos = rawTime;

    for (const p of snapPts) {
      const dStart = Math.abs(rawTime - p);
      if (dStart < bestDelta) {
        bestDelta = dStart;
        snappedPos = p;
        bestSnapTime = p;
      }
      const dEnd = Math.abs(rawTime + segDur - p);
      if (dEnd < bestDelta) {
        bestDelta = dEnd;
        snappedPos = p - segDur;
        bestSnapTime = p;
      }
    }

    if (this._snapLineEl) {
      if (bestSnapTime !== null) {
        this._snapLineEl.classList.remove("hidden");
        this._snapLineEl.style.left = `${bestSnapTime * this._pxPerSec}px`;
      } else {
        this._snapLineEl.classList.add("hidden");
      }
    }
    return Math.max(0, snappedPos);
  }

  _startSegmentDrag(ev, track, seg) {
    const toggle = ev.ctrlKey || ev.metaKey;
    this.store.selectSegment(seg.id, toggle);

    // Sync selection hints to legacy Inspector / Toolbar
    if (track.kind === "main" && window.dubAppBridge?.selectLegacyVideoClip) {
      const clipIdx = track.segments.findIndex((s) => s.id === seg.id);
      if (clipIdx >= 0) window.dubAppBridge.selectLegacyVideoClip(clipIdx);
    } else if ((seg.extra?.legacySegId != null || seg.legacySegId != null) && window.dubAppBridge?.selectLegacyCueById) {
      window.dubAppBridge.selectLegacyCueById(seg.extra?.legacySegId ?? seg.legacySegId);
    } else if (seg.extra?.legacyCueIdx != null && window.dubAppBridge?.selectLegacyCue) {
      window.dubAppBridge.selectLegacyCue(seg.extra.legacyCueIdx);
    } else if ((seg.extra?.legacyBlurId || seg.legacyBlurId) && window.dubAppBridge?.selectLegacyBlur) {
      window.dubAppBridge.selectLegacyBlur(seg.extra?.legacyBlurId || seg.legacyBlurId);
    } else if (window.dubAppBridge?.selectLegacyVideoClip) {
      window.dubAppBridge.selectLegacyVideoClip(-1);
    }

    const startX = ev.clientX;
    const startY = ev.clientY;
    const origStart = Number(seg.start || 0);
    const snapPts = this._collectSnapPoints(seg.id);
    const fps = this.store.project?.timeline?.fps || 30;
    let began = false;
    let pendingDropTarget = null;

    const audioTrackCompat = (k1, k2) => {
      if (k1 === k2) return true;
      if ((k1 === "effect" || k1 === "filter" || k1 === "adjust") && k1 === k2) return true;
      return false;
    };

    const onMove = (me) => {
      const dx = me.clientX - startX;
      const dy = me.clientY - startY;
      if (!began && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        began = true;
        this.store.beginDrag(`Di chuyển ${seg.name || seg.type}`);
      }
      if (!began) return;

      const rawStart = Math.max(0, origStart + dx / this._pxPerSec);
      const snapped = snapToFrame(this._applyMagneticSnap(rawStart, seg.duration, snapPts), fps);

      // Vertical hover detection for track / gap move (non-main tracks)
      pendingDropTarget = null;
      if (track.kind !== "main" && this._rowsEl) {
        const rowsRect = this._rowsEl.getBoundingClientRect();
        const relY = me.clientY - rowsRect.top;
        let showDropLineY = null;

        for (const m of this._rowMetrics) {
          if (m.track.kind === "main" || m.track.locked) continue;
          if (relY >= m.top && relY <= m.bottom) {
            // Check top/bottom gap edges (within 7px of edge for visual non-main tracks)
            if (m.visualIdx >= 0 && relY - m.top <= 7) {
              showDropLineY = m.top;
              pendingDropTarget = { insertNewTrackAtVisualIndex: m.visualIdx + 1, newStartSec: snapped };
            } else if (m.visualIdx >= 0 && m.bottom - relY <= 7) {
              showDropLineY = m.bottom;
              pendingDropTarget = { insertNewTrackAtVisualIndex: m.visualIdx, newStartSec: snapped };
            } else if (m.track.id !== track.id && audioTrackCompat(track.kind, m.track.kind)) {
              pendingDropTarget = { targetTrackId: m.track.id, newStartSec: snapped };
            }
            break;
          }
        }

        if (this._dropLineEl) {
          if (showDropLineY !== null) {
            this._dropLineEl.classList.remove("hidden");
            this._dropLineEl.style.top = `${showDropLineY}px`;
          } else {
            this._dropLineEl.classList.add("hidden");
          }
        }
      }

      const deltaSec = snapped - origStart;
      this.store.updateDrag((draft) => {
        const tr = draft.timeline.tracks.find((x) => x.id === track.id);
        const s = tr?.segments.find((x) => x.id === seg.id);
        if (!s) return;
        const prevS = s.start;
        s.start = snapped;

        // Subtitle <-> OmniVoice linkage
        if (draft.timeline.linkageEnabled && s.linkedGroupId) {
          const stepDelta = snapped - prevS;
          for (const otherTr of draft.timeline.tracks) {
            for (const other of otherTr.segments) {
              if (other.id !== s.id && other.linkedGroupId === s.linkedGroupId) {
                other.start = Math.max(0, other.start + stepDelta);
              }
            }
          }
        }
        // Main Track Magnet (repack neighbors smoothly)
        if (tr.kind === "main" && draft.timeline.mainTrackMagnet) {
          tr.segments.sort((a, b) => a.start - b.start);
          let cursor = 0;
          for (const mc of tr.segments) {
            mc.start = cursor;
            cursor += mc.duration;
          }
        }
        recomputeTimeline(draft);
      });
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (this._snapLineEl) this._snapLineEl.classList.add("hidden");
      if (this._dropLineEl) this._dropLineEl.classList.add("hidden");
      if (!began) return;

      if (pendingDropTarget && (pendingDropTarget.targetTrackId || pendingDropTarget.insertNewTrackAtVisualIndex != null)) {
        this.store.updateDrag((draft) => {
          moveSegmentBetweenTracks(draft, seg.id, pendingDropTarget);
        });
      }
      this.store.endDrag();
      this._syncLegacyStateIfNeeded();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  _startTrimDrag(ev, track, seg, side) {
    ev.stopPropagation();
    ev.preventDefault();
    this.store.selectSegment(seg.id, false);
    const startX = ev.clientX;
    const origStart = Number(seg.start || 0);
    const origDur = Number(seg.duration || 1);
    const origIn = Number(seg.inPoint || 0);
    const origOut = Number(seg.outPoint || origIn + origDur);
    const srcMax = Number(seg.sourceDuration || 0);
    const snapPts = this._collectSnapPoints(seg.id);
    const fps = this.store.project?.timeline?.fps || 30;
    let began = false;

    const onMove = (me) => {
      const dx = me.clientX - startX;
      if (!began && Math.abs(dx) > 3) {
        began = true;
        this.store.beginDrag(`Cắt viền ${seg.name || seg.type}`);
      }
      if (!began) return;
      const dSec = dx / this._pxPerSec;

      this.store.updateDrag((draft) => {
        const tr = draft.timeline.tracks.find((x) => x.id === track.id);
        const s = tr?.segments.find((x) => x.id === seg.id);
        if (!s) return;

        if (side === "left") {
          const minStart = s.type === "video" || s.type === "audio" ? Math.max(0, origStart - origIn) : 0;
          const maxStart = origStart + origDur - 0.15;
          let nextStart = Math.max(minStart, Math.min(maxStart, origStart + dSec));
          const snapped = this._applyMagneticSnap(nextStart, 0, snapPts);
          if (snapped >= minStart && snapped <= maxStart) nextStart = snapToFrame(snapped, fps);
          const actualDelta = nextStart - origStart;
          s.start = nextStart;
          s.duration = Math.max(0.15, origDur - actualDelta);
          if (s.type === "video" || s.type === "audio") {
            s.inPoint = Math.max(0, origIn + actualDelta * Number(s.speed || 1));
          }
        } else {
          const maxDur = (s.type === "video" || s.type === "audio") && srcMax > 0
            ? Math.max(0.2, (srcMax - origIn) / Number(s.speed || 1))
            : 36000;
          let nextEnd = Math.max(origStart + 0.15, Math.min(origStart + maxDur, origStart + origDur + dSec));
          const snappedEnd = this._applyMagneticSnap(nextEnd, 0, snapPts);
          if (snappedEnd >= origStart + 0.15 && snappedEnd <= origStart + maxDur) nextEnd = snapToFrame(snappedEnd, fps);
          s.duration = Math.max(0.15, nextEnd - origStart);
          if (s.type === "video" || s.type === "audio") {
            s.outPoint = Math.max(s.inPoint + 0.1, origIn + s.duration * Number(s.speed || 1));
          }
        }
        recomputeTimeline(draft);
      });
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (this._snapLineEl) this._snapLineEl.classList.add("hidden");
      if (began) {
        this.store.endDrag();
        this._syncLegacyStateIfNeeded();
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  _positionPlayhead() {
    if (!this._playheadEl || !this._viewportEl) return;
    const x = Math.max(0, this._playheadSec * this._pxPerSec);
    this._playheadEl.style.left = `${x}px`;
  }
}
