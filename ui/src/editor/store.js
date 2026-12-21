import { HistoryManager } from "./history.js";
import { migrateLegacyProjectToLayered } from "./migrate.js";
import { cloneProject, createProjectV2, recomputeTimeline, validateProjectV2 } from "./model.js";

export class EditorStore {
  constructor({ maxHistory = 120, onHistoryChange = null, onProjectChange = null } = {}) {
    this.project = createProjectV2();
    this.history = new HistoryManager(maxHistory);
    this.selectedSegmentIds = new Set();
    this.selectedTrackId = null;
    this.pendingLegacyCheckpoint = null;
    this.listeners = new Set();
    this.saveTimer = null;
    this.autosaveTimer = null;
    this.dirty = false;
    this.onHistoryChange = onHistoryChange;
    this.onProjectChange = onProjectChange;
  }

  subscribe(fn) {
    if (typeof fn === "function") this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit({ fromHistory = false, reason = "update" } = {}) {
    if (typeof this.onHistoryChange === "function") {
      this.onHistoryChange({
        canUndo: this.history.canUndo(),
        canRedo: this.history.canRedo(),
      });
    }
    if (typeof this.onProjectChange === "function") {
      this.onProjectChange(this.project, { fromHistory, reason });
    }
    this.listeners.forEach((fn) => fn(this.project, { fromHistory, reason }));
  }

  async loadOrMigrateProject(legacyBundle = {}) {
    this.history.clear();
    this.pendingLegacyCheckpoint = null;
    this.selectedSegmentIds.clear();
    this.selectedTrackId = null;

    let loaded = null;
    try {
      const invokeFn = window.__TAURI__?.core?.invoke;
      if (typeof invokeFn === "function") {
        const raw = await invokeFn("load_layered_project");
        if (typeof raw === "string" && raw.trim().length > 0) {
          loaded = validateProjectV2(raw);
        }
      }
    } catch (_) {}

    if (loaded && loaded.id === (legacyBundle.meta?.id || loaded.id)) {
      const tracks = loaded.timeline?.tracks || [];
      const subTrack = tracks.find((t) => t.kind === "subtitle");
      const maxBlurZ = tracks
        .filter((t) => t.id.startsWith("trk_blur_") || t.id === "trk_sub_banner")
        .reduce((m, t) => Math.max(m, Number(t.zIndex || 0)), 0);
      if (subTrack && Number(subTrack.zIndex || 0) <= maxBlurZ) {
        subTrack.zIndex = maxBlurZ + 1;
        this.project = recomputeTimeline(loaded);
        this.scheduleSave();
      } else {
        this.project = loaded;
      }
    } else {
      this.project = migrateLegacyProjectToLayered(legacyBundle);
      this.scheduleSave();
    }

    this.dirty = false;
    this.emit({ reason: "load" });
    return this.project;
  }

  buildMergedLegacyProject(legacyBundle = {}) {
    let nextProj = migrateLegacyProjectToLayered(legacyBundle);
    const oldTracks = this.project?.timeline?.tracks || [];
    const customExtra = oldTracks.filter(
      (t) =>
        !["main", "subtitle", "voice"].includes(t.kind) &&
        !t.id.startsWith("trk_blur_") &&
        t.id !== "trk_sub_banner" &&
        t.id !== "trk_logo" &&
        t.id !== "trk_novocals" &&
        !t.id.startsWith("trk_extra_aud_")
    );
    if (customExtra.length > 0) {
      nextProj.timeline.tracks.push(...cloneProject(customExtra));
    }
    if (this.project?.timeline) {
      nextProj.timeline.markers = cloneProject(this.project.timeline.markers || []);
      nextProj.timeline.autoNewLayerPerEffect = this.project.timeline.autoNewLayerPerEffect !== false;
      nextProj.timeline.mainTrackMagnet = this.project.timeline.mainTrackMagnet !== false;
      nextProj.timeline.linkageEnabled = this.project.timeline.linkageEnabled !== false;
      nextProj.timeline.unlockMainTrack = Boolean(this.project.timeline.unlockMainTrack);
      nextProj.timeline.useProxy = Boolean(this.project.timeline.useProxy);
      nextProj.timeline.inPoint = this.project.timeline.inPoint ?? null;
      nextProj.timeline.outPoint = this.project.timeline.outPoint ?? null;
    }
    return recomputeTimeline(nextProj);
  }

  syncFromLegacyMutation(legacyBundle = {}, { recordHistory = true, label = "Cập nhật dự án" } = {}) {
    const nextProj = this.buildMergedLegacyProject(legacyBundle);
    if (recordHistory) {
      this.history.record(this.project, label);
    }
    this.project = nextProj;
    this.dirty = true;
    this.emit({ reason: "legacy-sync" });
    this.scheduleSave();
    return this.project;
  }

  beginLegacyCheckpoint(label = "Chỉnh sửa Timeline") {
    if (!this.pendingLegacyCheckpoint) {
      this.pendingLegacyCheckpoint = {
        before: cloneProject(this.project),
        label,
      };
    }
  }

  commitLegacyCheckpoint(legacyBundle = {}) {
    if (!this.pendingLegacyCheckpoint) return false;
    const { before, label } = this.pendingLegacyCheckpoint;
    this.pendingLegacyCheckpoint = null;
    const nextProj = this.buildMergedLegacyProject(legacyBundle);
    if (JSON.stringify(before) === JSON.stringify(nextProj)) {
      return false;
    }
    this.history.record(before, label);
    this.project = nextProj;
    this.dirty = true;
    this.emit({ reason: label });
    this.scheduleSave();
    return true;
  }

  dispatch(mutatorFn, label = "Chỉnh sửa Timeline") {
    const prev = cloneProject(this.project);
    const draft = cloneProject(this.project);
    const ret = mutatorFn(draft);
    if (ret === false || ret === null) return false;
    const next = ret && typeof ret === "object" ? ret : draft;
    if (JSON.stringify(next) === JSON.stringify(prev)) return false;
    this.history.record(prev, label);
    this.project = next;
    this.dirty = true;
    this.emit({ reason: label });
    this.scheduleSave();
    return true;
  }

  beginDrag(label = "Kéo thả") {
    this.history.beginTransaction(this.project, label);
  }

  updateDrag(mutatorFn) {
    const draft = cloneProject(this.project);
    const ret = mutatorFn(draft);
    if (ret === false || ret === null) return;
    const next = ret && typeof ret === "object" ? ret : draft;
    this.project = next;
    this.emit({ reason: "drag-preview" });
  }

  endDrag() {
    const committed = this.history.commitTransaction(this.project);
    if (committed) {
      this.dirty = true;
      this.emit({ reason: "drag-commit" });
      this.scheduleSave();
    }
  }

  cancelDrag() {
    const cancelled = this.history.abortTransaction?.();
    if (cancelled) {
      this.project = cancelled;
      this.emit({ reason: "drag-cancel" });
    }
  }

  selectSegment(segId, toggle = false) {
    if (!segId) {
      if (!toggle) this.clearSelection();
      return;
    }
    if (toggle) {
      if (this.selectedSegmentIds.has(segId)) {
        this.selectedSegmentIds.delete(segId);
      } else {
        this.selectedSegmentIds.add(segId);
      }
    } else {
      this.selectedSegmentIds.clear();
      this.selectedSegmentIds.add(segId);
    }
    const foundTrack = (this.project?.timeline?.tracks || []).find((t) =>
      (t.segments || []).some((s) => s.id === segId)
    );
    if (foundTrack) {
      this.selectedTrackId = foundTrack.id;
    }
    this.emit({ reason: "selection" });
  }

  setSelectedSegments(ids = [], { silent = false } = {}) {
    this.selectedSegmentIds.clear();
    for (const id of ids || []) {
      if (id) this.selectedSegmentIds.add(id);
    }
    if (!silent) {
      this.emit({ reason: "selection" });
    }
  }

  selectTrack(trackId) {
    this.selectedTrackId = trackId || null;
    this.emit({ reason: "selection" });
  }

  clearSelection({ silent = false } = {}) {
    if (this.selectedSegmentIds.size === 0 && !this.selectedTrackId) return;
    this.selectedSegmentIds.clear();
    this.selectedTrackId = null;
    if (!silent) {
      this.emit({ reason: "selection" });
    }
  }

  undo() {
    this.pendingLegacyCheckpoint = null;
    const res = this.history.undo(this.project);
    if (!res) return null;
    this.project = res.state;
    this.dirty = true;
    this.emit({ fromHistory: true, reason: `Hoàn tác: ${res.label}` });
    this.scheduleSave();
    return res;
  }

  redo() {
    this.pendingLegacyCheckpoint = null;
    const res = this.history.redo(this.project);
    if (!res) return null;
    this.project = res.state;
    this.dirty = true;
    this.emit({ fromHistory: true, reason: `Làm lại: ${res.label}` });
    this.scheduleSave();
    return res;
  }

  scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persistNow();
    }, 400);
  }

  async persistNow() {
    this.dirty = false;
    try {
      const invokeFn = window.__TAURI__?.core?.invoke;
      if (typeof invokeFn === "function" && this.project) {
        await invokeFn("save_layered_project", { json: JSON.stringify(this.project) });
      }
    } catch (_) {}
  }

  startAutosave(intervalMs = 30000) {
    if (this.autosaveTimer) clearInterval(this.autosaveTimer);
    this.autosaveTimer = setInterval(() => {
      if (this.dirty) this.persistNow();
    }, intervalMs);
    window.addEventListener("beforeunload", () => {
      if (this.dirty) this.persistNow();
    });
  }
}
