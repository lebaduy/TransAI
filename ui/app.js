if (!window.__TAURI__ && window.parent && window.parent !== window && window.parent.__TAURI__) {
  window.__TAURI__ = window.parent.__TAURI__;
}
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { open, save } = window.__TAURI__.dialog;

const state = {
  projectId: "",
  projectName: "Dự án 1",
  videoPath: "",
  probe: { duration_sec: 0, width: 1920, height: 1080, has_audio: true },
  videoClips: [],
  selectedVideoClipIdx: -1,
  playingClipIdx: 0,
  playheadSec: 0,
  pendingSeekSec: null,
  pendingAutoPlay: false,
  undoStack: [],
  redoStack: [],
  _applyingHistory: false,
  segments: [],
  selectedCueIdx: -1,
  linkSubVoice: true,
  selectedSubSet: new Set(),
  selectedVoiceSet: new Set(),
  lastClickedTrack: "sub",
  blurShapes: [],
  selectedBlurIdx: -1,
  glossary: [],
  refCleanPath: "",
  masterWavPath: "",
  noVocalsPath: "",
  isolatedVocalsPath: "",
  extraAudios: [],
  zoomPct: 100,
  activeLayer: "text", // "text" | "banner" | "logo" | "blur"
  viewMode: "capcut", // "capcut" | "table"
  tableFilter: "",
  busy: false,
};

// DOM References
const videoStage = document.getElementById("video-stage");
const videoAspectFrame = document.getElementById("video-aspect-frame");
const videoEl = document.getElementById("preview-video");
const dubAudioEl = document.getElementById("preview-dub-audio");
const bgNoVocalsEl = document.getElementById("bg-novocals-sync");
const lineAuditionEl = document.getElementById("line-audition-player");
const canvasOverlay = document.getElementById("video-canvas-overlay");
const blurShapesLayer = document.getElementById("blur-shapes-layer");
const subDelogoBgCanvas = document.getElementById("sub-delogo-bg-canvas");
const subOverlay = document.getElementById("sub-preview-overlay");
const subBannerImg = document.getElementById("sub-banner-preview-img");
const logoPreviewImg = document.getElementById("logo-preview-img");

const chkSyncDub = document.getElementById("chk-sync-dub");
const chkUseNoVocals = document.getElementById("chk-use-novocals");

const viewTableDrawer = document.getElementById("view-table-drawer");
const srtTbody = document.getElementById("srt-tbody");

const progressTrack = document.getElementById("progress-track");
const progressFill = document.getElementById("progress-fill");
const progressPct = document.getElementById("progress-pct");
const progressText = document.getElementById("progress-text");
const logConsole = document.getElementById("log-console");

// Helpers
function appendLog(line) {
  const ts = new Date().toLocaleTimeString("vi-VN");
  logConsole.textContent += `[${ts}] ${line}\n`;
  logConsole.scrollTop = logConsole.scrollHeight;
}

let progressLockUntil = 0;
function setProgress(done, total, message, fromEvent = false, options = {}) {
  // Late backend events must never overwrite a final "done" message set by the command that just finished.
  if (fromEvent && Date.now() < progressLockUntil) return;
  const pct = total > 0 ? Math.min(100, Math.max(0, Math.round((done / total) * 100))) : 0;
  const isError = Boolean(options.error);
  const isIndeterminate = !isError && pct < 100 && (Boolean(options.indeterminate) || (fromEvent && done === 0 && total > 0));
  if (!fromEvent) {
    progressLockUntil = (!isIndeterminate && !isError && pct >= 100) ? Date.now() + 2500 : 0;
  }
  if (progressTrack) {
    progressTrack.classList.toggle("is-indeterminate", isIndeterminate);
    progressTrack.classList.toggle("is-error", isError);
  }
  progressFill.style.width = `${pct}%`;
  if (progressPct) {
    progressPct.textContent = isIndeterminate && pct === 0 ? "..." : `${pct}%`;
  }
  progressText.textContent = message || `${pct}%`;
}

function beginProgress(message) {
  progressLockUntil = 0;
  setProgress(5, 100, message, false, { indeterminate: true });
}

function failProgress(message) {
  progressLockUntil = 0;
  setProgress(100, 100, message, false, { error: true });
}

function formatSec(sec) {
  const safe = Math.max(0, sec || 0);
  const m = Math.floor(safe / 60);
  const s = (safe % 60).toFixed(1).padStart(4, "0");
  return `${String(m).padStart(2, "0")}:${s}`;
}

function formatRulerTick(sec) {
  const sTot = Math.max(0, Math.round(sec));
  const m = Math.floor(sTot / 60);
  const s = sTot % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function numVal(id, fallback) {
  const el = document.getElementById(id);
  if (!el) return fallback;
  const v = parseFloat(el.value);
  return Number.isFinite(v) ? v : fallback;
}

function getClipsTotalDuration() {
  if (!state.videoClips.length) return 0;
  return state.videoClips.reduce(
    (sum, c) => sum + Math.max(0.05, (c.trim_end || 0) - (c.trim_start || 0)),
    0
  );
}

function getTimelineDuration() {
  const segMax = state.segments.reduce((m, s) => Math.max(m, s.end_sec || 0), 0);
  const clipDur = state.videoClips.length
    ? getClipsTotalDuration()
    : state.probe.duration_sec || videoEl.duration || 0;
  return Math.max(clipDur, segMax, 10);
}

function timelineToClipPos(tlSec) {
  if (!state.videoClips.length) {
    return { clipIdx: -1, clip: null, sourceSec: Math.max(0, tlSec), clipTlStart: 0, clipTlEnd: 0 };
  }
  let acc = 0;
  for (let i = 0; i < state.videoClips.length; i++) {
    const c = state.videoClips[i];
    const dur = Math.max(0.05, (c.trim_end || 0) - (c.trim_start || 0));
    if (tlSec < acc + dur || i === state.videoClips.length - 1) {
      const offset = Math.min(dur, Math.max(0, tlSec - acc));
      return {
        clipIdx: i,
        clip: c,
        sourceSec: (c.trim_start || 0) + offset,
        clipTlStart: acc,
        clipTlEnd: acc + dur,
      };
    }
    acc += dur;
  }
  return { clipIdx: -1, clip: null, sourceSec: 0, clipTlStart: 0, clipTlEnd: 0 };
}

function isVideoClipsModified() {
  if (!state.videoClips.length) return false;
  if (state.videoClips.length > 1) return true;
  const c = state.videoClips[0];
  if (c.source_path !== state.videoPath) return true;
  const origDur = state.probe.duration_sec || c.source_duration || 0;
  if ((c.trim_start || 0) > 0.05) return true;
  if (origDur > 0 && Math.abs((c.trim_end || 0) - origDur) > 0.12) return true;
  return false;
}

// Keep preview canvas frame matched to video aspect ratio (16:9 / 9:16 / 4:3)
function fitVideoAspectFrame() {
  const sw = videoStage.clientWidth - 4;
  const sh = videoStage.clientHeight - 4;
  if (sw <= 10 || sh <= 10) return;

  const vw = state.probe.width || videoEl.videoWidth || 1920;
  const vh = state.probe.height || videoEl.videoHeight || 1080;
  const aspect = Math.max(0.2, vw / Math.max(1, vh));

  let w = sw;
  let h = w / aspect;
  if (h > sh) {
    h = sh;
    w = h * aspect;
  }
  videoAspectFrame.style.width = `${Math.floor(w)}px`;
  videoAspectFrame.style.height = `${Math.floor(h)}px`;
  renderBlurShapesOverlay();
  updateSubOverlayPreview();
  updateLogoOverlayPreview();
}

if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => fitVideoAspectFrame()).observe(videoStage);
}
window.addEventListener("resize", fitVideoAspectFrame);

// System status
async function refreshSystemStatus() {
  try {
    const st = await invoke("get_system_status");
    const pill = document.getElementById("sys-status-badge");
    if (st.omnivoice_model_loaded) {
      pill.textContent = `VRAM: OmniVoice (${st.vram_allocated_gb.toFixed(2)} GB)`;
      pill.className = "pill pill-accent";
    } else if (st.active_vram_owner && st.active_vram_owner !== "Idle") {
      pill.textContent = `VRAM: ${st.active_vram_owner}`;
      pill.className = "pill pill-muted";
    } else {
      pill.textContent = st.ffmpeg_ok ? "GPU / FFmpeg Sẵn sàng" : "Thiếu FFmpeg";
      pill.className = st.ffmpeg_ok ? "pill pill-ok" : "pill pill-muted";
    }
  } catch (e) {
    appendLog(`Status error: ${e}`);
  }
}

// Tabs & View Switcher
function activateLeftTab(name) {
  document.querySelectorAll("[data-left-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.leftTab === name);
  });
  document.querySelectorAll("[id^='left-tab-']").forEach((p) => {
    p.classList.toggle("active", p.id === `left-tab-${name}`);
  });
  window.workspaceManager?.focusPanelIfVisible?.("pipeline");
}

function activateRightTab(name) {
  document.querySelectorAll("[data-right-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.rightTab === name);
  });
  document.querySelectorAll("[id^='right-tab-']").forEach((p) => {
    p.classList.toggle("active", p.id === `right-tab-${name}`);
  });
  window.workspaceManager?.focusPanelIfVisible?.("inspector");
}

document.querySelectorAll("[data-left-tab]").forEach((btn) => {
  btn.addEventListener("click", () => activateLeftTab(btn.dataset.leftTab));
});

document.querySelectorAll("[data-right-tab]").forEach((btn) => {
  btn.addEventListener("click", () => activateRightTab(btn.dataset.rightTab));
});

function setViewMode(mode) {
  state.viewMode = mode;
  if (mode === "table") {
    if (window.workspaceManager?.layout?.hiddenPanels?.["subtitle-list"]) {
      window.workspaceManager.togglePanel("subtitle-list");
    } else {
      window.workspaceManager?.focusPanelIfVisible?.("subtitle-list");
    }
  } else {
    window.workspaceManager?.focusPanelIfVisible?.("preview");
    requestAnimationFrame(fitVideoAspectFrame);
  }
}

document.getElementById("btn-toggle-logs")?.addEventListener("click", () => {
  window.workspaceManager?.togglePanel?.("log");
});

window.addEventListener("dub:panel-resized", (e) => {
  const id = e.detail?.id;
  if (!id || id === "preview") {
    fitVideoAspectFrame();
  }
  if (!id || id === "timeline") {
    window.nleUI?.timeline?.render?.();
    updatePlayheadVisuals();
  }
});

window.saveCurrentProjectShortcut = async () => {
  try {
    await persistProjectMeta();
    await invoke("update_project_segments", { segments: state.segments });
    setProgress(100, 100, "Đã lưu dự án.");
    appendLog("Đã lưu nhanh dự án (Ctrl+S).");
  } catch (err) {
    appendLog(`Lỗi lưu dự án: ${err}`);
  }
};

// Tauri Event Listeners
listen("dub://progress", (event) => {
  const p = event.payload;
  if (Date.now() < progressLockUntil) return;
  setProgress(p.done, p.total, p.message, true);
  const now = Date.now();
  if (!window.__lastSysStatusAt || now - window.__lastSysStatusAt > 4000) {
    window.__lastSysStatusAt = now;
    refreshSystemStatus();
  }
});

listen("dub://log", (event) => {
  appendLog(event.payload);
});

listen("dub://translate-partial", (event) => {
  if (Array.isArray(event.payload) && event.payload.length) {
    state.segments = event.payload;
    renderSubtitleTable();
    renderMultiTrackTimeline();
    updateSubOverlayPreview();
    if (state.selectedCueIdx >= 0) selectCue(state.selectedCueIdx, false);
  }
});

// Layer Focus Selection
function selectLayer(layer, switchInspector = true, skipBlurOverlayRender = false) {
  state.activeLayer = layer;
  document.getElementById("btn-focus-text").classList.toggle("active", layer === "text");
  document.getElementById("btn-focus-banner").classList.toggle("active", layer === "banner");
  document.getElementById("btn-focus-logo").classList.toggle("active", layer === "logo");
  const focusBlurBtn = document.getElementById("btn-focus-blur");
  if (focusBlurBtn) focusBlurBtn.classList.toggle("active", layer === "blur");
  if (canvasOverlay) canvasOverlay.classList.toggle("editing-blur", layer === "blur");

  subOverlay.classList.toggle("selected-layer", layer === "text");
  subBannerImg.classList.toggle("selected-layer", layer === "banner");
  logoPreviewImg.classList.toggle("selected-layer", layer === "logo");

  const labelMap = {
    text: "Chữ Phụ Đề",
    banner: "Ảnh Nền Banner",
    logo: "Logo Thương Hiệu",
    blur: "Xóa Phụ Đề",
  };
  document.getElementById("active-layer-pill").textContent = labelMap[layer] || "Chữ Phụ Đề";

  if (switchInspector) {
    if (layer === "logo") activateRightTab("logo");
    else if (layer === "blur") activateLeftTab("delogo");
    else activateRightTab("style");
  }
  if (!skipBlurOverlayRender && typeof renderBlurShapesOverlay === "function") {
    renderBlurShapesOverlay();
  }
  if (typeof syncSelectionUI === "function") {
    syncSelectionUI(false);
  }
}

document.getElementById("btn-focus-text").addEventListener("click", () => selectLayer("text", true));
document.getElementById("btn-focus-banner").addEventListener("click", () => selectLayer("banner", true));
document.getElementById("btn-focus-logo").addEventListener("click", () => selectLayer("logo", true));
document.getElementById("btn-focus-blur").addEventListener("click", () => selectLayer("blur", true));

// Hardsub & Banner Config Builder
function getHardsubConfigFromUI() {
  const bgMode = document.getElementById("sub-bg-mode").value;
  return {
    enabled: document.getElementById("hardsub-enabled").checked,
    font_name: document.getElementById("sub-font").value,
    font_size: parseInt(document.getElementById("sub-size").value, 10) || 44,
    bold: document.getElementById("sub-bold").checked,
    pos_x_pct: numVal("sub-pos-x", 50),
    pos_y_pct: numVal("sub-pos-y", 88),
    bg_mode: bgMode,
    bg_opacity: numVal("sub-bg-opacity", 0.92),
    mask_w_pct: numVal("sub-mask-w", 68),
    mask_h_pct: numVal("sub-mask-h", 7.8),
    mask_always: document.getElementById("sub-mask-always").checked,
    margin_v: 18,
    bg_image_path: document.getElementById("sub-banner-path").value || "",
    banner_x_pct: numVal("sub-banner-x", 50),
    banner_y_pct: numVal("sub-banner-y", 88),
    banner_scale_pct: numVal("sub-banner-scale", 76),
    blur_under: document.getElementById("sub-blur-under").checked,
    text_color: document.getElementById("sub-text-color").value || "#ffffff",
    outline_color: document.getElementById("sub-outline-color").value || "#000000",
    words_per_line: parseInt(document.getElementById("sub-words-per-line")?.value || "0", 10) || 0,
    animation: document.getElementById("sub-animation")?.value || "none",
  };
}

function toggleSubModePanels() {
  const mode = document.getElementById("sub-bg-mode").value;
  const imgPanel = document.getElementById("banner-image-controls");
  const bandPanel = document.getElementById("band-size-controls");
  imgPanel.classList.toggle("hidden", mode !== "image");
  bandPanel.classList.toggle("hidden", mode === "image" || mode === "none" || mode === "box");
}

function updateSubOverlayPreview() {
  const hs = getHardsubConfigFromUI();
  toggleSubModePanels();

  document.getElementById("sub-size-val").textContent = hs.font_size;
  document.getElementById("sub-pos-x-val").textContent = hs.pos_x_pct.toFixed(1);
  document.getElementById("sub-pos-y-val").textContent = hs.pos_y_pct.toFixed(1);
  document.getElementById("sub-banner-scale-val").textContent = Math.round(hs.banner_scale_pct);
  document.getElementById("sub-banner-x-val").textContent = hs.banner_x_pct.toFixed(1);
  document.getElementById("sub-banner-y-val").textContent = hs.banner_y_pct.toFixed(1);
  document.getElementById("sub-bg-opacity-val").textContent = Math.round(hs.bg_opacity * 100);
  document.getElementById("sub-mask-w-val").textContent = Math.round(hs.mask_w_pct);
  document.getElementById("sub-mask-h-val").textContent = hs.mask_h_pct.toFixed(1);

  const subTrackHidden = Boolean(
    window.editorStore?.project?.timeline?.tracks?.some((t) => t.kind === "subtitle" && t.hidden)
  );
  const hasMedia = Boolean(state.videoPath || state.videoClips.length);
  if (!hs.enabled || !hasMedia || subTrackHidden) {
    subOverlay.classList.add("hidden");
    subBannerImg.classList.add("hidden");
    if (subDelogoBgCanvas) subDelogoBgCanvas.classList.add("hidden");
    return;
  }

  const t = state.playheadSec || 0;
  const active = state.segments.find((s) => !s.hide_sub && t >= s.start_sec && t <= s.end_sec);
  let txt = active ? (active.translated_text || "").trim() || (active.original_text || "").trim() : "";
  let chunkKey = active ? `${active.id}:0` : "";
  if (active && txt && hs.words_per_line > 0) {
    const words = txt.split(/\s+/).filter(Boolean);
    if (words.length > hs.words_per_line) {
      const chunks = [];
      for (let i = 0; i < words.length; i += hs.words_per_line) {
        chunks.push(words.slice(i, i + hs.words_per_line).join(" "));
      }
      const totalWeight = chunks.reduce((acc, c) => acc + Math.max(1, c.length), 0);
      const totalDur = Math.max(0.2, active.end_sec - active.start_sec);
      const elapsed = Math.max(0, t - active.start_sec);
      let accTime = 0;
      let chosenIdx = chunks.length - 1;
      for (let i = 0; i < chunks.length; i++) {
        const dur = totalDur * (Math.max(1, chunks[i].length) / totalWeight);
        if (elapsed <= accTime + dur || i === chunks.length - 1) {
          chosenIdx = i;
          break;
        }
        accTime += dur;
      }
      txt = chunks[chosenIdx];
      chunkKey = `${active.id}:${chosenIdx}`;
    }
  }
  const hasCue = Boolean(txt);

  // Banner image layer: chỉ hiện khi đang có câu phụ đề (hoặc bật "Hiện nền liên tục" VÀ còn phụ đề hiển thị)
  const bannerActive = hs.bg_mode === "image" && hs.bg_image_path.trim().length > 0;
  const hasVisibleSubs = state.segments.some((s) => !s.hide_sub);
  const shouldShowBanner = bannerActive && (hasCue || (hs.mask_always && hasVisibleSubs));
  if (shouldShowBanner) {
    const url = convertFileSrc(hs.bg_image_path);
    if (subBannerImg.dataset.rawPath !== hs.bg_image_path) {
      subBannerImg.dataset.rawPath = hs.bg_image_path;
      subBannerImg.src = url;
    }
    subBannerImg.style.left = `${hs.banner_x_pct}%`;
    subBannerImg.style.top = `${hs.banner_y_pct}%`;
    subBannerImg.style.width = `${hs.banner_scale_pct}%`;
    subBannerImg.style.opacity = hs.bg_opacity.toFixed(2);
    subBannerImg.classList.remove("hidden");
  } else {
    subBannerImg.classList.add("hidden");
  }

  // Transparent pixel-interpolation background under subtitle text (Delogo / Edge Stretch)
  const isDelogoBg = hs.bg_mode === "delogo" || hs.bg_mode === "stretch";
  const shouldShowDelogoBg = isDelogoBg && (hasCue || (hs.mask_always && hasVisibleSubs));
  if (subDelogoBgCanvas) {
    if (shouldShowDelogoBg) {
      subDelogoBgCanvas.style.left = `${hs.pos_x_pct}%`;
      subDelogoBgCanvas.style.top = `${hs.pos_y_pct}%`;
      subDelogoBgCanvas.style.width = `${hs.mask_w_pct}%`;
      subDelogoBgCanvas.style.height = `${hs.mask_h_pct}%`;
      subDelogoBgCanvas.classList.remove("hidden");
      requestAnimationFrame(() =>
        paintDelogoPreviewCanvas(subDelogoBgCanvas, {
          shape: hs.bg_mode,
          x_pct: hs.pos_x_pct,
          y_pct: hs.pos_y_pct,
          w_pct: hs.mask_w_pct,
          h_pct: hs.mask_h_pct,
          blur_strength: hs.bg_mode === "stretch" ? 12 : 0,
        })
      );
    } else {
      subDelogoBgCanvas.classList.add("hidden");
    }
  }

  // Tuyệt đối không hiện chữ mẫu khi chưa tạo phụ đề hoặc kim đỏ không nằm trong câu nào
  if (!hasCue) {
    subOverlay.classList.add("hidden");
    return;
  }

  const overlayH = canvasOverlay.clientHeight || 360;
  const scaledPx = Math.max(9, (hs.font_size * overlayH) / 1080.0);
  const outlineHex = hs.outline_color || "#000000";

  const prevChunkKey = subOverlay.dataset.popupKey || "";
  subOverlay.textContent = txt.trim() ? txt : "\u00A0";
  if (hs.animation === "popup") {
    if (prevChunkKey !== chunkKey || !subOverlay.classList.contains("anim-popup")) {
      subOverlay.dataset.popupKey = chunkKey;
      subOverlay.classList.remove("anim-popup");
      void subOverlay.offsetWidth;
      subOverlay.classList.add("anim-popup");
    }
  } else {
    subOverlay.dataset.popupKey = "";
    subOverlay.classList.remove("anim-popup");
  }
  subOverlay.style.left = `${hs.pos_x_pct}%`;
  subOverlay.style.top = `${hs.pos_y_pct}%`;
  subOverlay.style.fontFamily = `"${hs.font_name}", "Segoe UI", Arial, sans-serif`;
  subOverlay.style.fontSize = `${scaledPx.toFixed(1)}px`;
  subOverlay.style.fontWeight = hs.bold ? "700" : "400";
  subOverlay.style.color = hs.text_color || "#ffffff";
  subOverlay.style.textShadow = `-1.2px -1.2px 0 ${outlineHex}, 1.2px -1.2px 0 ${outlineHex}, -1.2px 1.2px 0 ${outlineHex}, 1.2px 1.2px 0 ${outlineHex}`;

  if (hs.bg_mode === "image" || hs.bg_mode === "none" || isDelogoBg) {
    subOverlay.style.backgroundColor = "transparent";
    subOverlay.style.backdropFilter = !isDelogoBg && hs.blur_under ? "blur(5px)" : "none";
    subOverlay.style.minWidth = "auto";
    subOverlay.style.minHeight = "auto";
  } else {
    subOverlay.style.backgroundColor = `rgba(0, 0, 0, ${hs.bg_opacity.toFixed(2)})`;
    subOverlay.style.backdropFilter = hs.bg_mode === "blur" || hs.blur_under ? "blur(6px)" : "none";
    subOverlay.style.minWidth = hs.bg_mode === "box" ? "auto" : `${hs.mask_w_pct}%`;
    subOverlay.style.minHeight = hs.bg_mode === "box" ? "auto" : `${hs.mask_h_pct}%`;
  }
  subOverlay.classList.remove("hidden");
}

function getLogoCoords() {
  const pos = document.getElementById("logo-position").value;
  if (pos === "custom") {
    return { x: numVal("logo-x-pct", 88), y: numVal("logo-y-pct", 10) };
  }
  if (pos === "top-left") return { x: 10, y: 12 };
  if (pos === "top-right") return { x: 90, y: 12 };
  if (pos === "bottom-left") return { x: 10, y: 88 };
  if (pos === "center") return { x: 50, y: 50 };
  return { x: 90, y: 88 };
}

function updateLogoOverlayPreview() {
  const enabled = document.getElementById("logo-enabled").checked;
  const path = document.getElementById("logo-path").value;
  const scale = numVal("logo-scale", 12);
  const op = numVal("logo-opacity", 0.95);
  document.getElementById("logo-scale-val").textContent = Math.round(scale);
  document.getElementById("logo-opacity-val").textContent = Math.round(op * 100);

  const coords = getLogoCoords();
  document.getElementById("logo-x-pct").value = coords.x.toFixed(1);
  document.getElementById("logo-y-pct").value = coords.y.toFixed(1);
  document.getElementById("logo-x-val").textContent = coords.x.toFixed(1);
  document.getElementById("logo-y-val").textContent = coords.y.toFixed(1);

  if (!enabled || !path || (!state.videoPath && !state.videoClips.length)) {
    logoPreviewImg.classList.add("hidden");
    return;
  }

  const t = state.playheadSec || 0;
  const start = numVal("logo-start", 0);
  const end = numVal("logo-end", 0);
  const visible = t >= start && (end <= 0 || t <= end);
  if (!visible) {
    logoPreviewImg.classList.add("hidden");
    return;
  }

  if (logoPreviewImg.dataset.rawPath !== path) {
    logoPreviewImg.dataset.rawPath = path;
    logoPreviewImg.src = convertFileSrc(path);
  }
  logoPreviewImg.classList.remove("hidden");
  logoPreviewImg.style.width = `${scale}%`;
  logoPreviewImg.style.opacity = op.toFixed(2);
  logoPreviewImg.style.left = `${coords.x}%`;
  logoPreviewImg.style.top = `${coords.y}%`;
}

// Generic Canvas Overlay Drag Binder
function bindCanvasDraggable(el, layerName, onDragPct) {
  let dragging = false;
  el.addEventListener("pointerdown", (e) => {
    dragging = true;
    selectLayer(layerName, true);
    el.setPointerCapture(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
  });
  el.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const rect = canvasOverlay.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const px = Math.min(98, Math.max(2, ((e.clientX - rect.left) / rect.width) * 100));
    const py = Math.min(98, Math.max(2, ((e.clientY - rect.top) / rect.height) * 100));
    onDragPct(px, py);
    saveEditorPrefs();
  });
  const stop = () => {
    dragging = false;
  };
  el.addEventListener("pointerup", stop);
  el.addEventListener("pointercancel", stop);
}

bindCanvasDraggable(subOverlay, "text", (px, py) => {
  document.getElementById("sub-pos-x").value = px.toFixed(1);
  document.getElementById("sub-pos-y").value = py.toFixed(1);
  updateSubOverlayPreview();
});

bindCanvasDraggable(subBannerImg, "banner", (px, py) => {
  document.getElementById("sub-banner-x").value = px.toFixed(1);
  document.getElementById("sub-banner-y").value = py.toFixed(1);
  updateSubOverlayPreview();
});

bindCanvasDraggable(logoPreviewImg, "logo", (px, py) => {
  document.getElementById("logo-position").value = "custom";
  document.getElementById("logo-x-pct").value = px.toFixed(1);
  document.getElementById("logo-y-pct").value = py.toFixed(1);
  updateLogoOverlayPreview();
});

// Blur / Delogo Shapes (Draggable & Resizable Regions for Transparent Delogo / Edge Stretch / Blur)
const SHAPE_LABELS = {
  delogo: "Kéo biên trong suốt",
  stretch: "Kéo pixel dọc",
  rect: "Chữ nhật mờ",
  rounded: "Bo góc mờ",
  ellipse: "Elip / Tròn",
  feather: "Tán biên mờ",
};

let _delogoScratch = null;
function _getDelogoScratch() {
  if (!_delogoScratch) _delogoScratch = document.createElement("canvas");
  return _delogoScratch;
}

function paintDelogoPreviewCanvas(canvas, bs) {
  if (!canvas || !videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return;
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const wPct = Math.min(98, Math.max(2, Number(bs.w_pct || 32)));
  const hPct = Math.min(98, Math.max(2, Number(bs.h_pct || 10)));
  const xPct = Math.min(99, Math.max(1, Number(bs.x_pct || 50)));
  const yPct = Math.min(99, Math.max(1, Number(bs.y_pct || 87)));

  const sw = Math.max(4, Math.round((vw * wPct) / 100));
  const sh = Math.max(4, Math.round((vh * hPct) / 100));
  const sx = Math.max(1, Math.min(vw - sw - 1, Math.round((vw * xPct) / 100 - sw / 2)));
  const sy = Math.max(1, Math.min(vh - sh - 1, Math.round((vh * yPct) / 100 - sh / 2)));

  const dw = Math.max(32, Math.min(360, canvas.clientWidth || 200));
  const dh = Math.max(14, Math.min(180, canvas.clientHeight || 40));
  if (canvas.width !== dw) canvas.width = dw;
  if (canvas.height !== dh) canvas.height = dh;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const stripY = Math.min(4, Math.max(1, sy));
  const topY = Math.max(0, sy - stripY);
  const botH = Math.min(4, Math.max(1, vh - (sy + sh)));
  const botY = Math.min(vh - botH, sy + sh);

  ctx.clearRect(0, 0, dw, dh);
  const softPx = bs.shape === "stretch" ? Math.max(0, Math.round((bs.blur_strength ?? 12) / 6)) : 1;
  ctx.filter = softPx > 0 ? `blur(${softPx}px)` : "none";

  // Vertical clean-border stretch & blend (top edge fades to bottom edge)
  ctx.globalAlpha = 1.0;
  ctx.drawImage(videoEl, sx, topY, sw, stripY, 0, 0, dw, dh);

  const scratch = _getDelogoScratch();
  if (scratch.width !== dw) scratch.width = dw;
  if (scratch.height !== dh) scratch.height = dh;
  const sctx = scratch.getContext("2d");
  sctx.clearRect(0, 0, dw, dh);
  sctx.globalCompositeOperation = "source-over";
  sctx.drawImage(videoEl, sx, botY, sw, botH, 0, 0, dw, dh);
  sctx.globalCompositeOperation = "destination-in";
  const gradV = sctx.createLinearGradient(0, 0, 0, dh);
  gradV.addColorStop(0, "rgba(0,0,0,0)");
  gradV.addColorStop(1, "rgba(0,0,0,1)");
  sctx.fillStyle = gradV;
  sctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(scratch, 0, 0);

  if (bs.shape === "delogo") {
    // Blend horizontal clean-border samples (left + right edges) for 4-edge delogo interpolation preview
    const stripX = Math.min(3, Math.max(1, sx));
    const leftX = Math.max(0, sx - stripX);
    const rightW = Math.min(3, Math.max(1, vw - (sx + sw)));
    const rightX = Math.min(vw - rightW, sx + sw);

    sctx.clearRect(0, 0, dw, dh);
    sctx.globalCompositeOperation = "source-over";
    sctx.drawImage(videoEl, leftX, sy, stripX, sh, 0, 0, dw, dh);
    sctx.globalCompositeOperation = "destination-in";
    const gradL = sctx.createLinearGradient(0, 0, dw, 0);
    gradL.addColorStop(0, "rgba(0,0,0,0.45)");
    gradL.addColorStop(0.5, "rgba(0,0,0,0)");
    sctx.fillStyle = gradL;
    sctx.fillRect(0, 0, dw, dh);
    ctx.drawImage(scratch, 0, 0);

    sctx.clearRect(0, 0, dw, dh);
    sctx.globalCompositeOperation = "source-over";
    sctx.drawImage(videoEl, rightX, sy, rightW, sh, 0, 0, dw, dh);
    sctx.globalCompositeOperation = "destination-in";
    const gradR = sctx.createLinearGradient(0, 0, dw, 0);
    gradR.addColorStop(0.5, "rgba(0,0,0,0)");
    gradR.addColorStop(1, "rgba(0,0,0,0.45)");
    sctx.fillStyle = gradR;
    sctx.fillRect(0, 0, dw, dh);
    ctx.drawImage(scratch, 0, 0);
  }
  ctx.filter = "none";
}

function refreshDelogoCanvases() {
  if (blurShapesLayer) {
    const canvases = blurShapesLayer.querySelectorAll("canvas.delogo-live-canvas");
    canvases.forEach((cvs) => {
      const idx = parseInt(cvs.dataset.shapeIdx, 10);
      const bs = (state.blurShapes || [])[idx];
      if (bs && (bs.shape === "delogo" || bs.shape === "stretch")) {
        paintDelogoPreviewCanvas(cvs, bs);
      }
    });
  }
  if (subDelogoBgCanvas && !subDelogoBgCanvas.classList.contains("hidden")) {
    const hs = getHardsubConfigFromUI();
    if (hs.bg_mode === "delogo" || hs.bg_mode === "stretch") {
      paintDelogoPreviewCanvas(subDelogoBgCanvas, {
        shape: hs.bg_mode,
        x_pct: hs.pos_x_pct,
        y_pct: hs.pos_y_pct,
        w_pct: hs.mask_w_pct,
        h_pct: hs.mask_h_pct,
        blur_strength: hs.bg_mode === "stretch" ? 12 : 0,
      });
    }
  }
}

let _delogoRafId = 0;
function startDelogoPlaybackLoop() {
  if (_delogoRafId) return;
  const tick = () => {
    _delogoRafId = 0;
    const hasDelogoShape = (state.blurShapes || []).some(
      (b) => b.enabled !== false && (b.shape === "delogo" || b.shape === "stretch")
    );
    const subBgMode = document.getElementById("sub-bg-mode")?.value;
    const hasSubDelogo = subBgMode === "delogo" || subBgMode === "stretch";
    if (!videoEl.paused && (hasDelogoShape || hasSubDelogo)) {
      refreshDelogoCanvases();
      _delogoRafId = requestAnimationFrame(tick);
    }
  };
  _delogoRafId = requestAnimationFrame(tick);
}

function syncBlurInputsToShape(bs) {
  if (!bs) return;
  const isDelogo = bs.shape === "delogo";
  const isStretch = bs.shape === "stretch";
  document.getElementById("blur-enabled").checked = bs.enabled !== false;
  document.getElementById("blur-shape-type").value = bs.shape || "delogo";
  document.getElementById("blur-strength").value = bs.blur_strength ?? (isStretch ? 12 : 18);
  document.getElementById("blur-strength-val").textContent = Math.round(bs.blur_strength ?? (isStretch ? 12 : 18));
  document.getElementById("blur-tint").value = (bs.tint_opacity ?? 0).toFixed(2);
  document.getElementById("blur-tint-val").textContent = Math.round((bs.tint_opacity ?? 0) * 100);
  document.getElementById("blur-w").value = Math.round(bs.w_pct ?? 68);
  document.getElementById("blur-w-val").textContent = Math.round(bs.w_pct ?? 68);
  document.getElementById("blur-h").value = Math.round(bs.h_pct ?? 10);
  document.getElementById("blur-h-val").textContent = Math.round(bs.h_pct ?? 10);
  document.getElementById("blur-x").value = Math.round(bs.x_pct ?? 50);
  document.getElementById("blur-x-val").textContent = Math.round(bs.x_pct ?? 50);
  document.getElementById("blur-y").value = Math.round(bs.y_pct ?? 87);
  document.getElementById("blur-y-val").textContent = Math.round(bs.y_pct ?? 87);
  document.getElementById("blur-start").value = bs.start_sec ?? 0;
  document.getElementById("blur-end").value = bs.end_sec ?? 0;
  const extraBox = document.getElementById("blur-extra-controls");
  if (extraBox) extraBox.classList.toggle("hidden", isDelogo);
}

function renderBlurInspector() {
  const listEl = document.getElementById("blur-shapes-list");
  const editorBox = document.getElementById("blur-editor-box");
  const focusBlurBtn = document.getElementById("btn-focus-blur");
  const confirmBtn = document.getElementById("btn-confirm-delogo");
  if (!listEl || !editorBox) return;

  const shapes = state.blurShapes || [];
  if (focusBlurBtn) focusBlurBtn.classList.toggle("hidden", shapes.length === 0);
  if (confirmBtn) confirmBtn.disabled = !shapes.some((s) => s.enabled !== false);

  listEl.innerHTML = "";
  if (shapes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "small-muted";
    empty.style.padding = "4px 6px";
    empty.textContent = "Chưa có vùng xóa sub nào. Bấm nút bên trên để thêm.";
    listEl.appendChild(empty);
    editorBox.classList.add("hidden");
    return;
  }

  if (state.selectedBlurIdx < 0 || state.selectedBlurIdx >= shapes.length) {
    state.selectedBlurIdx = 0;
  }

  shapes.forEach((bs, idx) => {
    const row = document.createElement("div");
    row.className = `blur-item-row${idx === state.selectedBlurIdx ? " active" : ""}`;
    const label = SHAPE_LABELS[bs.shape] || bs.shape || "Shape";
    const timeTag = bs.end_sec > bs.start_sec && bs.end_sec > 0
      ? `${(bs.start_sec || 0).toFixed(1)}-${bs.end_sec.toFixed(1)}s`
      : "Suốt video";
    row.innerHTML = `<span>#${idx + 1} ${label}</span><span class="small-muted mono">${bs.enabled === false ? "Tắt" : timeTag}</span>`;
    row.addEventListener("click", () => {
      state.selectedBlurIdx = idx;
      state.selectedVideoClipIdx = -1;
      clearCueSelections();
      renderBlurInspector();
      renderBlurShapesOverlay();
      renderMultiTrackTimeline();
      selectLayer("blur", false);
    });
    listEl.appendChild(row);
  });

  editorBox.classList.remove("hidden");
  syncBlurInputsToShape(shapes[state.selectedBlurIdx]);
}

function renderBlurShapesOverlay() {
  if (!blurShapesLayer) return;
  blurShapesLayer.innerHTML = "";
  if (!state.videoPath && !state.videoClips.length) return;

  const t = state.playheadSec || 0;
  (state.blurShapes || []).forEach((bs, idx) => {
    if (bs.enabled === false) return;
    const s = bs.start_sec || 0;
    const e = bs.end_sec || 0;
    if (t < s || (e > s && e > 0 && t > e)) return;

    const box = document.createElement("div");
    const shapeType = bs.shape || "rounded";
    const isDelogoLike = shapeType === "delogo" || shapeType === "stretch";
    const shapeClass = `shape-${shapeType}`;
    const isActive = state.activeLayer === "blur" && idx === state.selectedBlurIdx;
    box.className = `blur-shape-box ${shapeClass}${isActive ? " active-blur-shape" : ""}`;
    box.style.left = `${bs.x_pct}%`;
    box.style.top = `${bs.y_pct}%`;
    box.style.width = `${bs.w_pct}%`;
    box.style.height = `${bs.h_pct}%`;

    let liveCanvas = null;
    if (isDelogoLike) {
      box.style.backdropFilter = "none";
      box.style.backgroundColor = "transparent";
      liveCanvas = document.createElement("canvas");
      liveCanvas.className = "delogo-live-canvas";
      liveCanvas.dataset.shapeIdx = String(idx);
      box.appendChild(liveCanvas);
    } else {
      const cssBlur = Math.max(2, Math.round((bs.blur_strength || 18) * 0.45));
      box.style.backdropFilter = `blur(${cssBlur}px)`;
      box.style.backgroundColor = `rgba(0, 0, 0, ${(bs.tint_opacity ?? 0.2).toFixed(2)})`;
    }

    // Drag move entire blur/delogo box
    box.addEventListener("pointerdown", (ev) => {
      if (ev.target.classList.contains("blur-resize-handle")) return;
      ev.preventDefault();
      ev.stopPropagation();
      state.selectedBlurIdx = idx;
      state.selectedVideoClipIdx = -1;
      clearCueSelections();
      renderBlurInspector();
      selectLayer("blur", true, true);
      document.querySelectorAll(".blur-shape-box").forEach((el, bIdx) => {
        el.classList.toggle("active-blur-shape", bIdx === idx);
      });

      const rect = canvasOverlay.getBoundingClientRect();
      const startClientX = ev.clientX;
      const startClientY = ev.clientY;
      const startXPct = bs.x_pct;
      const startYPct = bs.y_pct;

      const onMove = (me) => {
        if (rect.width <= 0 || rect.height <= 0) return;
        const dx = ((me.clientX - startClientX) / rect.width) * 100;
        const dy = ((me.clientY - startClientY) / rect.height) * 100;
        bs.x_pct = +Math.min(98, Math.max(2, startXPct + dx)).toFixed(1);
        bs.y_pct = +Math.min(98, Math.max(2, startYPct + dy)).toFixed(1);
        box.style.left = `${bs.x_pct}%`;
        box.style.top = `${bs.y_pct}%`;
        syncBlurInputsToShape(bs);
        if (liveCanvas) paintDelogoPreviewCanvas(liveCanvas, bs);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        renderBlurShapesOverlay();
        renderMultiTrackTimeline();
        persistProjectMeta();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });

    // Edge-anchored 4-corner resize handles
    ["nw", "ne", "sw", "se"].forEach((dir) => {
      const h = document.createElement("div");
      h.className = `blur-resize-handle ${dir}`;
      h.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        state.selectedBlurIdx = idx;
        selectLayer("blur", true, true);
        document.querySelectorAll(".blur-shape-box").forEach((el, bIdx) => {
          el.classList.toggle("active-blur-shape", bIdx === idx);
        });

        const rect = canvasOverlay.getBoundingClientRect();
        const startClientX = ev.clientX;
        const startClientY = ev.clientY;
        const l0 = bs.x_pct - bs.w_pct / 2;
        const r0 = bs.x_pct + bs.w_pct / 2;
        const t0 = bs.y_pct - bs.h_pct / 2;
        const b0 = bs.y_pct + bs.h_pct / 2;

        const onMove = (me) => {
          if (rect.width <= 0 || rect.height <= 0) return;
          const dx = ((me.clientX - startClientX) / rect.width) * 100;
          const dy = ((me.clientY - startClientY) / rect.height) * 100;
          let l = l0;
          let r = r0;
          let top = t0;
          let bot = b0;
          if (dir.includes("w")) l = Math.max(0, Math.min(r0 - 3, l0 + dx));
          if (dir.includes("e")) r = Math.min(100, Math.max(l0 + 3, r0 + dx));
          if (dir.includes("n")) top = Math.max(0, Math.min(b0 - 3, t0 + dy));
          if (dir.includes("s")) bot = Math.min(100, Math.max(t0 + 3, b0 + dy));

          if (r - l > 96) {
            if (dir.includes("w")) l = r - 96;
            else r = l + 96;
          }
          if (bot - top > 96) {
            if (dir.includes("n")) top = bot - 96;
            else bot = top + 96;
          }

          bs.w_pct = +(r - l).toFixed(1);
          bs.h_pct = +(bot - top).toFixed(1);
          bs.x_pct = +((l + r) / 2).toFixed(1);
          bs.y_pct = +((top + bot) / 2).toFixed(1);
          box.style.left = `${bs.x_pct}%`;
          box.style.top = `${bs.y_pct}%`;
          box.style.width = `${bs.w_pct}%`;
          box.style.height = `${bs.h_pct}%`;
          syncBlurInputsToShape(bs);
          if (liveCanvas) paintDelogoPreviewCanvas(liveCanvas, bs);
        };
        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          renderBlurInspector();
          renderBlurShapesOverlay();
          renderMultiTrackTimeline();
          persistProjectMeta();
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      });
      box.appendChild(h);
    });

    blurShapesLayer.appendChild(box);
    if (liveCanvas) {
      requestAnimationFrame(() => paintDelogoPreviewCanvas(liveCanvas, bs));
    }
  });
}

async function addBlurShape(shape = "delogo") {
  pushUndoSnapshot();
  const n = (state.blurShapes || []).length;
  const isDelogoLike = shape === "delogo" || shape === "stretch";
  const offset = (n % 4) * (isDelogoLike ? 6 : 4);
  const newShape = {
    id: `blur_${Date.now()}_${n}`,
    enabled: true,
    shape,
    x_pct: isDelogoLike ? 50 : Math.min(85, 50 + offset),
    y_pct: Math.max(15, (isDelogoLike ? 87 : 84) - offset),
    w_pct: shape === "ellipse" ? 18 : isDelogoLike ? 68 : 32,
    h_pct: shape === "ellipse" ? 18 : isDelogoLike ? 10 : 12,
    blur_strength: shape === "delogo" ? 0 : shape === "stretch" ? 12 : 18,
    tint_opacity: isDelogoLike ? 0 : 0.2,
    start_sec: 0,
    end_sec: 0,
  };
  state.blurShapes.push(newShape);
  state.selectedBlurIdx = state.blurShapes.length - 1;
  state.selectedVideoClipIdx = -1;
  clearCueSelections();
  renderBlurInspector();
  renderBlurShapesOverlay();
  renderMultiTrackTimeline();
  selectLayer("blur", true);
  await persistProjectMeta();
  appendLog(`Đã thêm vùng xóa sub (${SHAPE_LABELS[shape] || shape}).`);
}

async function deleteSelectedBlurShape() {
  const idx = state.selectedBlurIdx;
  if (idx < 0 || !state.blurShapes[idx]) return;
  pushUndoSnapshot();
  state.blurShapes.splice(idx, 1);
  state.selectedBlurIdx = state.blurShapes.length > 0 ? Math.min(idx, state.blurShapes.length - 1) : -1;
  renderBlurInspector();
  renderBlurShapesOverlay();
  renderMultiTrackTimeline();
  syncSelectionUI(false);
  await persistProjectMeta();
  appendLog("Đã xóa vùng xóa sub.");
}

document.getElementById("btn-quick-add-blur").addEventListener("click", () => addBlurShape("delogo"));
document.querySelectorAll(".blur-add-btn").forEach((btn) => {
  btn.addEventListener("click", () => addBlurShape(btn.dataset.blurShape || "delogo"));
});
document.getElementById("btn-delete-blur").addEventListener("click", deleteSelectedBlurShape);

document.getElementById("btn-confirm-delogo")?.addEventListener("click", async () => {
  const activeShapes = (state.blurShapes || []).filter((b) => b.enabled !== false);
  if (!activeShapes.length) {
    return alert("Vui lòng thêm và bật ít nhất 1 vùng xóa sub trước!");
  }
  await persistProjectMeta();
  selectLayer("text", false);
  renderBlurShapesOverlay();
  refreshDelogoCanvases();
  setProgress(100, 100, "Đã lưu vùng Xóa Sub (không xuất MP4).");
  appendLog("Đã áp dụng vùng Xóa Sub trực tiếp trên dự án (không xuất file MP4 trung gian — tự gộp khi Xuất Video).");
});

let blurMetaSaveTimer = null;
function scheduleBlurMetaSave() {
  if (blurMetaSaveTimer) clearTimeout(blurMetaSaveTimer);
  blurMetaSaveTimer = setTimeout(() => persistProjectMeta(), 250);
}

[
  "blur-enabled",
  "blur-shape-type",
  "blur-strength",
  "blur-tint",
  "blur-w",
  "blur-h",
  "blur-x",
  "blur-y",
  "blur-start",
  "blur-end",
].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  const applyBlurChange = (isCommit) => {
    const bs = state.blurShapes[state.selectedBlurIdx];
    if (!bs) return;
    bs.enabled = document.getElementById("blur-enabled").checked;
    bs.shape = document.getElementById("blur-shape-type").value || "delogo";
    bs.blur_strength = parseInt(document.getElementById("blur-strength").value, 10) || (bs.shape === "delogo" ? 0 : 12);
    bs.tint_opacity = parseFloat(document.getElementById("blur-tint").value) || 0;
    bs.w_pct = numVal("blur-w", 68);
    bs.h_pct = numVal("blur-h", 10);
    bs.x_pct = numVal("blur-x", 50);
    bs.y_pct = numVal("blur-y", 87);
    bs.start_sec = Math.max(0, numVal("blur-start", 0));
    bs.end_sec = Math.max(0, numVal("blur-end", 0));

    document.getElementById("blur-strength-val").textContent = bs.blur_strength;
    document.getElementById("blur-tint-val").textContent = Math.round(bs.tint_opacity * 100);
    document.getElementById("blur-w-val").textContent = Math.round(bs.w_pct);
    document.getElementById("blur-h-val").textContent = Math.round(bs.h_pct);
    document.getElementById("blur-x-val").textContent = Math.round(bs.x_pct);
    document.getElementById("blur-y-val").textContent = Math.round(bs.y_pct);
    const extraBox = document.getElementById("blur-extra-controls");
    if (extraBox) extraBox.classList.toggle("hidden", bs.shape === "delogo");

    const needsRebuild =
      isCommit || id === "blur-enabled" || id === "blur-shape-type" || id === "blur-start" || id === "blur-end";
    if (needsRebuild) {
      renderBlurShapesOverlay();
      renderBlurInspector();
      renderMultiTrackTimeline();
    } else if (blurShapesLayer) {
      // Real-time in-place DOM + delogo canvas update during slider drag without tearing down elements
      const boxes = blurShapesLayer.querySelectorAll(".blur-shape-box");
      const activeBox = Array.from(boxes).find((el) => {
        const cvs = el.querySelector("canvas.delogo-live-canvas");
        return cvs ? Number(cvs.dataset.shapeIdx) === state.selectedBlurIdx : el.classList.contains("active-blur-shape");
      }) || boxes[state.selectedBlurIdx];
      if (activeBox) {
        activeBox.style.left = `${bs.x_pct}%`;
        activeBox.style.top = `${bs.y_pct}%`;
        activeBox.style.width = `${bs.w_pct}%`;
        activeBox.style.height = `${bs.h_pct}%`;
        const liveCanvas = activeBox.querySelector("canvas.delogo-live-canvas");
        if (liveCanvas) {
          paintDelogoPreviewCanvas(liveCanvas, bs);
        } else {
          const cssBlur = Math.max(2, Math.round((bs.blur_strength || 18) * 0.45));
          activeBox.style.backdropFilter = `blur(${cssBlur}px)`;
          activeBox.style.backgroundColor = `rgba(0, 0, 0, ${(bs.tint_opacity ?? 0.2).toFixed(2)})`;
        }
      } else {
        renderBlurShapesOverlay();
      }
    }
    scheduleBlurMetaSave();
  };
  el.addEventListener("input", () => applyBlurChange(false));
  el.addEventListener("change", () => applyBlurChange(true));
});

document.getElementById("btn-center-text-banner").addEventListener("click", () => {
  const bx = document.getElementById("sub-banner-x").value;
  const by = document.getElementById("sub-banner-y").value;
  document.getElementById("sub-pos-x").value = bx;
  document.getElementById("sub-pos-y").value = by;
  updateSubOverlayPreview();
  saveEditorPrefs();
});

// Pick & Clear Banner Image
document.getElementById("btn-pick-sub-banner").addEventListener("click", async () => {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Ảnh Banner (PNG/WebP/JPG)", extensions: ["png", "webp", "jpg", "jpeg"] }],
  });
  if (!picked) return;
  document.getElementById("sub-banner-path").value = picked;
  document.getElementById("sub-bg-mode").value = "image";
  document.getElementById("hardsub-enabled").checked = true;
  selectLayer("banner", true);
  updateSubOverlayPreview();
  renderMultiTrackTimeline();
  saveEditorPrefs();
});

document.getElementById("btn-clear-sub-banner").addEventListener("click", () => {
  document.getElementById("sub-banner-path").value = "";
  subBannerImg.dataset.rawPath = "";
  subBannerImg.classList.add("hidden");
  updateSubOverlayPreview();
  renderMultiTrackTimeline();
  saveEditorPrefs();
});

// Audio Sync & CapCut Transport Bar
function updateLiveVolumes() {
  const origVol = numVal("vol-orig", 0.15);
  const dubVol = numVal("vol-dub", 1.0);
  document.getElementById("vol-orig-val").textContent = origVol.toFixed(2);
  document.getElementById("vol-dub-val").textContent = dubVol.toFixed(2);

  const tlTracks = window.editorStore?.project?.timeline?.tracks || [];
  const mainTrackMuted = tlTracks.some((t) => t.kind === "main" && t.muted);
  const voiceTrackMuted = tlTracks.some((t) => t.kind === "voice" && t.muted);

  const useSepBg = chkUseNoVocals.checked && Boolean(state.noVocalsPath);
  if (useSepBg) {
    videoEl.muted = true;
    bgNoVocalsEl.volume = mainTrackMuted ? 0.0 : Math.min(1.0, Math.max(0.0, origVol));
  } else {
    videoEl.muted = mainTrackMuted;
    bgNoVocalsEl.volume = 0.0;
    bgNoVocalsEl.pause();
  }

  if (chkSyncDub.checked && state.masterWavPath) {
    if (!useSepBg) videoEl.volume = mainTrackMuted ? 0.0 : Math.min(1.0, Math.max(0.0, origVol));
    dubAudioEl.volume = voiceTrackMuted ? 0.0 : Math.min(1.0, Math.max(0.0, dubVol));
  } else {
    if (!useSepBg) videoEl.volume = mainTrackMuted ? 0.0 : 1.0;
    dubAudioEl.volume = 0.0;
  }
}

function syncAuxAudio(el, active) {
  if (!active) return;
  el.playbackRate = videoEl.playbackRate || 1.0;
  el.currentTime = state.playheadSec || 0;
  el.play().catch(() => {});
}

function loadVideoSourceIfNeeded(path, targetSrcSec, autoPlay) {
  if (!path) return;
  if (videoEl.dataset.loadedPath !== path) {
    videoEl.dataset.loadedPath = path;
    state.pendingSeekSec = targetSrcSec;
    state.pendingAutoPlay = Boolean(autoPlay);
    videoEl.src = convertFileSrc(path);
  } else {
    videoEl.currentTime = targetSrcSec;
    if (autoPlay && videoEl.paused) {
      videoEl.play().catch(() => {});
    }
  }
}

function seekAll(sec) {
  const dur = getTimelineDuration();
  const clamped = Math.min(dur, Math.max(0, sec));
  state.playheadSec = clamped;

  if (state.videoClips.length > 0) {
    const pos = timelineToClipPos(clamped);
    if (pos.clip) {
      state.playingClipIdx = pos.clipIdx;
      loadVideoSourceIfNeeded(pos.clip.source_path, pos.sourceSec, false);
    }
  } else if (state.videoPath) {
    videoEl.currentTime = clamped;
  }

  if (state.masterWavPath) dubAudioEl.currentTime = clamped;
  if (state.noVocalsPath) bgNoVocalsEl.currentTime = clamped;
  updatePlayheadVisuals();
  renderBlurShapesOverlay();
  updateSubOverlayPreview();
  updateLogoOverlayPreview();
  window.dispatchEvent(new CustomEvent("dub:playhead", { detail: { sec: clamped } }));
}

function togglePlayPause() {
  if (!state.videoPath && !state.videoClips.length && !videoEl.src) return;
  if (videoEl.paused) {
    if (state.videoClips.length > 0) {
      if (state.playheadSec >= getClipsTotalDuration() - 0.05) {
        seekAll(0);
      }
      const pos = timelineToClipPos(state.playheadSec);
      if (pos.clip) {
        state.playingClipIdx = pos.clipIdx;
        loadVideoSourceIfNeeded(pos.clip.source_path, pos.sourceSec, true);
        return;
      }
    }
    videoEl.play().catch(() => {});
  } else {
    videoEl.pause();
  }
}

function formatTimecode30(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const fTotal = Math.round(s * 30);
  const ff = fTotal % 30;
  const totalSec = Math.floor(fTotal / 30);
  const hrs = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  const p = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${p(mm)}:${p(ss)}:${p(ff)}` : `${p(mm)}:${p(ss)}:${p(ff)}`;
}

function updatePlayheadVisuals() {
  const t = state.playheadSec || 0;
  const total = getTimelineDuration();
  const tcEl = document.getElementById("transport-timecode");
  if (tcEl) {
    tcEl.textContent = `${formatTimecode30(t)} / ${formatTimecode30(total)}`;
  }
  window.dispatchEvent(
    new CustomEvent("dub:playhead", {
      detail: { sec: t, playing: Boolean(videoEl && !videoEl.paused) },
    })
  );
}

videoEl.addEventListener("loadedmetadata", () => {
  if (Number.isFinite(state.pendingSeekSec)) {
    const tSec = state.pendingSeekSec;
    state.pendingSeekSec = null;
    videoEl.currentTime = tSec;
  }
  if (state.pendingAutoPlay) {
    state.pendingAutoPlay = false;
    videoEl.play().catch(() => {});
  }
  fitVideoAspectFrame();
  updatePlayheadVisuals();
});
videoEl.addEventListener("loadeddata", () => {
  refreshDelogoCanvases();
});
const PLAY_SVG = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.2l7.5 4.8-7.5 4.8V3.2z" fill="currentColor" stroke="none"/></svg>';
const PAUSE_SVG = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="3" width="2.8" height="10" rx="0.7" fill="currentColor" stroke="none"/><rect x="9.2" y="3" width="2.8" height="10" rx="0.7" fill="currentColor" stroke="none"/></svg>';
function setPlayBtnState(playing) {
  const btn = document.getElementById("btn-play-pause");
  if (!btn) return;
  btn.innerHTML = playing ? PAUSE_SVG : PLAY_SVG;
  btn.setAttribute("aria-pressed", playing ? "true" : "false");
  btn.setAttribute("aria-label", playing ? "Tạm dừng" : "Phát");
}

videoEl.addEventListener("play", () => {
  setPlayBtnState(true);
  syncAuxAudio(dubAudioEl, chkSyncDub.checked && state.masterWavPath);
  syncAuxAudio(bgNoVocalsEl, chkUseNoVocals.checked && state.noVocalsPath);
  startDelogoPlaybackLoop();
});
videoEl.addEventListener("pause", () => {
  setPlayBtnState(false);
  dubAudioEl.pause();
  bgNoVocalsEl.pause();
  refreshDelogoCanvases();
});
videoEl.addEventListener("ended", () => {
  setPlayBtnState(false);
});
videoEl.addEventListener("ratechange", () => {
  const rate = videoEl.playbackRate || 1.0;
  dubAudioEl.playbackRate = rate;
  bgNoVocalsEl.playbackRate = rate;
});
videoEl.addEventListener("seeking", () => {
  const t = state.playheadSec || 0;
  if (state.masterWavPath) dubAudioEl.currentTime = t;
  if (state.noVocalsPath) bgNoVocalsEl.currentTime = t;
});
videoEl.addEventListener("seeked", () => {
  if (!videoEl.paused) {
    syncAuxAudio(dubAudioEl, chkSyncDub.checked && state.masterWavPath);
    syncAuxAudio(bgNoVocalsEl, chkUseNoVocals.checked && state.noVocalsPath);
  }
  refreshDelogoCanvases();
});
videoEl.addEventListener("timeupdate", () => {
  if (state.pendingSeekSec !== null) return;

  if (state.videoClips.length > 0) {
    let idx = Math.min(state.videoClips.length - 1, Math.max(0, state.playingClipIdx));
    let clip = state.videoClips[idx];
    let clipTlStart = 0;
    for (let i = 0; i < idx; i++) {
      clipTlStart += Math.max(0.05, state.videoClips[i].trim_end - state.videoClips[i].trim_start);
    }
    const curSrc = videoEl.currentTime || 0;
    const clipDur = Math.max(0.05, clip.trim_end - clip.trim_start);

    if (!videoEl.paused && curSrc >= clip.trim_end - 0.04) {
      if (idx + 1 < state.videoClips.length) {
        const nextIdx = idx + 1;
        const nextClip = state.videoClips[nextIdx];
        state.playingClipIdx = nextIdx;
        state.playheadSec = clipTlStart + clipDur;
        loadVideoSourceIfNeeded(nextClip.source_path, nextClip.trim_start || 0, true);
        return;
      }
      videoEl.pause();
      state.playheadSec = getClipsTotalDuration();
    } else {
      const offset = Math.min(clipDur, Math.max(0, curSrc - (clip.trim_start || 0)));
      state.playheadSec = clipTlStart + offset;
    }
  } else {
    state.playheadSec = videoEl.currentTime || 0;
  }

  const t = state.playheadSec || 0;
  updatePlayheadVisuals();
  if (!videoEl.paused) {
    if (chkSyncDub.checked && state.masterWavPath) {
      if (dubAudioEl.paused && Number.isFinite(dubAudioEl.duration) && t < dubAudioEl.duration - 0.1) {
        syncAuxAudio(dubAudioEl, true);
      } else if (Math.abs(dubAudioEl.currentTime - t) > 0.45) {
        dubAudioEl.currentTime = t;
      }
    }
    if (chkUseNoVocals.checked && state.noVocalsPath) {
      if (bgNoVocalsEl.paused && Number.isFinite(bgNoVocalsEl.duration) && t < bgNoVocalsEl.duration - 0.1) {
        syncAuxAudio(bgNoVocalsEl, true);
      } else if (Math.abs(bgNoVocalsEl.currentTime - t) > 0.45) {
        bgNoVocalsEl.currentTime = t;
      }
    }
  }
  renderBlurShapesOverlay();
  updateSubOverlayPreview();
  updateLogoOverlayPreview();
});

document.getElementById("btn-play-pause").addEventListener("click", togglePlayPause);
document.getElementById("btn-jump-start").addEventListener("click", () => seekAll(0));
document.getElementById("btn-step-back").addEventListener("click", () => seekAll((state.playheadSec || 0) - 2));
document.getElementById("btn-step-fwd").addEventListener("click", () => seekAll((state.playheadSec || 0) + 2));

document.getElementById("btn-audition-dub").addEventListener("click", () => {
  if (!state.masterWavPath) return alert("Chưa render file Dubbing Timeline WAV.");
  seekAll(0);
  chkSyncDub.checked = true;
  updateLiveVolumes();
  videoEl.play().catch(() => {});
});

window.addEventListener("keydown", (e) => {
  if (e.code === "Escape") {
    const modal = document.getElementById("project-modal");
    if (modal && !modal.classList.contains("hidden")) {
      modal.classList.add("hidden");
      return;
    }
  }
  const tag = (document.activeElement && document.activeElement.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.code === "Space") {
    e.preventDefault();
    togglePlayPause();
  } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    redoSnapshot();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "y") {
    e.preventDefault();
    redoSnapshot();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    popUndoSnapshot();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
    if (state.videoClips.length > 0 || window.nleUI?.timeline) {
      e.preventDefault();
      if (window.nleUI?.timeline?.splitAtPlayheadSmart) {
        window.nleUI.timeline.splitAtPlayheadSmart();
      } else {
        splitVideoAtPlayhead();
      }
    }
  } else if (e.key === "[") {
    e.preventDefault();
    if (!window.nleUI?.timeline?.trimSelectedToPlayhead?.("left") && state.videoClips.length > 0) {
      trimVideoStartToPlayhead();
    }
  } else if (e.key === "]") {
    e.preventDefault();
    if (!window.nleUI?.timeline?.trimSelectedToPlayhead?.("right") && state.videoClips.length > 0) {
      trimVideoEndFromPlayhead();
    }
  } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "l") {
    e.preventDefault();
    toggleLinkSubVoice();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
    if (state.segments.length > 0) {
      e.preventDefault();
      selectAllSegments();
    }
  } else if (e.code === "Delete" || e.code === "Backspace") {
    if (state.selectedVideoClipIdx >= 0) {
      e.preventDefault();
      deleteSelectedVideoClip();
    } else if (hasAnyCueSelection()) {
      e.preventDefault();
      deleteSelectedSegments();
    } else if (state.activeLayer === "blur" && state.selectedBlurIdx >= 0 && state.blurShapes[state.selectedBlurIdx]) {
      e.preventDefault();
      deleteSelectedBlurShape();
    }
  } else if (e.code === "ArrowLeft") {
    e.preventDefault();
    const step = e.shiftKey ? 1 / 30 : 1.0;
    seekAll((state.playheadSec || 0) - step);
  } else if (e.code === "ArrowRight") {
    e.preventDefault();
    const step = e.shiftKey ? 1 / 30 : 1.0;
    seekAll((state.playheadSec || 0) + step);
  }
});

chkSyncDub.addEventListener("change", () => {
  updateLiveVolumes();
  if (!chkSyncDub.checked) dubAudioEl.pause();
  else if (!videoEl.paused && state.masterWavPath) syncAuxAudio(dubAudioEl, true);
});
chkUseNoVocals.addEventListener("change", () => {
  updateLiveVolumes();
  if (!chkUseNoVocals.checked) bgNoVocalsEl.pause();
  else if (!videoEl.paused && state.noVocalsPath) syncAuxAudio(bgNoVocalsEl, true);
});

// Wire Live Style/Banner/Logo/Audio Events
[
  "hardsub-enabled",
  "sub-font",
  "sub-bold",
  "sub-size",
  "sub-text-color",
  "sub-outline-color",
  "sub-pos-x",
  "sub-pos-y",
  "sub-bg-mode",
  "sub-banner-scale",
  "sub-banner-x",
  "sub-banner-y",
  "sub-bg-opacity",
  "sub-mask-w",
  "sub-mask-h",
  "sub-mask-always",
  "sub-blur-under",
  "sub-words-per-line",
  "sub-animation",
].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("input", () => {
    updateSubOverlayPreview();
    saveEditorPrefs();
  });
  el.addEventListener("change", () => {
    updateSubOverlayPreview();
    renderMultiTrackTimeline();
    saveEditorPrefs();
  });
});

document.getElementById("btn-preset-popup-2w")?.addEventListener("click", () => {
  document.getElementById("hardsub-enabled").checked = true;
  document.getElementById("sub-words-per-line").value = "2";
  document.getElementById("sub-animation").value = "popup";
  document.getElementById("sub-font").value = "Segoe UI";
  document.getElementById("sub-size").value = "58";
  document.getElementById("sub-bold").checked = true;
  document.getElementById("sub-text-color").value = "#ffffff";
  document.getElementById("sub-outline-color").value = "#000000";
  document.getElementById("sub-pos-x").value = "50";
  document.getElementById("sub-pos-y").value = "82";
  document.getElementById("sub-bg-mode").value = "none";
  updateSubOverlayPreview();
  saveEditorPrefs();
  appendLog("Đã áp dụng mẫu phụ đề: Pop-up 2 chữ / dòng.");
});

document.getElementById("btn-preset-standard")?.addEventListener("click", () => {
  document.getElementById("hardsub-enabled").checked = true;
  document.getElementById("sub-words-per-line").value = "0";
  document.getElementById("sub-animation").value = "none";
  document.getElementById("sub-font").value = "Segoe UI";
  document.getElementById("sub-size").value = "44";
  document.getElementById("sub-bold").checked = true;
  document.getElementById("sub-text-color").value = "#ffffff";
  document.getElementById("sub-outline-color").value = "#000000";
  document.getElementById("sub-pos-x").value = "50";
  document.getElementById("sub-pos-y").value = "88";
  document.getElementById("sub-bg-mode").value = "band";
  updateSubOverlayPreview();
  saveEditorPrefs();
  appendLog("Đã khôi phục mẫu phụ đề: Chuẩn 1 dòng.");
});

["logo-enabled", "logo-position", "logo-scale", "logo-opacity", "logo-start", "logo-end"].forEach((id) => {
  const el = document.getElementById(id);
  el.addEventListener("input", () => {
    updateLogoOverlayPreview();
    saveEditorPrefs();
  });
  el.addEventListener("change", () => {
    updateLogoOverlayPreview();
    renderMultiTrackTimeline();
    saveEditorPrefs();
  });
});

["logo-x-pct", "logo-y-pct"].forEach((id) => {
  const el = document.getElementById(id);
  el.addEventListener("input", () => {
    document.getElementById("logo-position").value = "custom";
    updateLogoOverlayPreview();
    saveEditorPrefs();
  });
});

["vol-orig", "vol-dub"].forEach((id) => {
  document.getElementById(id).addEventListener("input", () => {
    updateLiveVolumes();
    saveEditorPrefs();
  });
});

// Project State & Video Loader (Clean Isolation)
let _segSyncTimer = null;
function scheduleSyncSegments() {
  if (_segSyncTimer) clearTimeout(_segSyncTimer);
  _segSyncTimer = setTimeout(async () => {
    try {
      const tl = await invoke("update_project_segments", { segments: state.segments });
      updateMasterWav(tl);
    } catch (e) {
      appendLog(`Sync segments error: ${e}`);
    }
  }, 350);
}

function getLogoConfigFromUI() {
  const logoPos = document.getElementById("logo-position").value;
  const isCustomLogo = logoPos === "custom";
  return {
    enabled: document.getElementById("logo-enabled").checked,
    image_path: document.getElementById("logo-path").value,
    position: logoPos,
    scale_pct: numVal("logo-scale", 12),
    opacity: numVal("logo-opacity", 0.95),
    start_sec: numVal("logo-start", 0),
    end_sec: numVal("logo-end", 0),
    x_pct: isCustomLogo ? numVal("logo-x-pct", 88) : null,
    y_pct: isCustomLogo ? numVal("logo-y-pct", 10) : null,
  };
}

function getLegacySnapshotForStore() {
  return {
    meta: {
      id: state.projectId || "proj_default",
      name: state.projectName || "Dự án 1",
      video_path: state.videoPath || "",
      probe: state.probe,
      no_vocals_path: state.noVocalsPath || "",
      isolated_vocals_path: state.isolatedVocalsPath || "",
      extra_audios: state.extraAudios || [],
      video_clips: state.videoClips || [],
      blur_shapes: state.blurShapes || [],
    },
    segments: state.segments || [],
    hardsub: getHardsubConfigFromUI(),
    logo: getLogoConfigFromUI(),
  };
}

async function applyRestoredSnapshotToApp(snap, logMessage) {
  state._applyingHistory = true;
  try {
    state.videoClips = snap.videoClips || [];
    state.segments = snap.segments || [];
    state.blurShapes = snap.blurShapes || [];
    if (Array.isArray(snap.extraAudios)) {
      state.extraAudios = snap.extraAudios;
      renderExtraAudios();
    }
    state.selectedBlurIdx = state.blurShapes.length
      ? Math.min(Math.max(0, state.selectedBlurIdx), state.blurShapes.length - 1)
      : -1;
    state.selectedVideoClipIdx = -1;
    clearCueSelections();
    state.selectedCueIdx = -1;

    renderBlurInspector();
    renderBlurShapesOverlay();
    renderSubtitleTable();
    renderMultiTrackTimeline();
    syncSelectionUI(false);
    updateSubOverlayPreview();
    seekAll(Math.min(state.playheadSec || 0, getTimelineDuration()));
    await persistProjectMeta();
    const tl = await invoke("update_project_segments", { segments: state.segments });
    updateMasterWav(tl);
    if (logMessage) appendLog(logMessage);
  } finally {
    state._applyingHistory = false;
    updateVideoToolButtons();
  }
}

window.dubAppBridge = {
  getLegacySnapshot: getLegacySnapshotForStore,
  onHistoryStatusChange: () => updateVideoToolButtons(),
  getPlayheadSec: () => state.playheadSec || 0,
  seekTo: (sec) => seekAll(sec),
  setZoomPct: (pct) => setTimelineZoom(pct, { fromTimeline: true }),
  splitMainAtPlayhead: () => splitVideoAtPlayhead(),
  selectLegacyVideoClip: (idx) => {
    state.selectedVideoClipIdx = idx;
    if (idx >= 0) clearCueSelections();
    syncSelectionUI(false);
  },
  selectLegacyCue: (idx) => {
    if (idx >= 0 && idx < state.segments.length) {
      state.selectedVideoClipIdx = -1;
      state.selectedCueIdx = idx;
      syncSelectionUI(false);
      updateSubOverlayPreview();
    }
  },
  selectLegacyCueById: (segId) => {
    const idx = state.segments.findIndex((s) => s.id === segId);
    if (idx >= 0) {
      state.selectedVideoClipIdx = -1;
      state.selectedCueIdx = idx;
      syncSelectionUI(false);
      updateSubOverlayPreview();
    }
  },
  focusSubtitleRow: (segId) => {
    const idx = state.segments.findIndex((s) => s.id === segId);
    if (idx >= 0) {
      selectCue(idx, false);
      const row = document.getElementById(`srt-row-${segId}`);
      if (row) {
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        const ta = row.querySelector('textarea[data-field="trans"]');
        if (ta) ta.focus();
      }
    }
  },
  selectLegacyBlur: (id) => {
    const idx = (state.blurShapes || []).findIndex((b) => b.id === id);
    if (idx >= 0) {
      state.selectedBlurIdx = idx;
      renderBlurInspector();
      renderBlurShapesOverlay();
      selectLayer("blur", true);
    }
  },
  deleteSelectedVideoClip: () => deleteSelectedVideoClip(),
  deleteLegacySelection: () => {
    if (state.selectedVideoClipIdx >= 0) deleteSelectedVideoClip();
    else if (hasAnyCueSelection()) deleteSelectedSegments();
    else if (state.activeLayer === "blur" && state.selectedBlurIdx >= 0) deleteSelectedBlurShape();
  },
  onTrackToggleChange: () => {
    updateLiveVolumes();
    updateSubOverlayPreview();
    renderBlurInspector();
    renderBlurShapesOverlay();
  },
  applyLayeredChangesToLegacyState: (snap) => applyRestoredSnapshotToApp(snap),
  pickFile: (filters) => open({ multiple: false, filters }),
  getMediaInfo: () => ({
    projectId: state.projectId,
    projectName: state.projectName,
    videoPath: state.videoPath,
    probe: state.probe,
    videoClips: state.videoClips || [],
    extraAudios: state.extraAudios || [],
  }),
};

function wireCapCutExportButton(btn, commandName, labelTag) {
  if (!btn) return;
  let sending = false;
  btn.addEventListener("click", async () => {
    if (sending) return;
    if (!state.videoPath && !state.videoClips.length) {
      return alert("Hãy nhập video trước!");
    }
    if (!(await bakeEditedVideoIfNeeded())) return;

    sending = true;
    btn.disabled = true;
    const oldLabel = btn.textContent;
    btn.textContent = "Đang đẩy...";
    beginProgress(`Đang tạo dự án CapCut${labelTag ? ` (${labelTag})` : ""} trên máy...`);
    try {
      const resp = await invoke(commandName, {
        request: {
          project_name: state.projectName || "AI_Dubbing",
          video_path: state.videoPath,
          master_wav_path: state.masterWavPath || null,
          no_vocals_path: state.noVocalsPath || null,
          orig_audio_volume: numVal("vol-orig", 0.15),
          dub_audio_volume: numVal("vol-dub", 1.0),
          segments: state.segments || [],
        },
      });
      setProgress(100, 100, `Đã đẩy dự án "${resp.draft_name}" sang CapCut!`);
      appendLog(`CapCut Draft${labelTag ? ` [${labelTag}]` : ""}: ${resp.draft_dir} (${resp.voice_clips} voice, ${resp.subtitle_cues} phụ đề)`);
      const hasDelogo = (state.blurShapes || []).some((s) => s.enabled !== false);
      const delogoNote = hasDelogo
        ? `\n• Lưu ý Xóa Sub: CapCut Draft dùng video gốc (không tự tạo file _nosub.mp4 trung gian). Nếu cần MP4 thành phẩm đã xóa sub, hãy bấm Xuất Video.`
        : "";
      alert(
        `Đã đẩy sang CapCut thành công!\n\n` +
        `Tên dự án: ${resp.draft_name}\n` +
        `• Voice AI: ${resp.voice_clips} clip\n` +
        `• Phụ đề: ${resp.subtitle_cues} câu\n` +
        `• Thư mục: ${resp.draft_dir}${delogoNote}\n\n` +
        `(Nếu CapCut đang mở sẵn, hãy tắt mở lại CapCut để thấy dự án mới ở đầu danh sách.)`
      );
    } catch (e) {
      failProgress(`Lỗi đẩy CapCut: ${e}`);
      alert(`Lỗi đẩy sang CapCut: ${e}`);
      appendLog(`Lỗi đẩy CapCut: ${e}`);
    } finally {
      sending = false;
      btn.disabled = false;
      btn.textContent = oldLabel;
    }
  });
}

wireCapCutExportButton(document.getElementById("btn-send-to-capcut"), "export_to_capcut_draft", "");

async function persistProjectMeta() {
  try {
    const meta = await invoke("save_project_meta", {
      name: state.projectName || "Dự án 1",
      videoPath: state.videoPath || "",
      noVocalsPath: state.noVocalsPath || "",
      isolatedVocalsPath: state.isolatedVocalsPath || "",
      extraAudios: state.extraAudios || [],
      videoClips: state.videoClips || [],
      blurShapes: state.blurShapes || [],
    });
    state.projectName = meta.name;
    if (meta.probe) state.probe = meta.probe;
    document.getElementById("current-project-name").textContent = meta.name;
    document.getElementById("proj-rename-input").value = meta.name;
    if (!state._applyingHistory && window.editorStore && !window.editorStore.pendingLegacyCheckpoint) {
      window.editorStore.syncFromLegacyMutation(getLegacySnapshotForStore(), { recordHistory: false });
    }
    updateVideoToolButtons();
  } catch (e) {
    appendLog(`Save project meta error: ${e}`);
  }
}

function initDefaultVideoClipsFromMeta(meta) {
  if (Array.isArray(meta.video_clips) && meta.video_clips.length > 0) {
    return meta.video_clips.map((c) => ({ ...c }));
  }
  if (meta.video_path && meta.probe && meta.probe.duration_sec > 0.05) {
    return [
      {
        id: `clip_${Date.now()}`,
        source_path: meta.video_path,
        source_duration: meta.probe.duration_sec,
        trim_start: 0,
        trim_end: meta.probe.duration_sec,
        width: meta.probe.width || 1920,
        height: meta.probe.height || 1080,
        has_audio: meta.probe.has_audio !== false,
      },
    ];
  }
  return [];
}

function pushUndoSnapshot(label = "Chỉnh sửa Timeline") {
  if (state._applyingHistory) return;
  if (window.editorStore) {
    window.editorStore.beginLegacyCheckpoint(label);
  }
  state.undoStack.push({
    videoClips: JSON.parse(JSON.stringify(state.videoClips)),
    segments: JSON.parse(JSON.stringify(state.segments)),
    blurShapes: JSON.parse(JSON.stringify(state.blurShapes || [])),
    extraAudios: JSON.parse(JSON.stringify(state.extraAudios || [])),
  });
  if (state.undoStack.length > 120) state.undoStack.shift();
  state.redoStack = [];
  updateVideoToolButtons();
}

async function popUndoSnapshot() {
  if (window.editorStore?.history?.canUndo()) {
    const res = window.editorStore.undo();
    if (res) {
      const legacy = window.editorStore.extractLegacyState(res.state);
      await applyRestoredSnapshotToApp(legacy, `Đã hoàn tác: ${res.label}`);
      return;
    }
  }
  if (!state.undoStack.length) return;
  const current = {
    videoClips: JSON.parse(JSON.stringify(state.videoClips)),
    segments: JSON.parse(JSON.stringify(state.segments)),
    blurShapes: JSON.parse(JSON.stringify(state.blurShapes || [])),
    extraAudios: JSON.parse(JSON.stringify(state.extraAudios || [])),
  };
  state.redoStack.push(current);
  const snap = state.undoStack.pop();
  await applyRestoredSnapshotToApp(snap, "Đã hoàn tác thao tác trên Timeline.");
}

async function redoSnapshot() {
  if (window.editorStore?.history?.canRedo()) {
    const res = window.editorStore.redo();
    if (res) {
      const legacy = window.editorStore.extractLegacyState(res.state);
      await applyRestoredSnapshotToApp(legacy, `Đã làm lại: ${res.label}`);
      return;
    }
  }
  if (!state.redoStack.length) return;
  const current = {
    videoClips: JSON.parse(JSON.stringify(state.videoClips)),
    segments: JSON.parse(JSON.stringify(state.segments)),
    blurShapes: JSON.parse(JSON.stringify(state.blurShapes || [])),
    extraAudios: JSON.parse(JSON.stringify(state.extraAudios || [])),
  };
  state.undoStack.push(current);
  const snap = state.redoStack.pop();
  await applyRestoredSnapshotToApp(snap, "Đã làm lại thao tác trên Timeline.");
}

function updateVideoToolButtons() {
  const canUndo = Boolean(window.editorStore?.history?.canUndo()) || state.undoStack.length > 0;
  const canRedo = Boolean(window.editorStore?.history?.canRedo()) || state.redoStack.length > 0;
  const undoBtn = document.getElementById("btn-undo");
  if (undoBtn) undoBtn.disabled = !canUndo;
  const redoBtn = document.getElementById("btn-redo");
  if (redoBtn) redoBtn.disabled = !canRedo;

  const bakeBtn = document.getElementById("btn-bake-video");
  if (bakeBtn) bakeBtn.classList.toggle("hidden", !isVideoClipsModified());

  const hasMultiClips = state.videoClips.length > 1;
  const selClip = state.selectedVideoClipIdx;
  const moveL = document.getElementById("btn-move-clip-left");
  const moveR = document.getElementById("btn-move-clip-right");
  if (moveL && moveR) {
    const showMove = selClip >= 0 && hasMultiClips;
    moveL.classList.toggle("hidden", !showMove);
    moveR.classList.toggle("hidden", !showMove);
    moveL.disabled = selClip <= 0;
    moveR.disabled = selClip >= state.videoClips.length - 1;
  }
}

function rippleSubtitlesOnVideoDelete(delStart, delEnd) {
  const cutDur = Math.max(0, delEnd - delStart);
  if (cutDur <= 0.02 || !state.segments.length) return false;
  const next = [];
  for (const s of state.segments) {
    if (s.end_sec <= delStart + 0.01) {
      next.push(s);
    } else if (s.start_sec >= delEnd - 0.01) {
      next.push({
        ...s,
        start_sec: +Math.max(0, s.start_sec - cutDur).toFixed(3),
        end_sec: +Math.max(0.05, s.end_sec - cutDur).toFixed(3),
      });
    } else if (s.start_sec >= delStart && s.end_sec <= delEnd) {
      // Dropped inside cut segment
    } else {
      const nStart = s.start_sec < delStart ? s.start_sec : Math.max(delStart, s.start_sec - cutDur);
      const nEnd = s.end_sec > delEnd ? s.end_sec - cutDur : delStart;
      if (nEnd - nStart >= 0.1) {
        next.push({
          ...s,
          start_sec: +Math.max(0, nStart).toFixed(3),
          end_sec: +Math.max(0.05, nEnd).toFixed(3),
        });
      }
    }
  }
  const changed = next.length !== state.segments.length || cutDur > 0.02;
  state.segments = next;
  return changed;
}

function applyProjectState(projResp) {
  const meta = (projResp && projResp.meta) || {};
  state.projectId = meta.id || "";
  state.projectName = meta.name || "Dự án 1";
  document.getElementById("current-project-name").textContent = state.projectName;
  document.getElementById("proj-rename-input").value = state.projectName;

  videoEl.pause();
  dubAudioEl.pause();
  bgNoVocalsEl.pause();
  lineAuditionEl.pause();

  state.undoStack = [];
  state.redoStack = [];
  state.pendingSeekSec = null;
  state.pendingAutoPlay = false;
  state.playingClipIdx = 0;
  state.selectedVideoClipIdx = -1;
  state.playheadSec = 0;

  state.videoPath = meta.video_path || "";
  state.probe = meta.probe || { duration_sec: 0, width: 1920, height: 1080, has_audio: true };
  state.videoClips = initDefaultVideoClipsFromMeta(meta);

  if (state.videoClips.length > 0) {
    const first = state.videoClips[0];
    videoEl.dataset.loadedPath = first.source_path;
    state.pendingSeekSec = first.trim_start || 0;
    videoEl.src = convertFileSrc(first.source_path);
    const fname = state.videoPath ? state.videoPath.split(/[/\\]/).pop() : first.source_path.split(/[/\\]/).pop();
    const totalDur = getClipsTotalDuration();
    document.getElementById("video-info-label").textContent = `${fname} • ${state.probe.width}x${state.probe.height} • ${totalDur.toFixed(1)}s (${state.videoClips.length} đoạn)`;
  } else if (state.videoPath) {
    videoEl.dataset.loadedPath = state.videoPath;
    videoEl.src = convertFileSrc(state.videoPath);
    const fname = state.videoPath.split(/[/\\]/).pop();
    const durStr = state.probe.duration_sec ? `${state.probe.duration_sec.toFixed(1)}s` : "";
    document.getElementById("video-info-label").textContent = `${fname} • ${state.probe.width}x${state.probe.height}${durStr ? " • " + durStr : ""}`;
  } else {
    videoEl.dataset.loadedPath = "";
    videoEl.removeAttribute("src");
    videoEl.load();
    document.getElementById("video-info-label").textContent = "Chưa nạp video";
  }

  state.noVocalsPath = meta.no_vocals_path || "";
  state.isolatedVocalsPath = meta.isolated_vocals_path || "";
  document.getElementById("bg-audio-path").value = state.noVocalsPath;
  document.getElementById("btn-use-sep-as-ref").disabled = !Boolean(state.isolatedVocalsPath);
  if (state.noVocalsPath) {
    bgNoVocalsEl.src = `${convertFileSrc(state.noVocalsPath)}?t=${Date.now()}`;
    chkUseNoVocals.checked = true;
  } else {
    bgNoVocalsEl.removeAttribute("src");
    bgNoVocalsEl.load();
    chkUseNoVocals.checked = false;
  }
  document.getElementById("sep-audio-preview-box").classList.add("hidden");

  state.extraAudios = Array.isArray(meta.extra_audios) ? meta.extra_audios : [];
  renderExtraAudios();

  state.blurShapes = Array.isArray(meta.blur_shapes) ? meta.blur_shapes : [];
  state.selectedBlurIdx = state.blurShapes.length > 0 ? 0 : -1;

  state.segments = Array.isArray(projResp && projResp.segments) ? projResp.segments : [];
  clearCueSelections();
  state.selectedCueIdx = state.segments.length > 0 ? 0 : -1;
  if (state.selectedCueIdx >= 0) selectCueOnTrack(0, state.segments[0].hide_sub ? "voice" : "sub", false);

  updateMasterWav(projResp ? projResp.timeline : null);
  updateLinkToggleUI();
  renderBlurInspector();
  renderBlurShapesOverlay();
  renderSubtitleTable();
  renderMultiTrackTimeline();
  syncSelectionUI(false);
  updateVideoToolButtons();
  updateLiveVolumes();
  updateSubOverlayPreview();
  updateLogoOverlayPreview();
  fitVideoAspectFrame();
  updatePlayheadVisuals();
  window.editorStore?.loadOrMigrateProject?.(getLegacySnapshotForStore());
}

async function attachMediaToCurrentProject(filePath) {
  state.videoPath = filePath;
  try {
    const info = await invoke("probe_video_info", { path: filePath });
    state.probe = info;
    state.videoClips = [
      {
        id: `clip_${Date.now()}`,
        source_path: filePath,
        source_duration: info.duration_sec || 10,
        trim_start: 0,
        trim_end: info.duration_sec || 10,
        width: info.width || 1920,
        height: info.height || 1080,
        has_audio: info.has_audio !== false,
      },
    ];
    state.selectedVideoClipIdx = -1;
    state.playingClipIdx = 0;
    state.playheadSec = 0;
    videoEl.dataset.loadedPath = filePath;
    videoEl.src = convertFileSrc(filePath);
    const name = filePath.split(/[/\\]/).pop();
    if (!state.projectName || /^Dự án \d+$/.test(state.projectName)) {
      state.projectName = name.replace(/\.[^/.]+$/, "").slice(0, 48) || state.projectName;
    }
    document.getElementById("video-info-label").textContent = `${name} • ${info.width}x${info.height} • ${info.duration_sec.toFixed(1)}s`;
    await persistProjectMeta();
    fitVideoAspectFrame();
    renderMultiTrackTimeline();
    setProgress(100, 100, `Đã nạp media: ${name}`);
    appendLog(`Đã nạp video vào '${state.projectName}': ${filePath}`);
  } catch (e) {
    alert(`Không đọc được thông tin video: ${e}`);
  }
}

document.getElementById("btn-load-video").addEventListener("click", async () => {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Video / Audio", extensions: ["mp4", "mkv", "mov", "avi", "webm", "wav", "mp3"] }],
  });
  if (!picked) return;

  // Luôn tạo dự án mới sạch sẽ nếu dự án hiện tại đã có video hoặc phụ đề (chống dính sub cũ!)
  if (state.videoPath || state.segments.length > 0) {
    const resp = await invoke("create_project", { name: null, videoPath: picked });
    applyProjectState(resp);
    setProgress(100, 100, `Đã tạo dự án mới: ${resp.meta.name}`);
    appendLog(`Tạo dự án mới sạch sẽ từ video: ${resp.meta.name}`);
  } else {
    await attachMediaToCurrentProject(picked);
  }
});

document.getElementById("btn-replace-video-only").addEventListener("click", async () => {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Video / Audio", extensions: ["mp4", "mkv", "mov", "avi", "webm", "wav", "mp3"] }],
  });
  if (picked) await attachMediaToCurrentProject(picked);
});

function clearCueSelections() {
  state.selectedSubSet.clear();
  state.selectedVoiceSet.clear();
}

function hasAnyCueSelection() {
  return state.selectedSubSet.size > 0 || state.selectedVoiceSet.size > 0;
}

function getUnionCueArray() {
  const s = new Set([...state.selectedSubSet, ...state.selectedVoiceSet]);
  return Array.from(s).sort((a, b) => a - b);
}

function updateLinkToggleUI() {
  const btn = document.getElementById("btn-toggle-link");
  const lbl = document.getElementById("link-toggle-label");
  if (!btn || !lbl) return;
  btn.classList.toggle("linked", state.linkSubVoice);
  btn.classList.toggle("unlinked", !state.linkSubVoice);
  lbl.textContent = state.linkSubVoice ? "Đang liên kết" : "Đã tách Sub/Voice";
  const svg = btn.querySelector("svg");
  if (svg) {
    svg.innerHTML = state.linkSubVoice
      ? `<path d="M6.5 9.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2L7.3 4.5M9.5 6.5a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l1.2-1.2"/>`
      : `<path d="M6 10l-1.5 1.5a2.5 2.5 0 0 1-3.5-3.5L2.5 6.5M10 6l1.5-1.5a2.5 2.5 0 0 1 3.5 3.5L13.5 9.5M2 2l12 12"/>`;
  }
}

function toggleLinkSubVoice() {
  state.linkSubVoice = !state.linkSubVoice;
  if (!state.linkSubVoice) {
    // Khi vừa bấm Tách liên kết: giữ lại đúng track người dùng vừa click gần nhất
    if (state.lastClickedTrack === "voice" && state.selectedVoiceSet.size > 0) {
      state.selectedSubSet.clear();
    } else if (state.selectedSubSet.size > 0) {
      state.selectedVoiceSet.clear();
    }
  } else {
    const union = getUnionCueArray();
    union.forEach((idx) => {
      const seg = state.segments[idx];
      if (!seg) return;
      if (!seg.hide_sub) state.selectedSubSet.add(idx);
      if (!seg.hide_voice) state.selectedVoiceSet.add(idx);
    });
  }
  updateLinkToggleUI();
  syncSelectionUI(false);
}

// Multi-select & Quick Cue Editor Sync + Video Clip Actions
function syncSelectionUI(switchTab = false) {
  const subCount = state.selectedSubSet.size;
  const voiceCount = state.selectedVoiceSet.size;
  const union = getUnionCueArray();
  const count = union.length;
  const vidClipSelected = state.selectedVideoClipIdx >= 0 && state.videoClips[state.selectedVideoClipIdx];
  const blurSelected =
    !vidClipSelected &&
    count === 0 &&
    state.activeLayer === "blur" &&
    state.selectedBlurIdx >= 0 &&
    state.blurShapes[state.selectedBlurIdx];
  const selPill = document.getElementById("selection-count-pill");
  const delBtn = document.getElementById("btn-tl-delete-selected");

  if (vidClipSelected) {
    selPill.textContent = `Đoạn Video #${state.selectedVideoClipIdx + 1}`;
    selPill.classList.remove("hidden");
    delBtn.disabled = state.videoClips.length <= 1;
  } else if (blurSelected) {
    selPill.textContent = `Blur #${state.selectedBlurIdx + 1}`;
    selPill.classList.remove("hidden");
    delBtn.disabled = false;
  } else {
    if (subCount > 0 && voiceCount === 0) {
      selPill.textContent = `Sub: ${subCount} câu`;
    } else if (voiceCount > 0 && subCount === 0) {
      selPill.textContent = `Voice: ${voiceCount} câu`;
    } else {
      selPill.textContent = `Đã chọn ${count} câu`;
    }
    selPill.classList.toggle("hidden", count === 0);
    delBtn.disabled = count === 0;
  }

  updateVideoToolButtons();

  // Highlight selected table rows
  document.querySelectorAll("#srt-tbody tr").forEach((tr) => tr.classList.remove("active-row"));
  union.forEach((idx) => {
    const seg = state.segments[idx];
    if (seg) {
      const row = document.getElementById(`srt-row-${seg.id}`);
      if (row) row.classList.add("active-row");
    }
  });
}

function selectCueOnTrack(idx, trackKind = "sub", switchTab = false) {
  state.selectedVideoClipIdx = -1;
  state.lastClickedTrack = trackKind === "voice" ? "voice" : "sub";
  clearCueSelections();
  if (idx >= 0 && idx < state.segments.length) {
    const seg = state.segments[idx];
    state.selectedCueIdx = idx;
    if (state.linkSubVoice) {
      if (!seg.hide_sub) state.selectedSubSet.add(idx);
      if (!seg.hide_voice) state.selectedVoiceSet.add(idx);
    } else if (state.lastClickedTrack === "voice") {
      if (!seg.hide_voice) state.selectedVoiceSet.add(idx);
    } else {
      if (!seg.hide_sub) state.selectedSubSet.add(idx);
    }
  } else {
    state.selectedCueIdx = -1;
  }
  syncSelectionUI(switchTab);
}

function selectCue(idx, switchTab = false) {
  const seg = state.segments[idx];
  const track = seg && seg.hide_sub && !seg.hide_voice ? "voice" : "sub";
  selectCueOnTrack(idx, track, switchTab);
}

function selectAllSegments() {
  state.selectedVideoClipIdx = -1;
  clearCueSelections();
  if (state.linkSubVoice) {
    state.segments.forEach((s, idx) => {
      if (!s.hide_sub) state.selectedSubSet.add(idx);
      if (!s.hide_voice) state.selectedVoiceSet.add(idx);
    });
  } else if (state.lastClickedTrack === "voice") {
    state.segments.forEach((s, idx) => {
      if (!s.hide_voice) state.selectedVoiceSet.add(idx);
    });
  } else {
    state.segments.forEach((s, idx) => {
      if (!s.hide_sub) state.selectedSubSet.add(idx);
    });
  }
  const union = getUnionCueArray();
  state.selectedCueIdx = union.length > 0 ? union[0] : -1;
  syncSelectionUI(false);
}

async function deleteSelectedSegments() {
  if (!hasAnyCueSelection()) return;
  pushUndoSnapshot();

  let removedPairs = 0;
  let removedSubsOnly = 0;
  let removedVoicesOnly = 0;
  const nextSegments = [];

  state.segments.forEach((seg, idx) => {
    const rmSub = state.selectedSubSet.has(idx);
    const rmVoice = state.selectedVoiceSet.has(idx);
    const nextHideSub = Boolean(seg.hide_sub) || rmSub;
    const nextHideVoice = Boolean(seg.hide_voice) || rmVoice;

    if (nextHideSub && nextHideVoice) {
      removedPairs++;
      return;
    }
    if (rmSub && !rmVoice) removedSubsOnly++;
    if (rmVoice && !rmSub) removedVoicesOnly++;
    if (rmSub && rmVoice) removedPairs++;

    const updated = {
      ...seg,
      hide_sub: nextHideSub,
      hide_voice: nextHideVoice,
    };
    if (nextHideVoice) {
      updated.wav_path = null;
      updated.raw_dur = null;
      updated.final_dur = null;
      updated.applied_speedup = null;
    }
    nextSegments.push(updated);
  });

  state.segments = nextSegments;
  clearCueSelections();
  state.selectedCueIdx = -1;

  renderSubtitleTable();
  renderMultiTrackTimeline();
  syncSelectionUI(false);
  updateSubOverlayPreview();

  try {
    const tl = await invoke("update_project_segments", { segments: state.segments });
    updateMasterWav(tl);
    const parts = [];
    if (removedSubsOnly > 0) parts.push(`${removedSubsOnly} phụ đề`);
    if (removedVoicesOnly > 0) parts.push(`${removedVoicesOnly} giọng OmniVoice`);
    if (removedPairs > 0) parts.push(`${removedPairs} cặp Sub+Voice`);
    const summary = parts.length ? parts.join(", ") : "mục đã chọn";
    setProgress(100, 100, `Đã xóa ${summary} khỏi Timeline.`);
    appendLog(`Đã xóa ${summary} & cập nhật lại audio/WAV.`);
  } catch (e) {
    alert(`Lỗi cập nhật xóa trên Timeline: ${e}`);
  }
}

async function syncAfterVideoEdit(subChanged, message) {
  renderSubtitleTable();
  renderMultiTrackTimeline();
  syncSelectionUI(false);
  updateVideoToolButtons();
  updateSubOverlayPreview();
  await persistProjectMeta();
  if (subChanged) {
    const tl = await invoke("update_project_segments", { segments: state.segments });
    updateMasterWav(tl);
  }
  if (message) {
    setProgress(100, 100, message);
    appendLog(message);
  }
}

async function splitVideoAtPlayhead() {
  if (!state.videoClips.length) return alert("Hãy nạp video trước!");
  const pos = timelineToClipPos(state.playheadSec || 0);
  if (!pos.clip) return;
  const c = pos.clip;
  if (pos.sourceSec - c.trim_start < 0.15 || c.trim_end - pos.sourceSec < 0.15) {
    return alert("Hãy kéo kim đỏ vào giữa đoạn video (cách mép ít nhất 0.15s) để tách đôi.");
  }
  pushUndoSnapshot();
  const splitAt = +pos.sourceSec.toFixed(3);
  const leftClip = { ...c, id: `clip_${Date.now()}_a`, trim_end: splitAt };
  const rightClip = { ...c, id: `clip_${Date.now()}_b`, trim_start: splitAt };
  state.videoClips.splice(pos.clipIdx, 1, leftClip, rightClip);
  clearCueSelections();
  state.selectedVideoClipIdx = pos.clipIdx + 1;
  await syncAfterVideoEdit(false, `Đã tách Video thành ${state.videoClips.length} đoạn tại ${formatSec(state.playheadSec)}.`);
}

async function trimVideoStartToPlayhead() {
  if (!state.videoClips.length) return alert("Hãy nạp video trước!");
  const pos = timelineToClipPos(state.playheadSec || 0);
  if (!pos.clip) return;
  const c = pos.clip;
  const cutDur = state.playheadSec - pos.clipTlStart;
  if (cutDur < 0.1 || c.trim_end - pos.sourceSec < 0.2) {
    return alert("Vị trí kim đỏ quá gần đầu hoặc cuối đoạn video.");
  }
  pushUndoSnapshot();
  c.trim_start = +pos.sourceSec.toFixed(3);
  const subChanged = rippleSubtitlesOnVideoDelete(pos.clipTlStart, state.playheadSec);
  seekAll(pos.clipTlStart);
  await syncAfterVideoEdit(subChanged, `Đã cắt bỏ ${cutDur.toFixed(1)}s đầu đoạn video #${pos.clipIdx + 1}.`);
}

async function trimVideoEndFromPlayhead() {
  if (!state.videoClips.length) return alert("Hãy nạp video trước!");
  const pos = timelineToClipPos(state.playheadSec || 0);
  if (!pos.clip) return;
  const c = pos.clip;
  const cutDur = pos.clipTlEnd - state.playheadSec;
  if (cutDur < 0.1 || pos.sourceSec - c.trim_start < 0.2) {
    return alert("Vị trí kim đỏ quá gần đầu hoặc cuối đoạn video.");
  }
  pushUndoSnapshot();
  c.trim_end = +pos.sourceSec.toFixed(3);
  const subChanged = rippleSubtitlesOnVideoDelete(state.playheadSec, pos.clipTlEnd);
  seekAll(Math.max(0, state.playheadSec - 0.05));
  await syncAfterVideoEdit(subChanged, `Đã cắt bỏ ${cutDur.toFixed(1)}s cuối đoạn video #${pos.clipIdx + 1}.`);
}

async function deleteSelectedVideoClip() {
  const cIdx = state.selectedVideoClipIdx;
  if (cIdx < 0 || cIdx >= state.videoClips.length) return;
  if (state.videoClips.length <= 1) {
    return alert("Cần giữ lại ít nhất 1 đoạn video (dùng Cắt đầu / Cắt đuôi nếu muốn rút gọn đoạn này).");
  }
  pushUndoSnapshot();
  let tlStart = 0;
  for (let i = 0; i < cIdx; i++) {
    tlStart += Math.max(0.05, state.videoClips[i].trim_end - state.videoClips[i].trim_start);
  }
  const c = state.videoClips[cIdx];
  const dur = Math.max(0.05, c.trim_end - c.trim_start);
  state.videoClips.splice(cIdx, 1);
  state.selectedVideoClipIdx = Math.min(cIdx, state.videoClips.length - 1);
  const subChanged = rippleSubtitlesOnVideoDelete(tlStart, tlStart + dur);
  seekAll(Math.min(tlStart, getClipsTotalDuration()));
  await syncAfterVideoEdit(subChanged, `Đã xóa đoạn video (${dur.toFixed(1)}s) và tự động nối liền Timeline.`);
}

async function moveSelectedVideoClip(dir) {
  const idx = state.selectedVideoClipIdx;
  const nextIdx = idx + dir;
  if (idx < 0 || nextIdx < 0 || nextIdx >= state.videoClips.length) return;
  pushUndoSnapshot();
  const tmp = state.videoClips[idx];
  state.videoClips[idx] = state.videoClips[nextIdx];
  state.videoClips[nextIdx] = tmp;
  state.selectedVideoClipIdx = nextIdx;
  await syncAfterVideoEdit(false, `Đã chuyển đoạn video tới vị trí #${nextIdx + 1}.`);
}

async function appendVideosToTimeline() {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Video", extensions: ["mp4", "mkv", "mov", "avi", "webm"] }],
  });
  if (!picked) return;
  const list = Array.isArray(picked) ? picked : [picked];
  if (!list.length) return;

  pushUndoSnapshot();
  for (const path of list) {
    try {
      const info = await invoke("probe_video_info", { path });
      state.videoClips.push({
        id: `clip_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
        source_path: path,
        source_duration: info.duration_sec || 10,
        trim_start: 0,
        trim_end: info.duration_sec || 10,
        width: info.width || 1920,
        height: info.height || 1080,
        has_audio: info.has_audio !== false,
      });
      if (!state.videoPath) {
        state.videoPath = path;
        state.probe = info;
      }
    } catch (e) {
      appendLog(`Không đọc được clip ${path}: ${e}`);
    }
  }
  fitVideoAspectFrame();
  await syncAfterVideoEdit(false, `Đã ghép thêm ${list.length} video vào Timeline (Tổng ${state.videoClips.length} đoạn).`);
}

async function bakeEditedVideoIfNeeded() {
  if (!isVideoClipsModified()) return true;
  try {
    setProgress(5, 100, `Đang kết xuất ${state.videoClips.length} đoạn video cắt ghép...`);
    const resp = await invoke("render_edited_video", {
      clips: state.videoClips,
      segments: state.segments,
      useNvenc: document.getElementById("export-nvenc").checked,
    });
    applyProjectState(resp);
    setProgress(100, 100, "Đã áp dụng cắt ghép video thành công!");
    appendLog(`Đã áp dụng cắt ghép video thành: ${resp.meta.video_path}`);
    return true;
  } catch (e) {
    alert(`Lỗi áp dụng cắt ghép video: ${e}`);
    appendLog(`Lỗi bake video: ${e}`);
    return false;
  }
}

document.getElementById("btn-undo").addEventListener("click", popUndoSnapshot);
document.getElementById("btn-redo")?.addEventListener("click", redoSnapshot);
document.getElementById("btn-tl-select-all").addEventListener("click", selectAllSegments);
document.getElementById("btn-toggle-link").addEventListener("click", toggleLinkSubVoice);
document.getElementById("btn-split-video").addEventListener("click", () => {
  if (window.nleUI?.timeline?.splitAtPlayheadSmart) {
    window.nleUI.timeline.splitAtPlayheadSmart();
  } else {
    splitVideoAtPlayhead();
  }
});
document.getElementById("btn-trim-start").addEventListener("click", () => {
  if (!window.nleUI?.timeline?.trimSelectedToPlayhead?.("left")) {
    trimVideoStartToPlayhead();
  }
});
document.getElementById("btn-trim-end").addEventListener("click", () => {
  if (!window.nleUI?.timeline?.trimSelectedToPlayhead?.("right")) {
    trimVideoEndFromPlayhead();
  }
});
document.getElementById("btn-move-clip-left").addEventListener("click", () => moveSelectedVideoClip(-1));
document.getElementById("btn-move-clip-right").addEventListener("click", () => moveSelectedVideoClip(1));
document.getElementById("btn-append-video").addEventListener("click", appendVideosToTimeline);
document.getElementById("btn-bake-video").addEventListener("click", bakeEditedVideoIfNeeded);

// AbsentMotion Canvas Timeline Zoom & Sync Bridge
function setTimelineZoom(pct, { fromTimeline = false } = {}) {
  state.zoomPct = Math.min(1200, Math.max(25, Math.round(pct)));
  const slider = document.getElementById("tl-zoom-slider");
  if (slider) {
    if (Number(slider.min || 100) > 25) slider.min = "25";
    if (Number(slider.max || 800) < 1200) slider.max = "1200";
    slider.value = state.zoomPct;
  }
  const lbl = document.getElementById("tl-zoom-label");
  if (lbl) lbl.textContent = `${state.zoomPct}%`;
  if (!fromTimeline) {
    window.dispatchEvent(new CustomEvent("dub:zoom", { detail: { zoomPct: state.zoomPct } }));
  }
}

document.getElementById("tl-zoom-slider").addEventListener("input", (e) => {
  setTimelineZoom(parseInt(e.target.value, 10) || 100);
});
document.getElementById("btn-zoom-in").addEventListener("click", () => setTimelineZoom(state.zoomPct + 50));
document.getElementById("btn-zoom-out").addEventListener("click", () => setTimelineZoom(state.zoomPct - 50));
document.getElementById("btn-zoom-fit").addEventListener("click", () => {
  if (window.nleUI?.timeline?.zoomToFit) {
    window.nleUI.timeline.zoomToFit();
  } else {
    setTimelineZoom(100);
  }
});

function renderMultiTrackTimeline() {
  const segCountEl = document.getElementById("seg-count-pill");
  if (segCountEl) segCountEl.textContent = `${state.segments.length} câu`;
  const renderedCount = state.segments.filter((s) => Boolean(s.wav_path)).length;
  const statEl = document.getElementById("timeline-stat-pill");
  if (statEl) {
    statEl.textContent = state.masterWavPath
      ? `Đã ghép ${renderedCount}/${state.segments.length} câu`
      : `${renderedCount}/${state.segments.length} WAV`;
  }

  updatePlayheadVisuals();
  if (!state._applyingHistory) {
    window.editorStore?.commitLegacyCheckpoint?.(getLegacySnapshotForStore());
  }
  window.nleUI?.timeline?.render?.();
}

// Full Editable Subtitle Table
function renderSubtitleTable() {
  const filter = (state.tableFilter || "").trim().toLowerCase();
  const visible = state.segments
    .map((seg, idx) => ({ seg, idx }))
    .filter(({ seg }) => {
      if (!filter) return true;
      return (
        (seg.original_text || "").toLowerCase().includes(filter) ||
        (seg.translated_text || "").toLowerCase().includes(filter)
      );
    });

  document.getElementById("table-count-label").textContent = `${visible.length}/${state.segments.length} câu`;
  srtTbody.innerHTML = "";

  visible.forEach(({ seg, idx }) => {
    const tr = document.createElement("tr");
    tr.id = `srt-row-${seg.id}`;
    if (idx === state.selectedCueIdx) tr.classList.add("active-row");

    let statusHtml = `<span class="small-muted">Chưa render</span>`;
    if (seg.merged_into_id) {
      statusHtml = `<span class="pill pill-ok">Gộp theo #${seg.merged_into_id}</span>`;
    } else if (seg.hide_voice) {
      statusHtml = `<span class="pill pill-muted">Đã xóa Voice</span>`;
    } else if (seg.wav_path) {
      const spd = seg.applied_speedup || 1.0;
      statusHtml =
        spd > 1.05
          ? `<span class="pill pill-muted">Tua ${spd.toFixed(2)}x (${(seg.final_dur || 0).toFixed(2)}s)</span>`
          : `<span class="pill pill-ok">Khớp ${(seg.final_dur || 0).toFixed(2)}s</span>`;
    }
    if (seg.hide_sub) {
      statusHtml += ` <span class="pill pill-muted">Ẩn Sub</span>`;
    }

    tr.innerHTML = `
      <td class="mono">${seg.id}</td>
      <td><input class="time-input" type="number" step="0.05" value="${seg.start_sec.toFixed(2)}" data-field="start" /></td>
      <td><input class="time-input" type="number" step="0.05" value="${seg.end_sec.toFixed(2)}" data-field="end" /></td>
      <td><select class="cell-speaker-select" data-field="speaker"></select></td>
      <td><textarea class="cell-text" data-field="orig"></textarea></td>
      <td><textarea class="cell-text" data-field="trans"></textarea></td>
      <td>${statusHtml}</td>
      <td>
        <div class="row-actions">
          <button class="btn-mini btn-play-line" title="Nghe câu lẻ" ${seg.wav_path ? "" : "disabled"}>▶</button>
          <button class="btn-mini btn-rerender-line" title="Render lại câu này">↻</button>
          <button class="btn-mini btn-del-line" title="Xóa dòng">✕</button>
        </div>
      </td>
    `;

    const spkSelect = tr.querySelector('[data-field="speaker"]');
    if (spkSelect) {
      const curSpk = (seg.speaker || "").trim();
      const opts = [""];
      (state.voicePresets || []).forEach((vp) => {
        const n = (vp.name || "").trim();
        if (n && !opts.some((x) => x.toLowerCase() === n.toLowerCase())) opts.push(n);
      });
      if (curSpk && !opts.some((x) => x.toLowerCase() === curSpk.toLowerCase())) {
        opts.push(curSpk);
      }
      opts.forEach((name) => {
        const o = document.createElement("option");
        o.value = name;
        o.textContent = name || "Mặc định";
        if ((curSpk || "").toLowerCase() === name.toLowerCase()) o.selected = true;
        spkSelect.appendChild(o);
      });
      spkSelect.addEventListener("change", (e) => {
        const v = (e.target.value || "").trim();
        state.segments[idx].speaker = v || null;
        renderVoicePresetsUI();
        scheduleSyncSegments();
      });
    }

    tr.querySelector('[data-field="orig"]').value = seg.original_text;
    tr.querySelector('[data-field="trans"]').value = seg.translated_text;

    tr.addEventListener("click", () => {
      selectCue(idx, false);
    });
    tr.querySelector('[data-field="start"]').addEventListener("change", (e) => {
      state.segments[idx].start_sec = parseFloat(e.target.value) || 0;
      renderMultiTrackTimeline();
      scheduleSyncSegments();
    });
    tr.querySelector('[data-field="end"]').addEventListener("change", (e) => {
      state.segments[idx].end_sec = parseFloat(e.target.value) || 0;
      renderMultiTrackTimeline();
      scheduleSyncSegments();
    });
    tr.querySelector('[data-field="orig"]').addEventListener("input", (e) => {
      state.segments[idx].original_text = e.target.value;
      updateSubOverlayPreview();
      scheduleSyncSegments();
    });
    tr.querySelector('[data-field="trans"]').addEventListener("input", (e) => {
      state.segments[idx].translated_text = e.target.value;
      updateSubOverlayPreview();
      scheduleSyncSegments();
    });

    tr.querySelector(".btn-play-line").addEventListener("click", (e) => {
      e.stopPropagation();
      if (!seg.wav_path) return;
      lineAuditionEl.src = `${convertFileSrc(seg.wav_path)}?t=${Date.now()}`;
      lineAuditionEl.play().catch(() => {});
    });
    tr.querySelector(".btn-rerender-line").addEventListener("click", async (e) => {
      e.stopPropagation();
      await handleRenderSingle(idx);
    });
    tr.querySelector(".btn-del-line").addEventListener("click", async (e) => {
      e.stopPropagation();
      pushUndoSnapshot();
      state.segments.splice(idx, 1);
      clearCueSelections();
      state.selectedCueIdx = state.segments.length ? Math.min(idx, state.segments.length - 1) : -1;
      if (state.selectedCueIdx >= 0) selectCue(state.selectedCueIdx, false);
      renderSubtitleTable();
      renderMultiTrackTimeline();
      syncSelectionUI(false);
      updateSubOverlayPreview();
      const tl = await invoke("update_project_segments", { segments: state.segments });
      updateMasterWav(tl);
    });

    srtTbody.appendChild(tr);
  });
}

document.getElementById("table-search-input").addEventListener("input", (e) => {
  state.tableFilter = e.target.value;
  renderSubtitleTable();
});

document.getElementById("btn-add-row").addEventListener("click", () => {
  const lastEnd = state.segments.length ? state.segments[state.segments.length - 1].end_sec : 0;
  const nextId = state.segments.reduce((m, s) => Math.max(m, s.id), 0) + 1;
  state.segments.push({
    id: nextId,
    start_sec: +(lastEnd + 0.2).toFixed(2),
    end_sec: +(lastEnd + 2.2).toFixed(2),
    original_text: "",
    translated_text: "",
    wav_path: null,
    raw_dur: null,
    final_dur: null,
    applied_speedup: null,
  });
  renderSubtitleTable();
  renderMultiTrackTimeline();
  selectCue(state.segments.length - 1, true);
});

// Glossary & Translator Config
function renderGlossary() {
  const box = document.getElementById("glossary-list");
  box.innerHTML = "";
  state.glossary.forEach((g, idx) => {
    const row = document.createElement("div");
    row.className = "glossary-row";
    row.innerHTML = `
      <input type="text" placeholder="Thuật ngữ gốc" />
      <input type="text" placeholder="Nghĩa VN" />
      <button class="btn-mini" type="button">✕</button>
    `;
    const inputs = row.querySelectorAll("input");
    inputs[0].value = g.source || "";
    inputs[1].value = g.target || "";
    inputs[0].addEventListener("input", (e) => (state.glossary[idx].source = e.target.value));
    inputs[1].addEventListener("input", (e) => (state.glossary[idx].target = e.target.value));
    row.querySelector("button").addEventListener("click", () => {
      state.glossary.splice(idx, 1);
      renderGlossary();
    });
    box.appendChild(row);
  });
}

document.getElementById("btn-add-glossary").addEventListener("click", () => {
  state.glossary.unshift({ source: "", target: "" });
  renderGlossary();
});

document.getElementById("btn-reset-prompt").addEventListener("click", async () => {
  const def = await invoke("get_default_translation_prompt");
  document.getElementById("tr-custom-prompt").value = def;
  saveTranslatorPrefs();
});

// Whisper & SRT I/O
document.getElementById("btn-extract-sub").addEventListener("click", async () => {
  if (!state.videoPath && !state.videoClips.length) return alert("Hãy mở file video/âm thanh trước!");
  if (!(await bakeEditedVideoIfNeeded())) return;
  try {
    beginProgress("Đang giải phóng VRAM & chạy Whisper VAD...");
    const resp = await invoke("extract_subtitles", {
      mediaPath: state.videoPath,
      modelSize: document.getElementById("whisper-model").value,
      languageHint: document.getElementById("whisper-lang").value,
    });
    state.segments = resp.segments;
    updateMasterWav(null);
    renderSubtitleTable();
    renderMultiTrackTimeline();
    selectCue(state.segments.length ? 0 : -1, false);
    setProgress(100, 100, `Bóc xong ${resp.segments.length} dòng phụ đề (${resp.detected_language}).`);
    refreshSystemStatus();
  } catch (e) {
    failProgress(`Lỗi bóc phụ đề: ${e}`);
    alert(`Lỗi bóc phụ đề: ${e}`);
    appendLog(`Lỗi Whisper: ${e}`);
  }
});

document.getElementById("btn-split-sub").addEventListener("click", async () => {
  if (!state.segments.length) return alert("Chưa có phụ đề!");
  const maxChars = parseInt(document.getElementById("split-max-chars").value, 10) || 48;
  try {
    state.segments = await invoke("split_long_subtitles", {
      segments: state.segments,
      maxChars,
    });
    renderSubtitleTable();
    renderMultiTrackTimeline();
    appendLog(`Đã tách thành ${state.segments.length} câu gọn (<= ${maxChars} ký tự).`);
  } catch (e) {
    alert(`Lỗi tách dòng: ${e}`);
  }
});

document.getElementById("btn-load-srt").addEventListener("click", async () => {
  const picked = await open({ multiple: false, filters: [{ name: "SRT", extensions: ["srt", "txt"] }] });
  if (!picked) return;
  const imported = await invoke("import_srt_file", { path: picked });
  if (state.segments.length && imported.length === state.segments.length) {
    const hasDiffTime = imported.some(
      (s, i) =>
        Math.abs((s.start_sec || 0) - (state.segments[i].start_sec || 0)) > 0.25 ||
        Math.abs((s.end_sec || 0) - (state.segments[i].end_sec || 0)) > 0.25
    );
    if (
      hasDiffTime &&
      confirm(
        `Project đang có ${state.segments.length} câu phụ đề gốc, nhưng file SRT mới có timecode bị lệch.\n\nBấm OK để GIỮ NGUYÊN timecode gốc của project và chỉ cập nhật lời thoại + nhân vật từ file mới.\nBấm Cancel để dùng timecode của file mới.`
      )
    ) {
      state.segments = state.segments.map((orig, idx) => {
        const imp = imported[idx];
        const newText = (imp.translated_text || imp.original_text || "").trim();
        return {
          ...orig,
          translated_text: newText || orig.translated_text,
          speaker: imp.speaker || orig.speaker,
        };
      });
      updateMasterWav(null);
      renderSubtitleTable();
      renderMultiTrackTimeline();
      selectCue(state.segments.length ? 0 : -1, false);
      appendLog("Đã nạp lời dịch & phân vai từ SRT mới nhưng giữ nguyên timecode gốc của project.");
      return;
    }
  }
  state.segments = imported;
  updateMasterWav(null);
  renderSubtitleTable();
  renderMultiTrackTimeline();
  selectCue(state.segments.length ? 0 : -1, false);
});

document.getElementById("btn-save-srt").addEventListener("click", async () => {
  if (!state.segments.length) return alert("Chưa có phụ đề để xuất.");
  const useTranslated = state.segments.some((s) => (s.translated_text || "").trim().length > 0);
  const out = await save({
    defaultPath: useTranslated ? "sub_viet.srt" : "sub_orig.srt",
    filters: [{ name: "SRT", extensions: ["srt"] }],
  });
  if (!out) return;
  await invoke("export_srt_file", { path: out, segments: state.segments, useTranslated });
  appendLog(`Đã xuất SRT (${useTranslated ? "Tiếng Việt" : "Gốc"}): ${out}`);
});

// Batch Translation
let translatingInFlight = false;
async function runTranslation(onlyUntranslated = false) {
  if (translatingInFlight) return;
  if (!state.segments.length) return alert("Chưa có phụ đề để dịch!");
  const btnAll = document.getElementById("btn-translate-all");
  const btnMissing = document.getElementById("btn-translate-missing");
  translatingInFlight = true;
  if (btnAll) btnAll.disabled = true;
  if (btnMissing) btnMissing.disabled = true;
  try {
    const label = onlyUntranslated ? "các câu còn thiếu" : `${state.segments.length} câu phụ đề`;
    beginProgress(`Đang dịch ${label}...`);
    const cfg = {
      provider: document.getElementById("tr-provider").value,
      api_key: document.getElementById("tr-api-key").value,
      base_url: document.getElementById("tr-base-url").value,
      model: document.getElementById("tr-model").value,
      source_lang: document.getElementById("tr-src-lang").value,
      target_lang: document.getElementById("tr-tgt-lang").value,
      batch_size: parseInt(document.getElementById("tr-batch-size").value, 10) || 35,
      glossary: state.glossary.filter((g) => g.source.trim() && g.target.trim()),
      custom_prompt: document.getElementById("tr-custom-prompt").value || "",
      only_untranslated: onlyUntranslated,
    };
    state.segments = await invoke("translate_srt_batch", { segments: state.segments, config: cfg });
    renderSubtitleTable();
    renderMultiTrackTimeline();
    updateSubOverlayPreview();
    if (state.selectedCueIdx >= 0) selectCue(state.selectedCueIdx, false);
    setProgress(100, 100, `Đã dịch xong ${state.segments.length} câu qua ${cfg.provider}.`);
  } catch (e) {
    failProgress(`Lỗi dịch thuật: ${e}`);
    alert(`Lỗi dịch thuật: ${e}`);
    appendLog(`Lỗi dịch: ${e}`);
  } finally {
    translatingInFlight = false;
    if (btnAll) btnAll.disabled = false;
    if (btnMissing) btnMissing.disabled = false;
  }
}

document.getElementById("btn-translate-all")?.addEventListener("click", () => runTranslation(false));
document.getElementById("btn-translate-missing")?.addEventListener("click", () => runTranslation(true));

// OmniVoice Persistent Voice Profile (Chọn 1 lần dùng vĩnh viễn)
function updateVoiceSavedBadge() {
  const raw = document.getElementById("ref-audio-path").value.trim();
  const badge = document.getElementById("voice-saved-badge");
  const hasVoice = Boolean(state.refCleanPath || raw);
  badge.classList.toggle("hidden", !hasVoice);
  if (hasVoice) {
    const labelName = (raw || state.refCleanPath).split(/[/\\]/).pop();
    badge.textContent = `✅ Đã nhớ: ${labelName}`;
  }
}

function buildVoiceProfilePayload() {
  return {
    ref_audio_path: document.getElementById("ref-audio-path").value || "",
    ref_clean_path: state.refCleanPath || "",
    ref_text: document.getElementById("omni-ref-text").value || "",
    auto_trim: document.getElementById("omni-auto-trim").checked,
    trim_start_sec: numVal("omni-trim-start", 0),
    trim_end_sec: numVal("omni-trim-end", 7.5),
    max_speedup: numVal("omni-max-speed", 1.18),
    num_step: parseInt(document.getElementById("omni-num-step").value, 10) || 18,
    batch_size: parseInt(document.getElementById("omni-batch-size").value, 10) || 4,
    base_speed: numVal("omni-speed", 1.0),
    language: document.getElementById("omni-language").value || "vi",
    voice_presets: state.voicePresets || [],
  };
}

async function persistVoiceProfile() {
  try {
    await invoke("save_voice_profile", { profile: buildVoiceProfilePayload() });
    updateVoiceSavedBadge();
  } catch (e) {
    appendLog(`Save voice profile: ${e}`);
  }
}

async function trimAndSaveReferenceVoice(rawPath) {
  if (!rawPath) return alert("Chọn file giọng mẫu trước!");
  try {
    setProgress(20, 100, "Đang cắt & lưu giọng mẫu mặc định...");
    const resp = await invoke("trim_reference_voice", {
      audioPath: rawPath,
      autoTrim: document.getElementById("omni-auto-trim").checked,
      startSec: numVal("omni-trim-start", 0),
      endSec: numVal("omni-trim-end", 7.5),
    });
    state.refCleanPath = resp.ref_clean_path;
    document.getElementById("ref-audio-path").value = rawPath;
    document.getElementById("ref-trim-status").textContent = resp.message;
    document.getElementById("ref-preview-player").src = `${convertFileSrc(resp.ref_clean_path)}?t=${Date.now()}`;
    await persistVoiceProfile();
    setProgress(100, 100, resp.message);
    appendLog(`Đã lưu giọng mẫu mặc định (không cần chọn lại lần sau): ${rawPath}`);
  } catch (e) {
    alert(`Lỗi cắt giọng mẫu: ${e}`);
  }
}

document.getElementById("btn-pick-ref").addEventListener("click", async () => {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Audio/Video", extensions: ["wav", "mp3", "m4a", "flac", "mp4"] }],
  });
  if (!picked || (Array.isArray(picked) && !picked.length)) return;
  const joined = Array.isArray(picked) ? picked.join("|") : picked;
  await trimAndSaveReferenceVoice(joined);
});

document.getElementById("btn-add-ref")?.addEventListener("click", async () => {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Audio/Video", extensions: ["wav", "mp3", "m4a", "flac", "mp4"] }],
  });
  if (!picked || (Array.isArray(picked) && !picked.length)) return;
  const existing = (document.getElementById("ref-audio-path").value || "")
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);
  const incoming = Array.isArray(picked) ? picked : [picked];
  const merged = [...new Set([...existing, ...incoming])];
  await trimAndSaveReferenceVoice(merged.join("|"));
});

document.getElementById("btn-trim-ref").addEventListener("click", async () => {
  const raw = document.getElementById("ref-audio-path").value;
  await trimAndSaveReferenceVoice(raw);
});

[
  "omni-ref-text",
  "omni-auto-trim",
  "omni-trim-start",
  "omni-trim-end",
  "omni-max-speed",
  "omni-num-step",
  "omni-batch-size",
  "omni-speed",
  "omni-language",
].forEach((id) => {
  const el = document.getElementById(id);
  el.addEventListener("change", persistVoiceProfile);
});

function buildOmniConfig() {
  const refPath = state.refCleanPath || document.getElementById("ref-audio-path").value;
  if (!refPath) throw new Error("Vui lòng chọn & cắt file giọng mẫu trước!");
  return {
    ref_audio_path: refPath,
    ref_text: document.getElementById("omni-ref-text").value,
    language: document.getElementById("omni-language").value || "vi",
    base_speed: numVal("omni-speed", 1.0),
    max_speedup: numVal("omni-max-speed", 1.30),
    sync_mode: "voice_speedup",
    tts_engine: document.getElementById("omni-tts-engine")?.value || "omnivoice",
    num_step: parseInt(document.getElementById("omni-num-step").value, 10) || 18,
    batch_size: parseInt(document.getElementById("omni-batch-size").value, 10) || 4,
    voice_presets: state.voicePresets || [],
  };
}

function updateMasterWav(summary) {
  if (!summary || !summary.wav_path) {
    state.masterWavPath = "";
    dubAudioEl.pause();
    dubAudioEl.removeAttribute("src");
    dubAudioEl.load();
    updateLiveVolumes();
    return;
  }
  state.masterWavPath = summary.wav_path;
  dubAudioEl.src = `${convertFileSrc(summary.wav_path)}?t=${Date.now()}`;
  updateLiveVolumes();
}

async function runBatchOmniVoice(onlyMissing) {
  if (!state.segments.length) return alert("Chưa có phụ đề!");
  try {
    const cfg = buildOmniConfig();
    beginProgress(
      onlyMissing
        ? "Đang kiểm tra các câu thiếu & khởi động OmniVoice..."
        : `Đang khởi động OmniVoice đọc ${state.segments.length} câu...`
    );
    const resp = await invoke("render_all_omnivoice", {
      segments: state.segments,
      config: cfg,
      onlyMissing,
    });
    state.segments = resp.segments;
    updateMasterWav(resp.timeline);
    renderSubtitleTable();
    renderMultiTrackTimeline();
    setProgress(
      100,
      100,
      `Hoàn tất đọc ${resp.timeline.rendered_lines} câu trong ${resp.elapsed_sec.toFixed(1)}s | Master WAV ${resp.timeline.total_duration_sec.toFixed(1)}s`
    );
    refreshSystemStatus();
  } catch (e) {
    failProgress(`Lỗi OmniVoice: ${e}`);
    alert(`Lỗi OmniVoice batch: ${e}`);
    appendLog(`Lỗi OmniVoice: ${e}`);
  }
}

document.getElementById("btn-render-all").addEventListener("click", () => runBatchOmniVoice(false));
document.getElementById("btn-render-missing").addEventListener("click", () => runBatchOmniVoice(true));

async function handleRenderSingle(idx) {
  try {
    const cfg = buildOmniConfig();
    const seg = state.segments[idx];
    beginProgress(`Đang đọc lại câu #${seg.id}...`);
    const resp = await invoke("render_single_line", {
      segment: seg,
      allSegments: state.segments,
      config: cfg,
    });
    state.segments[idx] = resp.segment;
    updateMasterWav(resp.timeline);
    renderSubtitleTable();
    renderMultiTrackTimeline();
    if (state.selectedCueIdx === idx) selectCue(idx, false);
    setProgress(100, 100, `Đã render lại câu #${seg.id} trong ${resp.elapsed_sec.toFixed(1)}s`);
    refreshSystemStatus();
  } catch (e) {
    failProgress(`Lỗi render câu lẻ: ${e}`);
    alert(`Lỗi render câu lẻ: ${e}`);
  }
}

document.getElementById("btn-restitch").addEventListener("click", async () => {
  try {
    const summary = await invoke("restitch_timeline_only", { segments: state.segments });
    const restored = await invoke("load_last_session");
    if (restored && Array.isArray(restored.segments) && restored.segments.length > 0) {
      state.segments = restored.segments;
      renderSubtitleTable();
      renderMultiTrackTimeline();
    }
    updateMasterWav(summary);
    setProgress(100, 100, `Đã ghép Timeline WAV (${summary.rendered_lines} câu • ${summary.total_duration_sec.toFixed(1)}s)`);
  } catch (e) {
    alert(`Lỗi ghép timeline: ${e}`);
  }
});

// Custom Paragraph TTS (Đọc đoạn văn riêng)
(() => {
  const txtEl = document.getElementById("custom-tts-text");
  const spkEl = document.getElementById("custom-tts-speaker");
  const pauseEl = document.getElementById("custom-tts-pause");
  const btnRun = document.getElementById("btn-custom-tts-run");
  const btnSave = document.getElementById("btn-custom-tts-save");
  const btnAddTl = document.getElementById("btn-custom-tts-add-tl");
  const statusEl = document.getElementById("custom-tts-status");
  const playerEl = document.getElementById("custom-tts-player");
  if (!btnRun || !txtEl) return;

  btnRun.addEventListener("click", async () => {
    const text = (txtEl.value || "").trim();
    if (!text) return alert("Hãy nhập đoạn văn cần đọc trước!");
    let cfg;
    try {
      cfg = buildOmniConfig();
    } catch (e) {
      return alert(e.message || String(e));
    }

    btnRun.disabled = true;
    const oldLabel = btnRun.textContent;
    btnRun.textContent = "Đang đọc...";
    if (statusEl) statusEl.textContent = "Đang khởi tạo giọng đọc...";
    beginProgress("Đang đọc đoạn văn riêng...");

    try {
      const pauseMs = Math.max(0, Math.min(2000, parseInt(pauseEl?.value || "220", 10) || 220));
      const resp = await invoke("render_custom_paragraph_tts", {
        text,
        speaker: spkEl?.value || null,
        pauseMs,
        config: cfg,
      });
      state.customTtsWavPath = resp.wav_path || "";
      if (playerEl && state.customTtsWavPath) {
        playerEl.src = `${convertFileSrc(state.customTtsWavPath)}?t=${Date.now()}`;
        playerEl.play().catch(() => {});
      }
      if (btnSave) btnSave.disabled = !state.customTtsWavPath;
      if (btnAddTl) btnAddTl.disabled = !state.customTtsWavPath;
      const summary = `Xong ${resp.sentence_count} câu • Dài ${Number(resp.duration_sec || 0).toFixed(1)}s (render ${Number(resp.elapsed_sec || 0).toFixed(1)}s)`;
      if (statusEl) statusEl.textContent = summary;
      setProgress(100, 100, summary);
      appendLog(`[Custom TTS] ${summary} -> ${state.customTtsWavPath}`);
    } catch (e) {
      if (statusEl) statusEl.textContent = `Lỗi: ${e}`;
      setProgress(0, 100, `Lỗi TTS đoạn văn: ${e}`);
      alert(`Lỗi đọc đoạn văn: ${e}`);
    } finally {
      btnRun.disabled = false;
      btnRun.textContent = oldLabel;
      refreshSystemStatus();
    }
  });

  btnSave?.addEventListener("click", async () => {
    if (!state.customTtsWavPath) return;
    const outPath = await save({
      defaultPath: "doc_van_ban_tts.wav",
      filters: [{ name: "WAV Audio", extensions: ["wav"] }],
    });
    if (!outPath) return;
    try {
      const saved = await invoke("export_audio_file", {
        srcPath: state.customTtsWavPath,
        dstPath: outPath,
      });
      setProgress(100, 100, `Đã lưu file WAV: ${saved}`);
      appendLog(`Đã lưu TTS đoạn văn ra: ${saved}`);
    } catch (e) {
      alert(`Lỗi lưu WAV: ${e}`);
    }
  });

  btnAddTl?.addEventListener("click", async () => {
    if (!state.customTtsWavPath) return;
    state.extraAudios.push({
      id: `tts_${Date.now()}`,
      path: state.customTtsWavPath,
      volume: 1.0,
      start_sec: +(state.playheadSec || 0).toFixed(2),
      loop_track: false,
    });
    renderExtraAudios();
    renderMultiTrackTimeline();
    await persistProjectMeta();
    setProgress(100, 100, `Đã chèn audio TTS vào Timeline tại ${(state.playheadSec || 0).toFixed(1)}s`);
  });
})();

document.getElementById("btn-release-vram").addEventListener("click", async () => {
  const msg = await invoke("release_vram");
  setProgress(100, 100, msg);
  refreshSystemStatus();
});

document.getElementById("btn-clean-workspace").addEventListener("click", async () => {
  try {
    const report = await invoke("clean_workspace_junk");
    const freed = report?.formattedFreed || "0 B";
    const count = report?.filesRemoved ?? 0;
    const summary = count > 0
      ? `Đã dọn ${count} tệp rác (${freed})`
      : "Workspace đã sạch, không có file rác.";
    setProgress(100, 100, summary);
    appendLog(
      count > 0 && Array.isArray(report?.details) && report.details.length
        ? `${summary}: ${report.details.join(", ")}`
        : summary
    );
  } catch (e) {
    alert(`Lỗi dọn rác cache: ${e}`);
  }
});

// Logo Picker & Clear
document.getElementById("btn-pick-logo").addEventListener("click", async () => {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  if (!picked) return;
  document.getElementById("logo-path").value = picked;
  document.getElementById("logo-enabled").checked = true;
  selectLayer("logo", true);
  updateLogoOverlayPreview();
  renderMultiTrackTimeline();
  saveEditorPrefs();
});

document.getElementById("btn-clear-logo").addEventListener("click", () => {
  document.getElementById("logo-path").value = "";
  document.getElementById("logo-enabled").checked = false;
  logoPreviewImg.dataset.rawPath = "";
  updateLogoOverlayPreview();
  renderMultiTrackTimeline();
  saveEditorPrefs();
});

// Background SFX / HDemucs Vocal Separation
document.getElementById("btn-pick-bg-audio").addEventListener("click", async () => {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Audio WAV", extensions: ["wav", "mp3", "flac", "m4a"] }],
  });
  if (!picked) return;
  state.noVocalsPath = picked;
  document.getElementById("bg-audio-path").value = picked;
  bgNoVocalsEl.src = `${convertFileSrc(picked)}?t=${Date.now()}`;
  chkUseNoVocals.checked = true;
  updateLiveVolumes();
  renderMultiTrackTimeline();
  await persistProjectMeta();
});

document.getElementById("btn-clear-bg-audio").addEventListener("click", async () => {
  state.noVocalsPath = "";
  document.getElementById("bg-audio-path").value = "";
  chkUseNoVocals.checked = false;
  updateLiveVolumes();
  renderMultiTrackTimeline();
  await persistProjectMeta();
});

let separatingVocals = false;
document.getElementById("sep-vocal-mode")?.addEventListener("change", () => saveEditorPrefs());

document.getElementById("btn-separate-vocals").addEventListener("click", async () => {
  if (separatingVocals) return;
  if (!state.videoPath && !state.videoClips.length) return alert("Hãy mở file video/âm thanh trước!");
  if (!(await bakeEditedVideoIfNeeded())) return;
  const sepBtn = document.getElementById("btn-separate-vocals");
  const mode = document.getElementById("sep-vocal-mode")?.value || "roformer";
  separatingVocals = true;
  if (sepBtn) sepBtn.disabled = true;
  try {
    beginProgress("Đang giải phóng VRAM & nạp model AI tách giọng...");
    const resp = await invoke("separate_video_vocals", { mediaPath: state.videoPath, mode });
    state.noVocalsPath = resp.no_vocals_path;
    state.isolatedVocalsPath = resp.vocals_path;
    document.getElementById("bg-audio-path").value = resp.no_vocals_path;
    document.getElementById("btn-use-sep-as-ref").disabled = false;

    const stamp = Date.now();
    const noVocUrl = `${convertFileSrc(resp.no_vocals_path)}?t=${stamp}`;
    bgNoVocalsEl.src = noVocUrl;
    document.getElementById("sep-novocals-player").src = noVocUrl;
    document.getElementById("sep-vocals-player").src = `${convertFileSrc(resp.vocals_path)}?t=${stamp}`;
    document.getElementById("sep-audio-preview-box").classList.remove("hidden");
    chkUseNoVocals.checked = true;
    const volOrigInput = document.getElementById("vol-orig");
    if (volOrigInput && parseFloat(volOrigInput.value || "0") <= 0.25) {
      volOrigInput.value = "0.75";
    }
    updateLiveVolumes();
    renderMultiTrackTimeline();
    setProgress(100, 100, `Đã tách giọng Trung xong trong ${resp.elapsed_sec.toFixed(1)}s!`);
    refreshSystemStatus();
  } catch (e) {
    failProgress(`Lỗi tách giọng AI: ${e}`);
    alert(`Lỗi tách giọng AI: ${e}`);
    appendLog(`Lỗi tách giọng AI: ${e}`);
  } finally {
    separatingVocals = false;
    if (sepBtn) sepBtn.disabled = false;
  }
});

document.getElementById("btn-use-sep-as-ref").addEventListener("click", async () => {
  if (!state.isolatedVocalsPath) return;
  activateLeftTab("omnivoice");
  await trimAndSaveReferenceVoice(state.isolatedVocalsPath);
});

// Extra Audio Tracks
function renderExtraAudios() {
  const list = document.getElementById("extra-audios-list");
  list.innerHTML = "";
  state.extraAudios.forEach((tr, idx) => {
    const row = document.createElement("div");
    row.className = "extra-audio-row";
    const name = tr.path.split(/[/\\]/).pop();
    row.innerHTML = `
      <span title="${tr.path}" class="small-muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${name}</span>
      <input type="number" step="0.05" min="0" max="2" value="${tr.volume}" title="Âm lượng" />
      <input type="number" step="0.5" min="0" value="${tr.start_sec}" title="Giây bắt đầu" />
      <button class="btn-mini" type="button">✕</button>
    `;
    const inputs = row.querySelectorAll("input");
    inputs[0].addEventListener("input", (e) => {
      const v = parseFloat(e.target.value);
      state.extraAudios[idx].volume = Number.isFinite(v) ? v : 0.25;
      persistProjectMeta();
    });
    inputs[1].addEventListener("input", (e) => {
      const v = parseFloat(e.target.value);
      state.extraAudios[idx].start_sec = Number.isFinite(v) ? v : 0;
      renderMultiTrackTimeline();
      persistProjectMeta();
    });
    row.querySelector("button").addEventListener("click", () => {
      state.extraAudios.splice(idx, 1);
      renderExtraAudios();
      renderMultiTrackTimeline();
      persistProjectMeta();
    });
    list.appendChild(row);
  });
}

document.getElementById("btn-add-extra-audio").addEventListener("click", async () => {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Audio", extensions: ["mp3", "wav", "ogg", "m4a"] }],
  });
  if (!picked) return;
  state.extraAudios.push({
    id: `trk_${Date.now()}`,
    path: picked,
    volume: 0.25,
    start_sec: 0,
    loop_track: false,
  });
  renderExtraAudios();
  renderMultiTrackTimeline();
  await persistProjectMeta();
});

// Export Final MP4
async function handleExportMp4() {
  if (!state.videoPath && !state.videoClips.length) return alert("Chưa chọn video nguồn!");
  if (!(await bakeEditedVideoIfNeeded())) return;
  const outPath = await save({
    defaultPath: "video_long_tieng_hoan_chinh.mp4",
    filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
  });
  if (!outPath) return;

  const useSepBg = chkUseNoVocals.checked && Boolean(state.noVocalsPath);
  const logoPos = document.getElementById("logo-position").value;
  const isCustomLogo = logoPos === "custom";

  const cfg = {
    input_video_path: state.videoPath,
    output_video_path: outPath,
    dub_wav_path: state.masterWavPath || null,
    bg_audio_path: useSepBg ? state.noVocalsPath : null,
    orig_audio_volume: numVal("vol-orig", 0.15),
    dub_audio_volume: numVal("vol-dub", 1.0),
    logo: {
      enabled: document.getElementById("logo-enabled").checked,
      image_path: document.getElementById("logo-path").value,
      position: logoPos,
      scale_pct: numVal("logo-scale", 12),
      opacity: numVal("logo-opacity", 0.95),
      start_sec: numVal("logo-start", 0),
      end_sec: numVal("logo-end", 0),
      x_pct: isCustomLogo ? numVal("logo-x-pct", 88) : null,
      y_pct: isCustomLogo ? numVal("logo-y-pct", 10) : null,
    },
    extra_audios: state.extraAudios,
    hardsub: getHardsubConfigFromUI(),
    segments: state.segments,
    use_nvenc: document.getElementById("export-nvenc").checked,
    blur_shapes: state.blurShapes || [],
  };

  try {
    beginProgress("Đang chuẩn bị render & xuất MP4...");
    const saved = await invoke("export_video", { config: cfg });
    setProgress(100, 100, `Xuất MP4 thành công: ${saved}`);
    appendLog(`Đã xuất xong MP4: ${saved}`);
    alert(`Xuất video thành công!\n${saved}`);
  } catch (e) {
    failProgress(`Lỗi xuất video: ${e}`);
    alert(`Lỗi xuất video: ${e}`);
    appendLog(`Lỗi xuất MP4: ${e}`);
  }
}

document.getElementById("btn-export-video").addEventListener("click", handleExportMp4);

// Persist Translator Prefs (preserving backward-compatible keys tr-apikey / tr-baseurl)
const TR_PREFS_KEY = "dubstudio_tr_prefs";
const trPrefIds = ["tr-provider", "tr-model", "tr-api-key", "tr-base-url", "tr-batch-size", "tr-custom-prompt"];

function saveTranslatorPrefs() {
  const data = {
    "tr-provider": document.getElementById("tr-provider").value,
    "tr-model": document.getElementById("tr-model").value,
    "tr-api-key": document.getElementById("tr-api-key").value,
    "tr-apikey": document.getElementById("tr-api-key").value,
    "tr-base-url": document.getElementById("tr-base-url").value,
    "tr-baseurl": document.getElementById("tr-base-url").value,
    "tr-batch-size": document.getElementById("tr-batch-size").value,
    "tr-custom-prompt": document.getElementById("tr-custom-prompt").value,
  };
  try {
    localStorage.setItem(TR_PREFS_KEY, JSON.stringify(data));
  } catch (_) {}
}

function loadTranslatorPrefs() {
  try {
    const raw = localStorage.getItem(TR_PREFS_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data["tr-provider"]) document.getElementById("tr-provider").value = data["tr-provider"];
    if (data["tr-model"]) document.getElementById("tr-model").value = data["tr-model"];
    const apiKey = data["tr-api-key"] ?? data["tr-apikey"];
    if (apiKey !== undefined && apiKey !== "") document.getElementById("tr-api-key").value = apiKey;
    const baseUrl = data["tr-base-url"] ?? data["tr-baseurl"];
    if (baseUrl !== undefined && baseUrl !== "") document.getElementById("tr-base-url").value = baseUrl;
    if (data["tr-batch-size"]) document.getElementById("tr-batch-size").value = data["tr-batch-size"];
    if (data["tr-custom-prompt"]) document.getElementById("tr-custom-prompt").value = data["tr-custom-prompt"];
  } catch (_) {}
}

trPrefIds.forEach((id) => {
  document.getElementById(id).addEventListener("input", saveTranslatorPrefs);
  document.getElementById(id).addEventListener("change", saveTranslatorPrefs);
});
document.getElementById("btn-save-tr-prefs").addEventListener("click", () => {
  saveTranslatorPrefs();
  appendLog("Đã lưu cấu hình AI Dịch thuật.");
});

// Persist CapCut Editor Style, Banner & Logo Preferences
const EDITOR_PREFS_KEY = "dubstudio_editor_prefs";
const editorValueIds = [
  "sub-font",
  "sub-size",
  "sub-text-color",
  "sub-outline-color",
  "sub-pos-x",
  "sub-pos-y",
  "sub-bg-mode",
  "sub-words-per-line",
  "sub-animation",
  "sub-banner-path",
  "sub-banner-scale",
  "sub-banner-x",
  "sub-banner-y",
  "sub-bg-opacity",
  "sub-mask-w",
  "sub-mask-h",
  "logo-path",
  "logo-position",
  "logo-scale",
  "logo-x-pct",
  "logo-y-pct",
  "logo-opacity",
  "logo-start",
  "logo-end",
  "vol-orig",
  "vol-dub",
  "sep-vocal-mode",
];
const editorCheckIds = [
  "hardsub-enabled",
  "sub-bold",
  "sub-mask-always",
  "sub-blur-under",
  "logo-enabled",
  "export-nvenc",
];

function saveEditorPrefs() {
  const data = {};
  editorValueIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) data[id] = el.value;
  });
  editorCheckIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) data[id] = el.checked;
  });
  try {
    localStorage.setItem(EDITOR_PREFS_KEY, JSON.stringify(data));
  } catch (_) {}
}

function loadEditorPrefs() {
  try {
    const raw = localStorage.getItem(EDITOR_PREFS_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    editorValueIds.forEach((id) => {
      const el = document.getElementById(id);
      if (el && data[id] !== undefined) el.value = data[id];
    });
    editorCheckIds.forEach((id) => {
      const el = document.getElementById(id);
      if (el && typeof data[id] === "boolean") el.checked = data[id];
    });
  } catch (_) {}
}

// Project Manager Modal & Quick Project Actions
const projectModal = document.getElementById("project-modal");

async function renderProjectModalList() {
  const listEl = document.getElementById("project-list-container");
  listEl.innerHTML = '<div class="small-muted">Đang tải danh sách dự án...</div>';
  try {
    const projects = await invoke("list_projects");
    listEl.innerHTML = "";
    if (!projects.length) {
      listEl.innerHTML = '<div class="small-muted">Chưa có dự án nào.</div>';
      return;
    }
    projects.forEach((p) => {
      const row = document.createElement("div");
      row.className = `project-item-row${p.id === state.projectId ? " active-proj" : ""}`;
      const videoName = p.video_path ? p.video_path.split(/[/\\]/).pop() : "Chưa có video";
      const updated = p.updated_at_ms
        ? new Date(p.updated_at_ms).toLocaleString("vi-VN")
        : "";
      row.innerHTML = `
        <div class="project-item-info">
          <div class="project-item-title">
            <span></span>
            ${p.id === state.projectId ? '<span class="pill pill-accent">Đang mở</span>' : ""}
          </div>
          <div class="project-item-meta">${p.segment_count || 0} câu • Video: ${videoName} ${updated ? "• " + updated : ""}</div>
        </div>
        <div class="btn-row">
          <button class="btn btn-primary btn-open-proj" type="button">${p.id === state.projectId ? "Đang mở" : "Mở"}</button>
          <button class="btn-mini btn-danger-mini btn-del-proj" type="button" title="Xóa vĩnh viễn dự án này">🗑</button>
        </div>
      `;
      row.querySelector(".project-item-title span").textContent = p.name;
      const openBtn = row.querySelector(".btn-open-proj");
      openBtn.disabled = p.id === state.projectId;
      openBtn.addEventListener("click", async () => {
        try {
          const resp = await invoke("open_project", { projectId: p.id });
          applyProjectState(resp);
          projectModal.classList.add("hidden");
          setProgress(100, 100, `Đã chuyển sang dự án: ${resp.meta.name}`);
        } catch (e) {
          alert(`Không mở được dự án: ${e}`);
        }
      });
      row.querySelector(".btn-del-proj").addEventListener("click", async () => {
        if (!confirm(`Xóa dự án "${p.name}" và toàn bộ file âm thanh bên trong?`)) return;
        try {
          const resp = await invoke("delete_project", { projectId: p.id });
          if (p.id === state.projectId) {
            applyProjectState(resp);
          }
          await renderProjectModalList();
        } catch (e) {
          alert(`Lỗi xóa dự án: ${e}`);
        }
      });
      listEl.appendChild(row);
    });
  } catch (e) {
    listEl.innerHTML = `<div class="small-muted">Lỗi tải danh sách dự án: ${e}</div>`;
  }
}

document.getElementById("btn-open-projects").addEventListener("click", async () => {
  projectModal.classList.remove("hidden");
  document.getElementById("proj-rename-input").value = state.projectName;
  await renderProjectModalList();
});

document.getElementById("btn-close-projects").addEventListener("click", () => {
  projectModal.classList.add("hidden");
});

projectModal.addEventListener("click", (e) => {
  if (e.target === projectModal) projectModal.classList.add("hidden");
});

async function handleCreateNewProject(pickVideoFirst) {
  let picked = null;
  if (pickVideoFirst) {
    picked = await open({
      multiple: false,
      filters: [{ name: "Video / Audio", extensions: ["mp4", "mkv", "mov", "avi", "webm", "wav", "mp3"] }],
    });
    if (!picked) return;
  }
  try {
    const resp = await invoke("create_project", { name: null, videoPath: picked });
    applyProjectState(resp);
    projectModal.classList.add("hidden");
    setProgress(100, 100, `Đã tạo dự án mới sạch sẽ: ${resp.meta.name}`);
    appendLog(`Đã tạo dự án mới: ${resp.meta.name} (${resp.meta.id})`);
  } catch (e) {
    alert(`Không tạo được dự án mới: ${e}`);
  }
}

document.getElementById("btn-new-project").addEventListener("click", () => handleCreateNewProject(true));
document.getElementById("btn-modal-new-video-proj").addEventListener("click", () => handleCreateNewProject(true));
document.getElementById("btn-modal-new-empty-proj").addEventListener("click", () => handleCreateNewProject(false));

document.getElementById("btn-rename-proj").addEventListener("click", async () => {
  const newName = document.getElementById("proj-rename-input").value.trim();
  if (!newName) return;
  state.projectName = newName;
  await persistProjectMeta();
  await renderProjectModalList();
});

// YouTube / Bilibili Downloader Controller (Ytdl.py integration)
(() => {
  const modal = document.getElementById("ytdl-modal");
  if (!modal) return;
  const urlEl = document.getElementById("ytdl-url");
  const resEl = document.getElementById("ytdl-res");
  const fpsEl = document.getElementById("ytdl-fps");
  const outModeEl = document.getElementById("ytdl-output-mode");
  const cookieEl = document.getElementById("ytdl-cookie-mode");
  const outDirEl = document.getElementById("ytdl-out-dir");
  const thumbEl = document.getElementById("ytdl-thumb");
  const titleEl = document.getElementById("ytdl-title");
  const subEl = document.getElementById("ytdl-sub");
  const pillEl = document.getElementById("ytdl-platform-pill");
  const statusEl = document.getElementById("ytdl-status");
  const barEl = document.getElementById("ytdl-progress-bar");
  const btnProbe = document.getElementById("btn-ytdl-probe");
  const btnDlOnly = document.getElementById("btn-ytdl-download-only");
  const btnDlOpen = document.getElementById("btn-ytdl-download-open");

  let probedFormats = [];
  let ytdlBusy = false;

  const setBusy = (busy) => {
    ytdlBusy = busy;
    if (btnProbe) btnProbe.disabled = busy;
    if (btnDlOnly) btnDlOnly.disabled = busy;
    if (btnDlOpen) btnDlOpen.disabled = busy;
  };

  const extractUrlFromText = (raw) => {
    const txt = (raw || "").trim();
    const m = txt.match(/https?:\/\/[^\s"'<>]+/);
    return m ? m[0].replace(/[.,;!?)\]}"]+$/, "") : txt;
  };

  const setPlatform = (raw) => {
    const low = extractUrlFromText(raw).toLowerCase();
    if (low.includes("bilibili.com") || low.includes("b23.tv")) {
      pillEl.textContent = "BILIBILI";
      pillEl.className = "pill pill-accent";
    } else if (low.includes("douyin.com") || low.includes("iesdouyin.com")) {
      pillEl.textContent = "DOUYIN";
      pillEl.className = "pill pill-warn";
    } else if (low.includes("tiktok.com")) {
      pillEl.textContent = "TIKTOK";
      pillEl.className = "pill pill-accent";
    } else if (low.includes("youtube.com") || low.includes("youtu.be")) {
      pillEl.textContent = "YOUTUBE";
      pillEl.className = "pill pill-err";
    } else if (low.startsWith("http")) {
      pillEl.textContent = "MEDIA";
      pillEl.className = "pill pill-ok";
    } else {
      pillEl.textContent = "READY";
      pillEl.className = "pill pill-muted";
    }
  };

  const syncFpsOptions = () => {
    const selHeight = parseInt(resEl.value, 10);
    const fmt = probedFormats.find((f) => Number(f.height) === selHeight);
    const fpsList = fmt && Array.isArray(fmt.fps_list) && fmt.fps_list.length ? fmt.fps_list : [60, 30];
    fpsEl.innerHTML = "";
    fpsList.forEach((f) => {
      const opt = document.createElement("option");
      opt.value = String(f);
      opt.textContent = String(f);
      fpsEl.appendChild(opt);
    });
  };

  const initDir = async () => {
    const saved = localStorage.getItem("ckh_ytdl_dir");
    if (saved) {
      outDirEl.value = saved;
    } else {
      try {
        outDirEl.value = await invoke("get_default_ytdl_dir");
      } catch (_) {}
    }
  };

  document.getElementById("btn-open-ytdl")?.addEventListener("click", async () => {
    modal.classList.remove("hidden");
    await initDir();
    urlEl?.focus();
  });

  document.getElementById("btn-close-ytdl")?.addEventListener("click", () => {
    modal.classList.add("hidden");
  });

  modal.addEventListener("click", (e) => {
    if (e.target === modal && !ytdlBusy) modal.classList.add("hidden");
  });

  urlEl?.addEventListener("input", () => setPlatform(urlEl.value));

  document.getElementById("btn-ytdl-paste")?.addEventListener("click", async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) {
        urlEl.value = extractUrlFromText(txt);
        setPlatform(urlEl.value);
      }
    } catch (e) {
      statusEl.textContent = `Không đọc được clipboard: ${e}`;
    }
  });

  document.getElementById("btn-ytdl-pick-dir")?.addEventListener("click", async () => {
    const dir = await open({ directory: true, defaultPath: outDirEl.value || undefined });
    if (dir) {
      outDirEl.value = dir;
      localStorage.setItem("ckh_ytdl_dir", dir);
    }
  });

  btnProbe?.addEventListener("click", async () => {
    if (ytdlBusy) return;
    const url = extractUrlFromText(urlEl.value);
    if (!url) return alert("Vui lòng dán link YouTube / Douyin / Bilibili!");
    urlEl.value = url;
    setPlatform(url);
    setBusy(true);
    statusEl.textContent = "Đang phân tích link và lấy danh sách chất lượng...";
    barEl.style.width = "18%";
    try {
      const info = await invoke("probe_online_video", {
        url,
        cookieMode: cookieEl.value || "auto",
      });
      titleEl.textContent = info.title || "Video";
      const durMin = Math.floor((info.duration_sec || 0) / 60);
      const durSec = Math.floor((info.duration_sec || 0) % 60);
      const durStr = `${String(durMin).padStart(2, "0")}:${String(durSec).padStart(2, "0")}`;
      subEl.textContent = `${info.uploader || info.platform} • ${durStr} • ${(info.formats || []).length} mức chất lượng`;
      if (info.thumbnail) {
        thumbEl.src = info.thumbnail;
        thumbEl.classList.remove("hidden");
      } else {
        thumbEl.classList.add("hidden");
      }
      probedFormats = info.formats || [];
      resEl.innerHTML = "";
      if (probedFormats.length) {
        probedFormats.forEach((f) => {
          const opt = document.createElement("option");
          opt.value = String(f.height);
          opt.textContent = f.label;
          resEl.appendChild(opt);
        });
      } else {
        const opt = document.createElement("option");
        opt.value = "1080";
        opt.textContent = "1080p (Tự động)";
        resEl.appendChild(opt);
      }
      syncFpsOptions();
      barEl.style.width = "100%";
      statusEl.textContent = "Phân tích xong. Chọn chất lượng rồi bấm Tải.";
    } catch (e) {
      barEl.style.width = "0%";
      statusEl.textContent = `Lỗi phân tích: ${e}`;
      alert(`Lỗi phân tích link: ${e}`);
    } finally {
      setBusy(false);
    }
  });

  resEl?.addEventListener("change", syncFpsOptions);

  listen("dub://progress", (event) => {
    const p = event.payload;
    if (p && p.stage === "ytdl") {
      const pct = Math.min(100, Math.max(0, Math.round((p.done / Math.max(1, p.total)) * 100)));
      barEl.style.width = `${pct}%`;
      if (p.message) statusEl.textContent = p.message;
    }
  });

  async function runDownload(openInProject) {
    if (ytdlBusy) return;
    const url = extractUrlFromText(urlEl.value);
    if (!url) return alert("Vui lòng nhập link YouTube / Douyin / Bilibili!");
    urlEl.value = url;
    const outDir = outDirEl.value.trim();
    if (outDir) localStorage.setItem("ckh_ytdl_dir", outDir);
    setBusy(true);
    barEl.style.width = "5%";
    statusEl.textContent = "Đang khởi tạo tải video...";
    try {
      const res = await invoke("download_online_video", {
        url,
        outDir: outDir || null,
        height: parseInt(resEl.value, 10) || 1080,
        fps: parseInt(fpsEl.value, 10) || 60,
        outputMode: outModeEl.value || "mp4_aac",
        cookieMode: cookieEl.value || "auto",
      });
      barEl.style.width = "100%";
      statusEl.textContent = `Tải xong: ${res.filepath}`;
      appendLog(`Đã tải video online: ${res.filepath}`);
      if (openInProject && res.filepath) {
        modal.classList.add("hidden");
        await attachMediaToCurrentProject(res.filepath);
      } else {
        alert(`Tải video thành công!\n${res.filepath}`);
      }
    } catch (e) {
      barEl.style.width = "0%";
      statusEl.textContent = `Lỗi tải video: ${e}`;
      alert(`Lỗi tải video: ${e}`);
    } finally {
      setBusy(false);
    }
  }

  btnDlOnly?.addEventListener("click", () => runDownload(false));
  btnDlOpen?.addEventListener("click", () => runDownload(true));
})();

// Fixed Named Voice Presets & Multi-Speaker Assignment
function renderVoicePresetsUI() {
  const listEl = document.getElementById("voice-presets-list");
  const bulkSel = document.getElementById("bulk-speaker-select");
  const customTtsSel = document.getElementById("custom-tts-speaker");
  const presets = Array.isArray(state.voicePresets) ? state.voicePresets : [];

  [
    { el: bulkSel, defaultLabel: "Mặc định" },
    { el: customTtsSel, defaultLabel: "Giọng mẫu chính" },
  ].forEach(({ el, defaultLabel }) => {
    if (!el) return;
    const prev = el.value || "";
    el.innerHTML = `<option value="">${defaultLabel}</option>`;
    presets.forEach((vp) => {
      const opt = document.createElement("option");
      opt.value = vp.name;
      opt.textContent = vp.name;
      if (prev.toLowerCase() === (vp.name || "").toLowerCase()) opt.selected = true;
      el.appendChild(opt);
    });
  });

  if (!listEl) return;
  listEl.innerHTML = "";
  if (!presets.length) {
    const empty = document.createElement("div");
    empty.className = "small-muted";
    empty.style.fontSize = "10.5px";
    empty.textContent = "Chưa lưu tên voice nào. Nhập tên & chọn file mẫu bên dưới.";
    listEl.appendChild(empty);
  } else {
    presets.forEach((vp, idx) => {
      const row = document.createElement("div");
      row.className = "blur-item-row";
      const fileLabel = (vp.ref_audio_path || "").split(/[/\\]/).pop() || "Chưa có file";
      row.innerHTML = `
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${vp.ref_audio_path || ""}">
          <strong>${vp.name}</strong> <span class="small-muted">(${fileLabel} · ${Number(vp.base_speed || 1).toFixed(2)}x)</span>
        </span>
        <span style="display:flex;gap:4px;flex-shrink:0;">
          <button class="btn-mini btn-vp-load" type="button" title="Nạp để sửa">Sửa</button>
          <button class="btn-mini btn-danger-mini btn-vp-del" type="button" title="Xóa voice">✕</button>
        </span>
      `;
      row.querySelector(".btn-vp-load").addEventListener("click", () => {
        document.getElementById("vp-name").value = vp.name || "";
        document.getElementById("vp-audio-path").value = vp.ref_audio_path || "";
        document.getElementById("vp-speed").value = vp.base_speed ?? 1.0;
      });
      row.querySelector(".btn-vp-del").addEventListener("click", async () => {
        state.voicePresets.splice(idx, 1);
        renderVoicePresetsUI();
        renderSubtitleTable();
        await persistVoiceProfile();
      });
      listEl.appendChild(row);
    });
  }

  // Show any [Tag] speakers found in SRT that are not yet saved in voicePresets
  const savedSet = new Set(presets.map((p) => (p.name || "").trim().toLowerCase()));
  const unmapped = [];
  (state.segments || []).forEach((s) => {
    const sp = (s.speaker || "").trim();
    if (sp && !savedSet.has(sp.toLowerCase()) && !unmapped.some((x) => x.toLowerCase() === sp.toLowerCase())) {
      unmapped.push(sp);
    }
  });
  if (unmapped.length) {
    const note = document.createElement("div");
    note.className = "small-muted";
    note.style.cssText = "font-size:10.5px;display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin-top:2px;";
    note.innerHTML = `<span>Thẻ SRT chưa gán file:</span>`;
    unmapped.forEach((sp) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "btn btn-mini";
      chip.textContent = `+ ${sp}`;
      chip.title = `Điền "${sp}" vào ô Tên voice để chọn file mẫu cố định`;
      chip.addEventListener("click", () => {
        document.getElementById("vp-name").value = sp;
        document.getElementById("vp-name").focus();
      });
      note.appendChild(chip);
    });
    listEl.appendChild(note);
  }
}

document.getElementById("btn-vp-pick")?.addEventListener("click", async () => {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Audio/Video", extensions: ["wav", "mp3", "m4a", "flac", "mp4"] }],
  });
  if (picked) document.getElementById("vp-audio-path").value = picked;
});

document.getElementById("btn-vp-use-current")?.addEventListener("click", () => {
  const cur = state.refCleanPath || document.getElementById("ref-audio-path").value || "";
  if (!cur) return alert("Chưa có giọng mẫu mặc định ở trên.");
  document.getElementById("vp-audio-path").value = cur;
});

document.getElementById("btn-vp-save")?.addEventListener("click", async () => {
  const name = (document.getElementById("vp-name")?.value || "").trim();
  const audioPath = (document.getElementById("vp-audio-path")?.value || "").trim();
  const spd = parseFloat(document.getElementById("vp-speed")?.value || "1.0") || 1.0;
  if (!name) return alert("Vui lòng nhập Tên voice (ví dụ: Narrator, Nam1, Nu1)!");
  if (!audioPath) return alert("Vui lòng chọn file giọng mẫu cho voice này!");

  if (!Array.isArray(state.voicePresets)) state.voicePresets = [];
  const existIdx = state.voicePresets.findIndex((p) => (p.name || "").trim().toLowerCase() === name.toLowerCase());
  const entry = {
    name,
    ref_audio_path: audioPath,
    ref_text: "",
    base_speed: Math.min(1.8, Math.max(0.6, spd)),
  };
  if (existIdx >= 0) state.voicePresets[existIdx] = entry;
  else state.voicePresets.push(entry);

  renderVoicePresetsUI();
  renderSubtitleTable();
  await persistVoiceProfile();
  appendLog(`Đã lưu cố định voice '${name}' -> ${audioPath}`);
});

document.getElementById("btn-bulk-assign-speaker")?.addEventListener("click", async () => {
  const spk = (document.getElementById("bulk-speaker-select")?.value || "").trim() || null;
  const selIndices = getUnionCueArray();
  let targets = selIndices;
  if (!targets.length) {
    const filter = (state.tableFilter || "").trim().toLowerCase();
    targets = state.segments
      .map((seg, i) => ({ seg, i }))
      .filter(({ seg }) => {
        if (!filter) return true;
        return (
          (seg.original_text || "").toLowerCase().includes(filter) ||
          (seg.translated_text || "").toLowerCase().includes(filter)
        );
      })
      .map(({ i }) => i);
  }
  if (!targets.length) return;
  targets.forEach((i) => {
    if (state.segments[i]) state.segments[i].speaker = spk;
  });
  renderSubtitleTable();
  renderVoicePresetsUI();
  scheduleSyncSegments();
  appendLog(`Đã gán voice '${spk || "Mặc định"}' cho ${targets.length} câu.`);
});

// Session Restore & Startup
async function loadGlobalVoiceProfile() {
  try {
    const prof = await invoke("load_voice_profile");
    if (!prof) return;
    if (prof.ref_audio_path) document.getElementById("ref-audio-path").value = prof.ref_audio_path;
    if (prof.ref_clean_path) {
      state.refCleanPath = prof.ref_clean_path;
      document.getElementById("ref-preview-player").src = `${convertFileSrc(prof.ref_clean_path)}?t=${Date.now()}`;
      document.getElementById("ref-trim-status").textContent = "Đã nạp tự động giọng mẫu đã lưu.";
    }
    if (prof.ref_text !== undefined) document.getElementById("omni-ref-text").value = prof.ref_text;
    document.getElementById("omni-auto-trim").checked = prof.auto_trim !== false;
    if (prof.trim_start_sec !== undefined) document.getElementById("omni-trim-start").value = prof.trim_start_sec;
    if (prof.trim_end_sec !== undefined) document.getElementById("omni-trim-end").value = prof.trim_end_sec;
    if (prof.max_speedup !== undefined) document.getElementById("omni-max-speed").value = prof.max_speedup;
    if (prof.num_step !== undefined) document.getElementById("omni-num-step").value = prof.num_step;
    if (prof.batch_size !== undefined) document.getElementById("omni-batch-size").value = prof.batch_size;
    if (prof.base_speed !== undefined) document.getElementById("omni-speed").value = prof.base_speed;
    if (prof.language) document.getElementById("omni-language").value = prof.language;
    state.voicePresets = Array.isArray(prof.voice_presets) ? prof.voice_presets : [];
    renderVoicePresetsUI();
    updateVoiceSavedBadge();
  } catch (e) {
    appendLog(`Voice profile load: ${e}`);
  }
}

async function restoreCurrentProject() {
  try {
    const resp = await invoke("get_current_project");
    if (resp) {
      applyProjectState(resp);
      renderVoicePresetsUI();
      appendLog(`Đã mở dự án '${resp.meta.name}' (${resp.segments.length} câu).`);
    }
  } catch (e) {
    appendLog(`Project restore: ${e}`);
  }
}

(async function init() {
  loadTranslatorPrefs();
  loadEditorPrefs();

  try {
    state.glossary = await invoke("get_preset_glossary");
    renderGlossary();
    if (!document.getElementById("tr-custom-prompt").value.trim()) {
      document.getElementById("tr-custom-prompt").value = await invoke("get_default_translation_prompt");
    }
  } catch (e) {
    appendLog(`Init error: ${e}`);
  }

  await loadGlobalVoiceProfile();
  await restoreCurrentProject();

  updateLiveVolumes();
  updateLinkToggleUI();
  renderBlurInspector();
  renderBlurShapesOverlay();
  updateSubOverlayPreview();
  updateLogoOverlayPreview();
  selectLayer("text", false);
  renderMultiTrackTimeline();
  requestAnimationFrame(fitVideoAspectFrame);
  await refreshSystemStatus();
})();
