// CapCut Library Controller, Topbar Popovers/Modals & Contextual Details/Layer Inspector
// Handles 9-category left sidebar, Media Bin + Effect/Filter/Adjust/Transition/Text/Sticker cards,
// Drag-Drop / +Click creation (1 effect = 1 Layer), and live right-side Inspector editing.

import {
  addSegmentWithLayerRule,
  createEffectSegment,
  createMediaSegment,
  createStickerSegment,
  createTextSegment,
  pruneEmptyTracks,
  recomputeTimeline,
  removeSegments,
  reorderTrackLayer,
} from "./model.js";
import { getEffectDef, listEffectsByCategory } from "./effects/registry.js";

const CAT_HINTS = {
  audio: "Nhấn + hoặc kéo thả âm thanh vào Timeline.",
  text: "Nhấn + hoặc kéo thả mẫu chữ — mỗi Text tạo 1 Layer riêng.",
  stickers: "Chọn sticker có sẵn hoặc Tải Sticker PNG — mỗi Sticker 1 Layer riêng.",
  effects: "Nhấn + hoặc kéo thả vào Timeline — mỗi hiệu ứng tạo 1 Layer riêng (Alt+Thả lên clip để gắn nội bộ).",
  transitions: "Nhấn + hoặc kéo thả vào điểm chuyển cảnh trên Main Track.",
  filters: "Mỗi Bộ Lọc (Filter) tạo 1 Layer màu riêng biệt, có thể xếp thứ tự trên/dưới chữ.",
  adjust: "Mỗi lớp Điều Chỉnh Màu (Adjustment Layer) áp dụng độc lập lên các layer bên dưới.",
};

function fileNameFromPath(p) {
  if (!p) return "Chưa đặt tên";
  const parts = String(p).replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || p;
}

function getPlayheadSec() {
  return window.dubAppBridge?.getPlayheadSec ? window.dubAppBridge.getPlayheadSec() : 0;
}

export class LibraryController {
  constructor(store, timeline) {
    this.store = store;
    this.timeline = timeline;
    this.activeCategory = "media";
    this.searchQuery = "";
    this.importedBinPaths = [];
    this._suppressAutoSwitch = false;
  }

  init() {
    this._bindTopbarMenus();
    this._bindCategoryRail();
    this._bindMediaBin();
    this._bindLibrarySearchAndPickers();
    this._bindTimelineDropZone();
    this._bindDetailsInspector();
    this._bindLayerInspector();
    this._bindRightTabs();

    this.store.subscribe((_proj, meta) => {
      this._refreshMediaBin();
      this._refreshDetailsInspector();
      this._refreshLayerInspector();
      if (meta?.reason === "select") {
        this._maybeAutoSwitchToLayerTab();
      }
    });

    window.addEventListener("dub:focus-layer-inspector", (ev) => {
      if (ev.detail?.segId) this.store.selectSegment(ev.detail.segId, false);
      this._activateRightTab("layer");
      document.getElementById("li-text-content")?.focus();
    });

    this.setCategory("aidub");
    this._refreshDetailsInspector();
    this._refreshLayerInspector();
  }

  _bindTopbarMenus() {
    const btnMenu = document.getElementById("btn-app-menu");
    const pop = document.getElementById("app-menu-popover");
    if (btnMenu && pop) {
      btnMenu.addEventListener("click", (ev) => {
        ev.stopPropagation();
        pop.classList.toggle("hidden");
      });
      document.addEventListener("pointerdown", (ev) => {
        if (!pop.classList.contains("hidden") && !pop.contains(ev.target) && ev.target !== btnMenu) {
          pop.classList.add("hidden");
        }
      });
      pop.addEventListener("click", (ev) => {
        if (ev.target.closest("button")) {
          pop.classList.add("hidden");
        }
      });
    }

    document.getElementById("btn-center-project-title")?.addEventListener("click", () => {
      document.getElementById("btn-open-projects")?.click();
    });

    const btnShort = document.getElementById("btn-shortcuts-help");
    const shortModal = document.getElementById("shortcuts-modal");
    const closeShort = document.getElementById("btn-close-shortcuts");
    if (btnShort && shortModal) {
      btnShort.addEventListener("click", () => shortModal.classList.remove("hidden"));
      closeShort?.addEventListener("click", () => shortModal.classList.add("hidden"));
      shortModal.addEventListener("click", (ev) => {
        if (ev.target === shortModal) shortModal.classList.add("hidden");
      });
    }
  }

  _bindCategoryRail() {
    const bar = document.getElementById("cap-cat-bar");
    if (!bar) return;
    bar.addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-cap-cat]");
      if (!btn) return;
      this.setCategory(btn.dataset.capCat);
    });
  }

  setCategory(cat) {
    this.activeCategory = cat;
    const bar = document.getElementById("cap-cat-bar");
    bar?.querySelectorAll("button[data-cap-cat]").forEach((b) => {
      const act = b.dataset.capCat === cat;
      b.classList.toggle("active", act);
      b.classList.toggle("is-active", act);
    });

    const paneMedia = document.getElementById("cap-pane-media");
    const paneLib = document.getElementById("cap-pane-library");
    const paneAidub = document.getElementById("cap-pane-aidub");

    const isMedia = cat === "media";
    const isAidub = cat === "aidub";
    const isLib = !isMedia && !isAidub;

    if (paneMedia) paneMedia.classList.toggle("active", isMedia);
    if (paneAidub) paneAidub.classList.toggle("active", isAidub);
    if (paneLib) paneLib.classList.toggle("active", isLib);

    if (isMedia) {
      this._refreshMediaBin();
    } else if (isLib) {
      this._renderLibraryCards();
    }
  }

  _bindMediaBin() {
    document.getElementById("btn-cap-import-media")?.addEventListener("click", async () => {
      const picker = window.dubAppBridge?.pickFile;
      if (!picker) {
        document.getElementById("btn-load-video")?.click();
        return;
      }
      const picked = await picker([
        { name: "Video / Ảnh Overlay", extensions: ["mp4", "mkv", "mov", "webm", "avi", "png", "jpg", "jpeg", "webp"] },
      ]);
      if (!picked) return;
      if (!this.store.project?.timeline?.tracks?.some((t) => t.kind === "main" && t.segments.length > 0)) {
        // No main video yet -> trigger main video import flow cleanly
        document.getElementById("btn-load-video")?.click();
        return;
      }
      if (!this.importedBinPaths.includes(picked)) {
        this.importedBinPaths.push(picked);
      }
      this._refreshMediaBin();
    });

    document.getElementById("btn-replace-video-only")?.addEventListener("click", () => {
      document.getElementById("btn-load-video")?.click();
    });
  }

  _refreshMediaBin() {
    const grid = document.getElementById("media-bin-grid");
    if (!grid || this.activeCategory !== "media") return;

    const info = window.dubAppBridge?.getMediaInfo ? window.dubAppBridge.getMediaInfo() : {};
    const mainTrack = this.store.project?.timeline?.tracks?.find((t) => t.kind === "main");
    const items = [];
    const seen = new Set();

    if (info.videoPath) {
      seen.add(info.videoPath);
      items.push({
        path: info.videoPath,
        name: fileNameFromPath(info.videoPath),
        duration: Number(info.probe?.duration_sec || 0),
        added: Boolean(mainTrack && mainTrack.segments.length > 0),
        isMain: true,
      });
    }
    for (const p of this.importedBinPaths) {
      if (seen.has(p)) continue;
      seen.add(p);
      items.push({ path: p, name: fileNameFromPath(p), duration: 5.0, added: false, isMain: false });
    }

    if (!items.length) {
      grid.innerHTML = `<div style="grid-column:1/-1;padding:18px 8px;text-align:center;color:var(--text-muted);font-size:12px;">Chưa có video nào.<br>Nhấn <strong>+ Import</strong> hoặc <strong>AI Dubbing</strong> để bắt đầu.</div>`;
      return;
    }

    grid.replaceChildren();
    for (const item of items) {
      const card = document.createElement("div");
      card.className = "fx-card media-bin-card";
      card.draggable = true;
      card.innerHTML = `
        <div class="fx-card-thumb" style="background:linear-gradient(135deg,#13222a,#1c3b42)">
          <span class="fx-card-badge">${item.added ? "Added" : "Media"}${item.duration > 0 ? ` • ${item.duration.toFixed(1)}s` : ""}</span>
          <button type="button" class="fx-add-plus-btn" title="Thêm làm lớp phủ PIP Layer">+</button>
        </div>
        <div class="fx-card-title" title="${item.path}">${item.name}</div>
      `;
      card.addEventListener("dragstart", (ev) => {
        ev.dataTransfer?.setData("application/x-nle-item", JSON.stringify({ category: "pip-media", sourcePath: item.path, duration: item.duration || 5.0 }));
      });
      card.querySelector(".fx-add-plus-btn")?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._insertSegmentAt(getPlayheadSec(), "pip-media", { sourcePath: item.path, duration: Math.min(10, item.duration || 5.0) });
      });
      grid.appendChild(card);
    }
  }

  _bindLibrarySearchAndPickers() {
    document.getElementById("fx-search-input")?.addEventListener("input", (ev) => {
      this.searchQuery = (ev.target.value || "").trim().toLowerCase();
      this._renderLibraryCards();
    });

    document.getElementById("btn-fx-pick-sticker")?.addEventListener("click", async () => {
      const picked = await window.dubAppBridge?.pickFile?.([
        { name: "Ảnh Sticker / PNG", extensions: ["png", "webp", "jpg", "jpeg", "gif"] },
      ]);
      if (!picked) return;
      this._insertSegmentAt(getPlayheadSec(), "custom-sticker", { sourcePath: picked });
    });

    document.getElementById("btn-fx-pick-audio")?.addEventListener("click", async () => {
      const picked = await window.dubAppBridge?.pickFile?.([
        { name: "Âm thanh / Nhạc nền", extensions: ["mp3", "wav", "m4a", "aac", "ogg", "flac"] },
      ]);
      if (!picked) return;
      this._insertSegmentAt(getPlayheadSec(), "custom-audio", { sourcePath: picked });
    });
  }

  _renderLibraryCards() {
    const grid = document.getElementById("cap-library-grid");
    const hint = document.getElementById("cap-library-hint");
    const pickSticker = document.getElementById("btn-fx-pick-sticker");
    const pickAudio = document.getElementById("btn-fx-pick-audio");
    if (!grid) return;

    const cat = this.activeCategory;
    if (hint) hint.textContent = CAT_HINTS[cat] || "";
    if (pickSticker) pickSticker.classList.toggle("hidden", cat !== "stickers");
    if (pickAudio) pickAudio.classList.toggle("hidden", cat !== "audio");

    // Map rail category name to registry category
    const regCat = cat === "stickers" ? "sticker" : cat === "effects" ? "effect" : cat === "transitions" ? "transition" : cat === "filters" ? "filter" : cat;

    if (regCat === "audio") {
      grid.innerHTML = `<div style="grid-column:1/-1;padding:18px 8px;text-align:center;color:var(--text-muted);font-size:12px;">Nhấn <strong>+ Nhập nhạc</strong> phía trên để thêm Audio Layer mới (nhạc nền, SFX...) vào Timeline.</div>`;
      return;
    }

    const list = listEffectsByCategory(regCat).filter((d) => {
      if (!this.searchQuery) return true;
      return d.name.toLowerCase().includes(this.searchQuery) || d.id.toLowerCase().includes(this.searchQuery);
    });

    if (!list.length) {
      grid.innerHTML = `<div style="grid-column:1/-1;padding:18px 8px;text-align:center;color:var(--text-muted);font-size:12px;">Không tìm thấy mục phù hợp.</div>`;
      return;
    }

    grid.replaceChildren();
    for (const def of list) {
      const card = document.createElement("div");
      card.className = "fx-card";
      card.draggable = true;
      card.innerHTML = `
        <div class="fx-card-thumb" style="background:${def.previewGradient}">
          <span class="fx-card-badge">${def.badge}</span>
          <button type="button" class="fx-add-plus-btn" title="Thêm thành 1 Layer riêng">+</button>
        </div>
        <div class="fx-card-title" title="${def.name}">${def.name}</div>
      `;
      card.addEventListener("dragstart", (ev) => {
        ev.dataTransfer?.setData("application/x-nle-item", JSON.stringify({ category: regCat, effectId: def.id }));
      });
      card.querySelector(".fx-add-plus-btn")?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._insertSegmentAt(getPlayheadSec(), regCat, { effectId: def.id, attachToSelectedClip: ev.altKey });
      });
      grid.appendChild(card);
    }
  }

  _bindTimelineDropZone() {
    const vp = document.getElementById("layered-tl-viewport");
    if (!vp) return;
    vp.addEventListener("dragover", (ev) => {
      if (!ev.dataTransfer?.types?.includes("application/x-nle-item")) return;
      ev.preventDefault();
      vp.classList.add("is-drop-hover");
    });
    vp.addEventListener("dragleave", () => vp.classList.remove("is-drop-hover"));
    vp.addEventListener("drop", (ev) => {
      vp.classList.remove("is-drop-hover");
      const raw = ev.dataTransfer?.getData("application/x-nle-item");
      if (!raw) return;
      ev.preventDefault();
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch (_) {
        return;
      }
      const dropSec = this.timeline?.timeAtClientX
        ? Math.max(0, this.timeline.timeAtClientX(ev.clientX))
        : Math.max(
            0,
            (ev.clientX - vp.getBoundingClientRect().left) / (this.timeline?.getPxPerSec() || 22)
          );
      const targetSegId = this.timeline?.segmentIdAtClientPoint?.(ev.clientX, ev.clientY) || null;
      this._insertSegmentAt(dropSec, payload.category, {
        ...payload,
        attachToSelectedClip: ev.altKey,
        targetSegId,
      });
    });
  }

  _insertSegmentAt(startSec, category, opts = {}) {
    const t = Math.max(0, Number(startSec) || 0);
    let createdSegId = null;

    if (category === "pip-media" && opts.sourcePath) {
      const seg = createMediaSegment({
        type: "video",
        sourcePath: opts.sourcePath,
        sourceDuration: opts.duration || 5.0,
        start: t,
        inPoint: 0,
        outPoint: Math.min(8, opts.duration || 5.0),
        duration: Math.min(8, opts.duration || 5.0),
        transform: { x: 72, y: 26, scale: 1, rotation: 0, opacity: 1 },
      });
      this.store.dispatch((draft) => {
        const res = addSegmentWithLayerRule(draft, seg, {});
        createdSegId = res.segmentId;
        recomputeTimeline(draft);
      }, `Thêm lớp phủ Media`);
    } else if (category === "custom-sticker" && opts.sourcePath) {
      const seg = createStickerSegment({
        sourcePath: opts.sourcePath,
        name: fileNameFromPath(opts.sourcePath),
        start: t,
        duration: 4.0,
      });
      this.store.dispatch((draft) => {
        const res = addSegmentWithLayerRule(draft, seg, {});
        createdSegId = res.segmentId;
        recomputeTimeline(draft);
      }, `Thêm Sticker`);
    } else if (category === "custom-audio" && opts.sourcePath) {
      const seg = createMediaSegment({
        type: "audio",
        sourcePath: opts.sourcePath,
        name: fileNameFromPath(opts.sourcePath),
        start: t,
        inPoint: 0,
        outPoint: 15,
        duration: 15,
        volume: 0.75,
      });
      this.store.dispatch((draft) => {
        const res = addSegmentWithLayerRule(draft, seg, {});
        createdSegId = res.segmentId;
        recomputeTimeline(draft);
      }, `Thêm Audio`);
    } else if (opts.effectId) {
      const def = getEffectDef(opts.effectId);
      if (!def) return;

      if (def.segmentType === "transition") {
        this.store.dispatch((draft) => {
          const mainTr = draft.timeline.tracks.find((x) => x.kind === "main");
          if (!mainTr || !mainTr.segments.length) return;
          let target = mainTr.segments.find((s) => s.id === opts.targetSegId) ||
            mainTr.segments.find((s) => t >= s.start && t <= s.start + s.duration + 0.5) ||
            mainTr.segments[0];
          if (target) {
            target.transitionOut = { id: def.id, name: def.name, duration: def.defaultDuration || 0.6 };
            createdSegId = target.id;
          }
        }, `Gắn chuyển cảnh ${def.name}`);
      } else if (def.segmentType === "text") {
        const seg = createTextSegment({
          type: "text",
          start: t,
          duration: def.defaultDuration || 4.0,
          text: def.defaultText || "Text Layer",
          style: { ...(def.defaultStyle || {}) },
          transform: { ...(def.defaultTransform || { x: 50, y: 30, scale: 1, rotation: 0, opacity: 1 }) },
          extra: { presetId: def.id },
        });
        this.store.dispatch((draft) => {
          const res = addSegmentWithLayerRule(draft, seg, {});
          createdSegId = res.segmentId;
          recomputeTimeline(draft);
        }, `Thêm Text: ${def.name}`);
      } else if (def.segmentType === "sticker") {
        const seg = createStickerSegment({
          name: def.name,
          start: t,
          duration: def.defaultDuration || 3.5,
          extra: { emoji: def.defaultParams?.emoji || "✨", presetId: def.id },
        });
        seg.effectId = def.id;
        this.store.dispatch((draft) => {
          const res = addSegmentWithLayerRule(draft, seg, {});
          createdSegId = res.segmentId;
          recomputeTimeline(draft);
        }, `Thêm Sticker: ${def.name}`);
      } else {
        // effect | filter | adjust -> Each creates its own separate Layer by default!
        const seg = createEffectSegment({
          type: def.segmentType,
          effectId: def.id,
          name: def.name,
          start: t,
          duration: def.defaultDuration || 4.0,
          params: { ...(def.defaultParams || {}) },
          intensity: 1,
          applyTo: def.defaultApplyTo || "below",
        });
        const forceId = opts.attachToSelectedClip
          ? (opts.targetSegId || Array.from(this.store.selectedSegmentIds)[0] || null)
          : null;
        this.store.dispatch((draft) => {
          const res = addSegmentWithLayerRule(draft, seg, { forceClipEffectOnSegmentId: forceId });
          createdSegId = forceId || res.segmentId;
          recomputeTimeline(draft);
        }, `Thêm Layer ${def.name}`);
      }
    }

    if (createdSegId) {
      this.store.selectSegment(createdSegId, false);
      this._activateRightTab("layer");
    }
  }

  _bindRightTabs() {
    document.querySelectorAll("[data-right-tab]").forEach((btn) => {
      btn.addEventListener("click", () => this._activateRightTab(btn.dataset.rightTab));
    });
  }

  _activateRightTab(name) {
    document.querySelectorAll("[data-right-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.rightTab === name);
    });
    document.querySelectorAll("#panel-root-inspector .tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `right-tab-${name}`);
    });
  }

  _maybeAutoSwitchToLayerTab() {
    const layerTabBtn = document.querySelector('[data-right-tab="layer"]');
    if (!layerTabBtn || layerTabBtn.classList.contains("hidden")) return;
    const firstId = Array.from(this.store.selectedSegmentIds)[0];
    if (!firstId) return;
    for (const tr of this.store.project?.timeline?.tracks || []) {
      const seg = tr.segments.find((s) => s.id === firstId);
      if (seg) {
        if (["effect", "filter", "adjust", "text", "sticker", "video"].includes(tr.kind)) {
          this._activateRightTab("layer");
        }
        break;
      }
    }
  }

  _bindDetailsInspector() {
    const chkNewLayer = document.getElementById("chk-auto-new-layer");
    const chkMagnet = document.getElementById("chk-main-magnet");
    const chkLinkage = document.getElementById("chk-linkage");

    chkNewLayer?.addEventListener("change", () => {
      this.store.dispatch((draft) => {
        draft.timeline.autoNewLayerPerEffect = Boolean(chkNewLayer.checked);
      }, "Đổi chế độ Free Layer");
    });
    chkMagnet?.addEventListener("change", () => {
      this.store.dispatch((draft) => {
        draft.timeline.mainTrackMagnet = Boolean(chkMagnet.checked);
      }, "Đổi chế độ Main Magnet");
    });
    chkLinkage?.addEventListener("change", () => {
      this.store.dispatch((draft) => {
        draft.timeline.linkageEnabled = Boolean(chkLinkage.checked);
      }, "Đổi chế độ Linkage");
    });
  }

  _refreshDetailsInspector() {
    const p = this.store.project;
    if (!p || !p.timeline) return;
    const setText = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val ?? "");
    };
    setText("det-name", p.name || "Dự án 1");
    setText("det-path", `projects/${p.id || "default"}`);
    setText("det-res", `${p.timeline.width || 1920} × ${p.timeline.height || 1080}`);
    setText("det-fps", `${Number(p.timeline.fps || 30).toFixed(2)}fps`);
    setText("det-layers", `${p.timeline.tracks.length} layer(s)`);

    const chkNewLayer = document.getElementById("chk-auto-new-layer");
    const chkMagnet = document.getElementById("chk-main-magnet");
    const chkLinkage = document.getElementById("chk-linkage");
    if (chkNewLayer) chkNewLayer.checked = p.timeline.autoNewLayerPerEffect !== false;
    if (chkMagnet) chkMagnet.checked = Boolean(p.timeline.mainTrackMagnet);
    if (chkLinkage) chkLinkage.checked = p.timeline.linkageEnabled !== false;
  }

  _bindLayerInspector() {
    const mutateSelected = (fn, label) => {
      const segId = Array.from(this.store.selectedSegmentIds)[0];
      if (!segId) return;
      this.store.dispatch((draft) => {
        for (const tr of draft.timeline.tracks) {
          const seg = tr.segments.find((s) => s.id === segId);
          if (seg) {
            fn(seg, tr, draft);
            recomputeTimeline(draft);
            break;
          }
        }
      }, label);
    };

    document.getElementById("li-btn-up")?.addEventListener("click", () => {
      const segId = Array.from(this.store.selectedSegmentIds)[0];
      if (!segId) return;
      this.store.dispatch((draft) => {
        for (const tr of draft.timeline.tracks) {
          if (tr.segments.some((s) => s.id === segId)) {
            reorderTrackLayer(draft, tr.id, "up");
            break;
          }
        }
      }, "Đưa Layer lên");
    });

    document.getElementById("li-btn-down")?.addEventListener("click", () => {
      const segId = Array.from(this.store.selectedSegmentIds)[0];
      if (!segId) return;
      this.store.dispatch((draft) => {
        for (const tr of draft.timeline.tracks) {
          if (tr.segments.some((s) => s.id === segId)) {
            reorderTrackLayer(draft, tr.id, "down");
            break;
          }
        }
      }, "Đưa Layer xuống");
    });

    document.getElementById("li-btn-del")?.addEventListener("click", () => {
      const ids = Array.from(this.store.selectedSegmentIds);
      if (!ids.length) return;
      this.store.dispatch((draft) => {
        removeSegments(draft, ids, { rippleAllTracks: false });
        pruneEmptyTracks(draft);
        recomputeTimeline(draft);
      }, "Xóa Layer");
      this.store.clearSelection();
    });

    document.getElementById("li-start")?.addEventListener("change", (ev) => {
      const val = Math.max(0, Number(ev.target.value) || 0);
      mutateSelected((seg) => { seg.start = val; }, "Chỉnh thời điểm bắt đầu");
    });

    document.getElementById("li-dur")?.addEventListener("change", (ev) => {
      const val = Math.max(0.15, Number(ev.target.value) || 1);
      mutateSelected((seg) => { seg.duration = val; }, "Chỉnh thời lượng");
    });

    document.getElementById("li-apply-to")?.addEventListener("change", (ev) => {
      const val = ev.target.value === "main" ? "main" : "below";
      mutateSelected((seg) => { seg.applyTo = val; }, "Đổi phạm vi hiệu ứng");
    });

    document.getElementById("li-intensity")?.addEventListener("input", (ev) => {
      const pct = Math.max(0, Math.min(100, Number(ev.target.value) || 0));
      const lbl = document.getElementById("li-intensity-val");
      if (lbl) lbl.textContent = String(Math.round(pct));
      mutateSelected((seg) => { seg.intensity = pct / 100; }, "Chỉnh cường độ hiệu ứng");
    });

    document.getElementById("li-text-content")?.addEventListener("input", (ev) => {
      const txt = ev.target.value;
      mutateSelected((seg) => { seg.text = txt; }, "Sửa nội dung chữ");
    });

    const bindNum = (id, key, valId, fmt) => {
      document.getElementById(id)?.addEventListener("input", (ev) => {
        const v = Number(ev.target.value);
        if (!Number.isFinite(v)) return;
        const valEl = valId ? document.getElementById(valId) : null;
        if (valEl) valEl.textContent = fmt ? fmt(v) : String(v);
        mutateSelected((seg) => {
          seg.transform = { ...(seg.transform || {}), [key]: v };
        }, `Chỉnh ${key}`);
      });
    };
    bindNum("li-pos-x", "x", "li-x-val", (v) => String(Math.round(v)));
    bindNum("li-pos-y", "y", "li-y-val", (v) => String(Math.round(v)));
    bindNum("li-scale", "scale", "li-scale-val", (v) => Number(v).toFixed(1));
    bindNum("li-opacity", "opacity", "li-opacity-val", (v) => String(Math.round(v * 100)));
  }

  _refreshLayerInspector() {
    const emptyEl = document.getElementById("layer-inspector-empty");
    const bodyEl = document.getElementById("layer-inspector-body");
    if (!emptyEl || !bodyEl) return;

    const firstId = Array.from(this.store.selectedSegmentIds)[0];
    let found = null;
    if (firstId) {
      for (const tr of this.store.project?.timeline?.tracks || []) {
        const seg = tr.segments.find((s) => s.id === firstId);
        if (seg) {
          found = { track: tr, seg };
          break;
        }
      }
    }

    if (!found) {
      emptyEl.classList.remove("hidden");
      bodyEl.classList.add("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    bodyEl.classList.remove("hidden");

    const { track, seg } = found;
    const def = seg.effectId ? getEffectDef(seg.effectId) : null;

    document.getElementById("li-seg-title").textContent = seg.name || def?.name || seg.text || fileNameFromPath(seg.sourcePath) || seg.type;
    document.getElementById("li-z-badge").textContent = `Layer ${track.name} (Z=${track.zIndex})`;
    document.getElementById("li-start").value = Number(seg.start || 0).toFixed(2);
    document.getElementById("li-dur").value = Number(seg.duration || 1).toFixed(2);

    const fxBox = document.getElementById("li-fx-params-box");
    const txtBox = document.getElementById("li-text-params-box");
    const isFx = seg.type === "effect" || seg.type === "filter" || seg.type === "adjust";
    const isSpatial = seg.type === "text" || seg.type === "subtitle" || seg.type === "sticker" || seg.type === "video";

    if (fxBox) {
      fxBox.classList.toggle("hidden", !isFx);
      if (isFx) {
        const appSel = document.getElementById("li-apply-to");
        if (appSel) appSel.value = seg.applyTo === "main" ? "main" : "below";
        const intInp = document.getElementById("li-intensity");
        const intVal = document.getElementById("li-intensity-val");
        const intPct = Math.round((seg.intensity ?? 1) * 100);
        if (intInp) intInp.value = String(intPct);
        if (intVal) intVal.textContent = String(intPct);
        this._renderDynamicParamSchema(seg, def);
      }
    }

    if (txtBox) {
      txtBox.classList.toggle("hidden", !isSpatial);
      if (isSpatial) {
        const ta = document.getElementById("li-text-content");
        const wrap = document.getElementById("li-text-input-wrap");
        const hasText = seg.type === "text" || seg.type === "subtitle";
        if (wrap) wrap.classList.toggle("hidden", !hasText);
        if (ta && hasText && ta.value !== (seg.text || "")) ta.value = seg.text || "";

        const tr = seg.transform || {};
        const px = Number(tr.x ?? 50);
        const py = Number(tr.y ?? 50);
        const sc = Number(tr.scale ?? 1);
        const op = Number(tr.opacity ?? 1);
        document.getElementById("li-pos-x").value = String(px);
        document.getElementById("li-pos-y").value = String(py);
        document.getElementById("li-scale").value = String(sc);
        document.getElementById("li-opacity").value = String(op);

        const setTxt = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
        setTxt("li-x-val", String(Math.round(px)));
        setTxt("li-y-val", String(Math.round(py)));
        setTxt("li-scale-val", sc.toFixed(1));
        setTxt("li-opacity-val", String(Math.round(op * 100)));
      }
    }
  }

  _renderDynamicParamSchema(seg, def) {
    const host = document.getElementById("li-dynamic-params");
    if (!host) return;
    host.replaceChildren();
    const schema = def?.paramSchema || [];
    if (!schema.length) return;

    for (const p of schema) {
      const curVal = seg.params?.[p.key] ?? def.defaultParams?.[p.key] ?? 0;
      const row = document.createElement("div");
      row.style.cssText = "display:flex;flex-direction:column;gap:4px;margin-top:8px;";
      const label = document.createElement("label");
      label.style.cssText = "font-size:11px;color:var(--text-secondary);";
      label.textContent = p.label;
      row.appendChild(label);

      if (p.type === "select") {
        const sel = document.createElement("select");
        sel.style.cssText = "width:100%;font-size:12px;";
        for (const opt of p.options || []) {
          const o = document.createElement("option");
          o.value = opt.value;
          o.textContent = opt.label;
          if (String(opt.value) === String(curVal)) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener("change", () => {
          this.store.dispatch((draft) => {
            for (const tr of draft.timeline.tracks) {
              const s = tr.segments.find((x) => x.id === seg.id);
              if (s) {
                s.params = { ...(s.params || {}), [p.key]: sel.value };
                break;
              }
            }
          }, `Chỉnh ${p.label}`);
        });
        row.appendChild(sel);
      } else {
        const wrap = document.createElement("div");
        wrap.style.cssText = "display:flex;align-items:center;gap:8px;";
        const inp = document.createElement("input");
        inp.type = "range";
        inp.style.flex = "1";
        inp.min = String(p.min ?? 0);
        inp.max = String(p.max ?? 1);
        inp.step = String(p.step ?? 0.05);
        inp.value = String(curVal);
        const readout = document.createElement("span");
        readout.style.cssText = "min-width:44px;text-align:right;font-size:11px;color:var(--accent);font-family:Consolas,monospace;";
        readout.textContent = `${curVal}${p.unit || ""}`;
        inp.addEventListener("input", () => {
          const v = Number(inp.value);
          readout.textContent = `${v}${p.unit || ""}`;
          this.store.dispatch((draft) => {
            for (const tr of draft.timeline.tracks) {
              const s = tr.segments.find((x) => x.id === seg.id);
              if (s) {
                s.params = { ...(s.params || {}), [p.key]: v };
                break;
              }
            }
          }, `Chỉnh ${p.label}`);
        });
        wrap.appendChild(inp);
        wrap.appendChild(readout);
        row.appendChild(wrap);
      }
      host.appendChild(row);
    }
  }
}
