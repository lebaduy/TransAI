import {
  BUILTIN_PRESETS,
  PANEL_IDS,
  cloneJson,
  computeNodeMinSize,
  createDefaultStorageState,
  createPresetLayout,
  dockFloatingBack,
  dockPanelRelative,
  findTabsetById,
  findTabsetContainingPanel,
  hidePanel,
  nextNodeId,
  normalizeSizes,
  setTabsetActiveTab,
  showPanel,
  undockToFloating,
  validateAndNormalizeLayout,
  validateAndNormalizeStorage,
} from "./layoutPresets.js";

const STORAGE_KEY = "dubstudio_workspace_layout_v3_minimal";
const SPLITTER_PX = 5;
const TABBAR_HEIGHT = 30;

export class WorkspaceManager {
  constructor({
    registry,
    rootContainer,
    floatingLayer,
    maximizedHost,
    dropPreviewEl,
    stagingPool,
  }) {
    this.registry = registry;
    this.rootContainer = rootContainer;
    this.floatingLayer = floatingLayer;
    this.maximizedHost = maximizedHost;
    this.dropPreviewEl = dropPreviewEl;
    this.stagingPool = stagingPool;

    this.storage = createDefaultStorageState();
    this.saveTimer = null;
    this.minMap = {};
    this.registry.forEach((panel, id) => {
      this.minMap[id] = {
        minWidth: panel.minWidth || 240,
        minHeight: panel.minHeight || 120,
      };
    });

    this.dragCtx = null;
    this.topMenusBound = false;
  }

  get layout() {
    return this.storage.activeLayout;
  }

  async init() {
    this.storage = await this.loadPersistedStorage();
    if (this.layout?.hiddenPanels?.timeline || !findTabsetContainingPanel(this.layout?.root, "timeline")) {
      this.storage.activeLayout = showPanel(this.layout, "timeline");
      if (this.layout.hiddenPanels) delete this.layout.hiddenPanels.timeline;
      const ts = findTabsetContainingPanel(this.layout.root, "timeline");
      if (ts) ts.activeTab = "timeline";
      this.scheduleSave();
    }
    this.bindTopbarControls();
    this.render();
    this.updateTopbarUI();
  }

  async loadPersistedStorage() {
    let raw = null;
    try {
      const invokeFn = window.__TAURI__?.core?.invoke;
      if (typeof invokeFn === "function") {
        const fileText = await invokeFn("load_workspace_config");
        if (typeof fileText === "string" && fileText.trim().length > 0) {
          const parsed = JSON.parse(fileText);
          if (parsed?.uiMode === "minimal_opencut_v2") {
            raw = fileText;
          }
        }
      }
    } catch (_) {}

    if (!raw) {
      try {
        raw = localStorage.getItem(STORAGE_KEY);
      } catch (_) {}
    }

    return validateAndNormalizeStorage(raw);
  }

  scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persistNow();
    }, 300);
  }

  async persistNow() {
    const payload = JSON.stringify({ ...this.storage, uiMode: "minimal_opencut_v2" });
    try {
      localStorage.setItem(STORAGE_KEY, payload);
    } catch (_) {}
    try {
      const invokeFn = window.__TAURI__?.core?.invoke;
      if (typeof invokeFn === "function") {
        await invokeFn("save_workspace_config", { json: payload });
      }
    } catch (_) {}
  }

  markCustomIfPresetModified() {
    // Keep activePresetId if it's still matching, or mark empty/custom if manually altered
    const curId = this.storage.activePresetId;
    if (curId && !curId.startsWith("custom_dirty:")) {
      // Leave current label visible or track modified seamlessly
    }
  }

  commitLayout(nextLayout, { syncPresetDirty = true } = {}) {
    this.storage.activeLayout = validateAndNormalizeLayout(nextLayout) || createPresetLayout("default");
    if (syncPresetDirty) {
      this.markCustomIfPresetModified();
    }
    this.render();
    this.updateTopbarUI();
    this.scheduleSave();
  }

  applyPreset(presetId) {
    const builtin = BUILTIN_PRESETS.find((p) => p.id === presetId);
    let targetLayout = null;
    if (builtin) {
      targetLayout = createPresetLayout(builtin.id);
    } else {
      const custom = this.storage.customPresets.find((p) => p.id === presetId);
      if (custom) {
        targetLayout = validateAndNormalizeLayout(cloneJson(custom.layout));
      }
    }
    if (!targetLayout) return;
    targetLayout.locked = this.layout.locked;
    this.storage.activePresetId = presetId;
    this.commitLayout(targetLayout, { syncPresetDirty: false });
    this.closeAllDropdowns();
  }

  togglePanel(panelId) {
    if (panelId === "timeline" && !this.layout.hiddenPanels?.["timeline"]) {
      this.focusPanelIfVisible("timeline");
      return;
    }
    if (this.layout.hiddenPanels?.[panelId]) {
      this.commitLayout(showPanel(this.layout, panelId));
    } else {
      const res = hidePanel(this.layout, panelId);
      if (res.changed) {
        this.commitLayout(res.layout);
      } else if (res.reason === "last-visible") {
        this.showDialog({
          title: "Không thể ẩn Panel cuối cùng",
          message: "Cần giữ ít nhất 1 panel hiển thị trên màn hình.",
          mode: "alert",
        });
      }
    }
  }

  toggleLock() {
    const next = cloneJson(this.layout);
    next.locked = !next.locked;
    this.commitLayout(next, { syncPresetDirty: false });
  }

  toggleMaximize(panelId = null) {
    const targetId = panelId || this.layout.focusedPanelId || "preview";
    if (!PANEL_IDS.includes(targetId) || this.layout.hiddenPanels?.[targetId]) return;
    const next = cloneJson(this.layout);
    next.maximizedPanelId = next.maximizedPanelId === targetId ? null : targetId;
    next.focusedPanelId = targetId;
    this.commitLayout(next, { syncPresetDirty: false });
  }

  selectTabInPlace(tabsetId, panelId) {
    const ts = findTabsetById(this.layout.root, tabsetId);
    if (!ts || !ts.tabs.includes(panelId)) return;
    if (ts.activeTab === panelId) {
      this.layout.focusedPanelId = panelId;
      return;
    }

    const prevId = ts.activeTab;
    this.storage.activeLayout = setTabsetActiveTab(this.layout, tabsetId, panelId);

    const tsEl = this.rootContainer.querySelector(`.dock-tabset[data-tabset-id="${tabsetId}"]`);
    if (tsEl) {
      tsEl.querySelectorAll(".dock-tab").forEach((el) => {
        el.classList.toggle("active", el.dataset.panelId === panelId);
      });
      this.rootContainer.querySelectorAll(".dock-tabset").forEach((el) => {
        el.classList.toggle("focused", el === tsEl);
      });
      const contentEl = tsEl.querySelector(".dock-tabcontent");
      const prevPanel = this.registry.get(prevId);
      const nextPanel = this.registry.get(panelId);
      if (prevPanel) prevPanel.unmount(this.stagingPool);
      if (contentEl && nextPanel) {
        contentEl.innerHTML = "";
        const slot = document.createElement("div");
        slot.className = "dock-panel-slot";
        contentEl.appendChild(slot);
        nextPanel.mount(slot);
      }
    } else {
      this.render();
    }
    this.scheduleSave();
  }

  focusPanelIfVisible(panelId) {
    if (this.layout.hiddenPanels?.[panelId] || this.layout.maximizedPanelId) return;
    const ts = findTabsetContainingPanel(this.layout.root, panelId);
    if (ts && ts.activeTab !== panelId) {
      this.selectTabInPlace(ts.id, panelId);
    }
  }

  async promptSavePreset() {
    const name = await this.showDialog({
      title: "Lưu Bố Cục Hiện Tại",
      message: "Đặt tên cho preset bố cục mới để gọi nhanh sau này:",
      mode: "prompt",
      defaultValue: `Bố cục ${this.storage.customPresets.length + 1}`,
    });
    if (!name || !name.trim()) return;
    const cleanName = name.trim().slice(0, 40);
    const id = nextNodeId("custom");
    const snap = cloneJson(this.layout);
    snap.maximizedPanelId = null;
    this.storage.customPresets.push({ id, name: cleanName, layout: snap });
    this.storage.activePresetId = id;
    this.updateTopbarUI();
    this.scheduleSave();
    this.closeAllDropdowns();
  }

  async promptRenamePreset(presetId) {
    const cp = this.storage.customPresets.find((p) => p.id === presetId);
    if (!cp) return;
    const nextName = await this.showDialog({
      title: "Đổi Tên Preset",
      message: `Nhập tên mới cho "${cp.name}":`,
      mode: "prompt",
      defaultValue: cp.name,
    });
    if (!nextName || !nextName.trim()) return;
    cp.name = nextName.trim().slice(0, 40);
    this.updateTopbarUI();
    this.scheduleSave();
  }

  async deletePreset(presetId) {
    const cp = this.storage.customPresets.find((p) => p.id === presetId);
    if (!cp) return;
    const ok = await this.showDialog({
      title: "Xóa Preset Bố Cục",
      message: `Bạn có chắc muốn xóa preset "${cp.name}"?`,
      mode: "confirm",
    });
    if (!ok) return;
    this.storage.customPresets = this.storage.customPresets.filter((p) => p.id !== presetId);
    if (this.storage.activePresetId === presetId) {
      this.storage.activePresetId = "default";
    }
    this.updateTopbarUI();
    this.scheduleSave();
  }

  async confirmResetLayout() {
    this.closeAllDropdowns();
    const ok = await this.showDialog({
      title: "Đặt Lại Bố Cục Mặc Định",
      message: "Khôi phục vị trí và kích thước các panel về bố cục Mặc định ban đầu? (Dữ liệu dự án & video đang mở không bị ảnh hưởng)",
      mode: "confirm",
    });
    if (!ok) return;
    this.storage.activePresetId = "default";
    const fresh = createPresetLayout("default");
    fresh.locked = false;
    this.commitLayout(fresh, { syncPresetDirty: false });
  }

  showDialog({ title, message, mode = "confirm", defaultValue = "" }) {
    const modal = document.getElementById("workspace-dialog-modal");
    const titleEl = document.getElementById("ws-dialog-title");
    const msgEl = document.getElementById("ws-dialog-message");
    const inputEl = document.getElementById("ws-dialog-input");
    const btnOk = document.getElementById("ws-dialog-confirm");
    const btnCancel = document.getElementById("ws-dialog-cancel");
    const btnClose = document.getElementById("ws-dialog-close");
    if (!modal || !titleEl || !msgEl || !btnOk || !btnCancel) {
      return Promise.resolve(null);
    }

    titleEl.textContent = title || "Workspace";
    msgEl.textContent = message || "";
    btnCancel.classList.toggle("hidden", mode === "alert");

    if (mode === "prompt" && inputEl) {
      inputEl.classList.remove("hidden");
      inputEl.value = defaultValue;
    } else if (inputEl) {
      inputEl.classList.add("hidden");
      inputEl.value = "";
    }

    modal.classList.remove("hidden");
    if (mode === "prompt" && inputEl) {
      requestAnimationFrame(() => {
        inputEl.focus();
        inputEl.select();
      });
    }

    return new Promise((resolve) => {
      const cleanup = (val) => {
        modal.classList.add("hidden");
        btnOk.removeEventListener("click", onOk);
        btnCancel.removeEventListener("click", onCancel);
        if (btnClose) btnClose.removeEventListener("click", onCancel);
        if (inputEl) inputEl.removeEventListener("keydown", onKey);
        resolve(val);
      };
      const onOk = () => cleanup(mode === "prompt" && inputEl ? inputEl.value : true);
      const onCancel = () => cleanup(mode === "prompt" ? null : false);
      const onKey = (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          onOk();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          onCancel();
        }
      };

      btnOk.addEventListener("click", onOk);
      btnCancel.addEventListener("click", onCancel);
      if (btnClose) btnClose.addEventListener("click", onCancel);
      if (inputEl && mode === "prompt") inputEl.addEventListener("keydown", onKey);
    });
  }

  stageAllPanelsSafely() {
    this.registry.forEach((panel) => {
      const root = panel.getRoot();
      if (root && root.parentElement !== this.stagingPool) {
        panel.unmount(this.stagingPool);
      }
    });
  }

  render() {
    // 1. Move every mounted panel root cleanly back to staging pool before reconstructing slots.
    // Moving real DOM nodes preserves <video>, <audio>, form inputs, scroll & listeners.
    this.stageAllPanelsSafely();

    this.rootContainer.innerHTML = "";
    this.floatingLayer.innerHTML = "";
    this.maximizedHost.innerHTML = "";

    const maxId = this.layout.maximizedPanelId;
    if (maxId && this.registry.has(maxId) && !this.layout.hiddenPanels?.[maxId]) {
      this.rootContainer.classList.add("hidden");
      this.floatingLayer.classList.add("hidden");
      this.maximizedHost.classList.remove("hidden");
      this.renderMaximizedPanel(maxId);
      return;
    }

    this.rootContainer.classList.remove("hidden");
    this.floatingLayer.classList.remove("hidden");
    this.maximizedHost.classList.add("hidden");

    if (this.layout.root) {
      const treeEl = this.renderSplitOrTabset(this.layout.root, null, 0);
      if (treeEl) {
        treeEl.style.flex = "1 1 100%";
        this.rootContainer.appendChild(treeEl);
      }
    }

    (this.layout.floating || []).forEach((flt, idx) => {
      this.renderFloatingWindow(flt, idx);
    });
  }

  renderMaximizedPanel(panelId) {
    const panel = this.registry.get(panelId);
    if (!panel) return;

    const card = document.createElement("div");
    card.className = "dock-tabset dock-maximized-card";

    const bar = document.createElement("div");
    bar.className = "dock-tabbar";
    bar.addEventListener("dblclick", () => this.toggleMaximize(panelId));

    const tab = document.createElement("div");
    tab.className = "dock-tab active";
    tab.textContent = `${panel.title} (Đang phóng to)`;
    bar.appendChild(tab);

    const actions = document.createElement("div");
    actions.className = "dock-tabbar-actions";

    const btnRestore = document.createElement("button");
    btnRestore.className = "dock-action-btn";
    btnRestore.type = "button";
    btnRestore.title = "Thu nhỏ về bố cục (` hoặc F11)";
    btnRestore.textContent = "Thu nhỏ";
    btnRestore.addEventListener("click", () => this.toggleMaximize(panelId));
    actions.appendChild(btnRestore);
    bar.appendChild(actions);

    const body = document.createElement("div");
    body.className = "dock-tabcontent";
    const slot = document.createElement("div");
    slot.className = "dock-panel-slot";
    body.appendChild(slot);

    card.appendChild(bar);
    card.appendChild(body);
    this.maximizedHost.appendChild(card);

    panel.mount(slot);
  }

  renderSplitOrTabset(node) {
    if (!node) return null;
    if (node.type === "tabset") {
      return this.renderTabset(node);
    }

    const wrap = document.createElement("div");
    wrap.className = node.direction === "row" ? "dock-split dock-split-row" : "dock-split dock-split-column";
    wrap.dataset.splitId = node.id;

    const childEls = [];
    const totalSplitters = Math.max(0, node.children.length - 1);

    node.children.forEach((child, idx) => {
      const childWrap = document.createElement("div");
      childWrap.className = "dock-split-child";
      const pct = node.sizes[idx] ?? 100 / node.children.length;
      const deduction = (SPLITTER_PX * totalSplitters * pct) / 100;
      childWrap.style.flex = `0 0 calc(${pct}% - ${deduction.toFixed(2)}px)`;

      const cMin = computeNodeMinSize(child, this.minMap, SPLITTER_PX);
      childWrap.style.minWidth = node.direction === "row" ? `${cMin.minWidth}px` : "0";
      childWrap.style.minHeight = node.direction === "column" ? `${cMin.minHeight}px` : "0";

      const inner = this.renderSplitOrTabset(child);
      if (inner) {
        inner.style.width = "100%";
        inner.style.height = "100%";
        childWrap.appendChild(inner);
      }

      wrap.appendChild(childWrap);
      childEls.push(childWrap);

      if (idx < node.children.length - 1) {
        const splitter = document.createElement("div");
        splitter.className =
          node.direction === "row" ? "dock-splitter dock-splitter-col" : "dock-splitter dock-splitter-row";
        splitter.title = "Kéo để đổi kích thước • Double-click để về kích thước mặc định";
        this.bindSplitterEvents(splitter, wrap, node, idx, childEls);
        wrap.appendChild(splitter);
      }
    });

    return wrap;
  }

  bindSplitterEvents(splitterEl, containerEl, splitNode, leftIdx, childEls) {
    splitterEl.addEventListener("dblclick", (e) => {
      e.preventDefault();
      const defaults = normalizeSizes(splitNode.defaultSizes, splitNode.children.length);
      splitNode.sizes = defaults;
      this.render();
      this.scheduleSave();
    });

    splitterEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const isRow = splitNode.direction === "row";
      const rect = containerEl.getBoundingClientRect();
      const totalPx = Math.max(
        1,
        (isRow ? rect.width : rect.height) - Math.max(0, splitNode.children.length - 1) * SPLITTER_PX
      );
      const startCoord = isRow ? e.clientX : e.clientY;
      const startSizes = [...splitNode.sizes];
      const combinedPct = startSizes[leftIdx] + startSizes[leftIdx + 1];

      const minLeft = computeNodeMinSize(splitNode.children[leftIdx], this.minMap, SPLITTER_PX);
      const minRight = computeNodeMinSize(splitNode.children[leftIdx + 1], this.minMap, SPLITTER_PX);
      const minLeftPct = ((isRow ? minLeft.minWidth : minLeft.minHeight) / totalPx) * 100;
      const minRightPct = ((isRow ? minRight.minWidth : minRight.minHeight) / totalPx) * 100;

      splitterEl.classList.add("dragging");
      document.body.style.cursor = isRow ? "col-resize" : "row-resize";
      const totalSplitters = Math.max(0, splitNode.children.length - 1);

      const onMove = (me) => {
        const curCoord = isRow ? me.clientX : me.clientY;
        const deltaPct = ((curCoord - startCoord) / totalPx) * 100;
        let nextLeft = startSizes[leftIdx] + deltaPct;

        if (minLeftPct + minRightPct <= combinedPct) {
          nextLeft = Math.max(minLeftPct, Math.min(combinedPct - minRightPct, nextLeft));
        } else {
          nextLeft = Math.max(5, Math.min(combinedPct - 5, nextLeft));
        }
        const nextRight = Math.max(2, combinedPct - nextLeft);

        splitNode.sizes[leftIdx] = +nextLeft.toFixed(3);
        splitNode.sizes[leftIdx + 1] = +nextRight.toFixed(3);

        const elA = childEls[leftIdx];
        const elB = childEls[leftIdx + 1];
        if (elA && elB) {
          const dedA = (SPLITTER_PX * totalSplitters * nextLeft) / 100;
          const dedB = (SPLITTER_PX * totalSplitters * nextRight) / 100;
          elA.style.flex = `0 0 calc(${nextLeft.toFixed(3)}% - ${dedA.toFixed(2)}px)`;
          elB.style.flex = `0 0 calc(${nextRight.toFixed(3)}% - ${dedB.toFixed(2)}px)`;
        }
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        splitterEl.classList.remove("dragging");
        document.body.style.cursor = "";
        splitNode.sizes = normalizeSizes(splitNode.sizes, splitNode.children.length);
        this.scheduleSave();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  renderTabset(tsNode) {
    const locked = Boolean(this.layout.locked);
    const box = document.createElement("div");
    box.className = "dock-tabset";
    if (tsNode.tabs.includes(this.layout.focusedPanelId)) {
      box.classList.add("focused");
    }
    box.dataset.tabsetId = tsNode.id;

    box.addEventListener("pointerdown", () => {
      if (this.layout.focusedPanelId !== tsNode.activeTab) {
        this.layout.focusedPanelId = tsNode.activeTab;
        this.rootContainer.querySelectorAll(".dock-tabset").forEach((el) => {
          el.classList.toggle("focused", el.dataset.tabsetId === tsNode.id);
        });
      }
    });

    const tabbar = document.createElement("div");
    tabbar.className = `dock-tabbar${locked ? " is-locked" : ""}`;
    tabbar.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      this.toggleMaximize(tsNode.activeTab);
    });

    const tabsWrap = document.createElement("div");
    tabsWrap.className = "dock-tabs-list";

    tsNode.tabs.forEach((panelId, tabIdx) => {
      const panel = this.registry.get(panelId);
      if (!panel) return;
      const isActive = tsNode.activeTab === panelId;

      const tabBtn = document.createElement("div");
      tabBtn.className = `dock-tab${isActive ? " active" : ""}`;
      tabBtn.dataset.panelId = panelId;
      tabBtn.dataset.tabsetId = tsNode.id;
      tabBtn.dataset.tabIndex = String(tabIdx);
      tabBtn.title = locked
        ? `${panel.title} (Đang khóa bố cục)`
        : `${panel.title} • Kéo thả để di chuyển hoặc gộp tab`;

      const lbl = document.createElement("span");
      lbl.className = "dock-tab-label";
      lbl.textContent = panel.title;
      tabBtn.appendChild(lbl);

      if (panelId !== "timeline") {
        const closeBtn = document.createElement("button");
        closeBtn.className = "dock-tab-close";
        closeBtn.type = "button";
        closeBtn.title = "Ẩn panel này (mở lại ở menu Cửa sổ)";
        closeBtn.textContent = "×";
        closeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.togglePanel(panelId);
        });
        tabBtn.appendChild(closeBtn);
      }

      this.bindTabInteractions(tabBtn, panelId, tsNode.id);
      tabsWrap.appendChild(tabBtn);
    });

    tabbar.appendChild(tabsWrap);

    const actions = document.createElement("div");
    actions.className = "dock-tabbar-actions";

    const btnFloat = document.createElement("button");
    btnFloat.className = "dock-action-btn";
    btnFloat.type = "button";
    btnFloat.title = "Tách thành cửa sổ nổi (Floating)";
    btnFloat.disabled = locked;
    btnFloat.innerHTML = `<svg class="ui-icon" viewBox="0 0 16 16"><rect x="4" y="2.5" width="9.5" height="8" rx="1.2"/><path d="M2.5 5.5v7.5a1 1 0 0 0 1 1H11"/></svg>`;
    btnFloat.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.layout.locked) return;
      const rect = box.getBoundingClientRect();
      const hostRect = this.rootContainer.getBoundingClientRect();
      this.commitLayout(
        undockToFloating(this.layout, tsNode.activeTab, {
          x: Math.max(16, Math.round(rect.left - hostRect.left + 20)),
          y: Math.max(16, Math.round(rect.top - hostRect.top + 20)),
          width: Math.max(320, Math.min(720, Math.round(rect.width))),
          height: Math.max(220, Math.min(540, Math.round(rect.height))),
        })
      );
    });
    actions.appendChild(btnFloat);

    const btnMax = document.createElement("button");
    btnMax.className = "dock-action-btn";
    btnMax.type = "button";
    btnMax.title = "Phóng to panel này (` hoặc F11)";
    btnMax.innerHTML = `<svg class="ui-icon" viewBox="0 0 16 16"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/></svg>`;
    btnMax.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleMaximize(tsNode.activeTab);
    });
    actions.appendChild(btnMax);

    tabbar.appendChild(actions);
    box.appendChild(tabbar);

    const content = document.createElement("div");
    content.className = "dock-tabcontent";
    const activePanel = this.registry.get(tsNode.activeTab);
    if (activePanel) {
      const slot = document.createElement("div");
      slot.className = "dock-panel-slot";
      content.appendChild(slot);
      activePanel.mount(slot);
    }
    box.appendChild(content);

    return box;
  }

  bindTabInteractions(tabEl, panelId, tabsetId) {
    tabEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest(".dock-tab-close")) return;

      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      let ghost = null;
      let lastHit = null;

      const panel = this.registry.get(panelId);

      const onMove = (me) => {
        if (!dragging) {
          if (this.layout.locked) return;
          if (Math.hypot(me.clientX - startX, me.clientY - startY) < 6) return;
          dragging = true;
          document.body.classList.add("is-dock-dragging");
          ghost = document.createElement("div");
          ghost.className = "dock-drag-ghost";
          ghost.textContent = panel?.title || panelId;
          document.body.appendChild(ghost);
        }

        if (ghost) {
          ghost.style.left = `${me.clientX + 12}px`;
          ghost.style.top = `${me.clientY + 12}px`;
        }

        lastHit = this.hitTestDropZone(me.clientX, me.clientY, panelId);
        this.renderDropPreview(lastHit);
      };

      const onUp = (ue) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.classList.remove("is-dock-dragging");
        if (ghost) ghost.remove();
        this.dropPreviewEl.classList.add("hidden");

        if (!dragging) {
          // Regular click: switch active tab in-place without rebuilding other panels (keeps <video> uninterrupted)
          this.selectTabInPlace(tabsetId, panelId);
          return;
        }

        if (lastHit && lastHit.zone === "float") {
          const hostRect = this.floatingLayer.getBoundingClientRect();
          this.commitLayout(
            undockToFloating(this.layout, panelId, {
              x: Math.max(12, Math.round(ue.clientX - hostRect.left - 140)),
              y: Math.max(12, Math.round(ue.clientY - hostRect.top - 16)),
              width: 520,
              height: 360,
            })
          );
        } else if (lastHit && lastHit.targetTabsetId) {
          this.commitLayout(
            dockPanelRelative(
              this.layout,
              panelId,
              lastHit.targetTabsetId,
              lastHit.zone,
              lastHit.insertIndex
            )
          );
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  hitTestDropZone(clientX, clientY, draggedPanelId) {
    const rootRect = this.rootContainer.getBoundingClientRect();
    const insideWorkspace =
      clientX >= rootRect.left &&
      clientX <= rootRect.right &&
      clientY >= rootRect.top &&
      clientY <= rootRect.bottom;

    if (!insideWorkspace) {
      return {
        zone: "float",
        previewRect: {
          left: Math.max(0, clientX - rootRect.left - 140),
          top: Math.max(0, clientY - rootRect.top - 16),
          width: Math.min(440, Math.max(240, rootRect.width * 0.35)),
          height: Math.min(320, Math.max(180, rootRect.height * 0.35)),
        },
      };
    }

    const tabsets = Array.from(this.rootContainer.querySelectorAll(".dock-tabset"));
    for (const tsEl of tabsets) {
      const r = tsEl.getBoundingClientRect();
      if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) {
        continue;
      }

      const targetTabsetId = tsEl.dataset.tabsetId;
      const tsNode = findTabsetById(this.layout.root, targetTabsetId);
      const isSoleSelf = tsNode && tsNode.tabs.length === 1 && tsNode.tabs[0] === draggedPanelId;
      if (isSoleSelf) {
        return null;
      }

      // Check tabbar strip for center/tab ordering
      if (clientY <= r.top + TABBAR_HEIGHT) {
        return {
          targetTabsetId,
          zone: "center",
          insertIndex: null,
          previewRect: {
            left: r.left - rootRect.left,
            top: r.top - rootRect.top,
            width: r.width,
            height: r.height,
          },
        };
      }

      const relX = (clientX - r.left) / Math.max(1, r.width);
      const relY = (clientY - (r.top + TABBAR_HEIGHT)) / Math.max(1, r.height - TABBAR_HEIGHT);

      let zone = "center";
      let pr = {
        left: r.left - rootRect.left,
        top: r.top - rootRect.top,
        width: r.width,
        height: r.height,
      };

      const edge = 0.24;
      const dists = [
        { z: "left", d: relX },
        { z: "right", d: 1 - relX },
        { z: "top", d: relY },
        { z: "bottom", d: 1 - relY },
      ].sort((a, b) => a.d - b.d);

      if (dists[0].d < edge) {
        zone = dists[0].z;
        if (zone === "left") pr = { ...pr, width: r.width * 0.5 };
        else if (zone === "right") pr = { ...pr, left: pr.left + r.width * 0.5, width: r.width * 0.5 };
        else if (zone === "top") pr = { ...pr, height: r.height * 0.5 };
        else if (zone === "bottom") pr = { ...pr, top: pr.top + r.height * 0.5, height: r.height * 0.5 };
      }

      return { targetTabsetId, zone, insertIndex: null, previewRect: pr };
    }

    return null;
  }

  renderDropPreview(hit) {
    if (!hit || !hit.previewRect) {
      this.dropPreviewEl.classList.add("hidden");
      return;
    }
    const { left, top, width, height } = hit.previewRect;
    this.dropPreviewEl.style.left = `${Math.round(left)}px`;
    this.dropPreviewEl.style.top = `${Math.round(top)}px`;
    this.dropPreviewEl.style.width = `${Math.round(width)}px`;
    this.dropPreviewEl.style.height = `${Math.round(height)}px`;
    this.dropPreviewEl.classList.remove("hidden");
  }

  renderFloatingWindow(flt, idx) {
    const panel = this.registry.get(flt.panelId);
    if (!panel) return;
    const locked = Boolean(this.layout.locked);

    const win = document.createElement("div");
    win.className = "dock-floating-window";
    if (this.layout.focusedPanelId === flt.panelId) win.classList.add("focused");
    win.style.left = `${flt.x}px`;
    win.style.top = `${flt.y}px`;
    win.style.width = `${flt.width}px`;
    win.style.height = `${flt.height}px`;
    win.style.zIndex = String(40 + idx);

    win.addEventListener("pointerdown", () => {
      this.layout.focusedPanelId = flt.panelId;
      this.floatingLayer.querySelectorAll(".dock-floating-window").forEach((el) => {
        el.classList.remove("focused");
        el.style.zIndex = "40";
      });
      win.classList.add("focused");
      win.style.zIndex = "55";
    });

    const header = document.createElement("div");
    header.className = "dock-floating-header";
    header.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      this.toggleMaximize(flt.panelId);
    });

    const title = document.createElement("span");
    title.className = "dock-floating-title";
    title.textContent = `${panel.title} (Nổi • Giữ Shift kéo để gắn lại)`;
    header.appendChild(title);

    const actions = document.createElement("div");
    actions.className = "dock-tabbar-actions";

    const btnDock = document.createElement("button");
    btnDock.className = "dock-action-btn";
    btnDock.type = "button";
    btnDock.title = "Gắn lại vào Workspace";
    btnDock.disabled = locked;
    btnDock.innerHTML = `<svg class="ui-icon" viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M9 6.5H5.5V10M5.5 10L11 4.5"/></svg>`;
    btnDock.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.layout.locked) return;
      this.commitLayout(dockFloatingBack(this.layout, flt.panelId));
    });
    actions.appendChild(btnDock);

    const btnMax = document.createElement("button");
    btnMax.className = "dock-action-btn";
    btnMax.type = "button";
    btnMax.title = "Phóng to (`)";
    btnMax.innerHTML = `<svg class="ui-icon" viewBox="0 0 16 16"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/></svg>`;
    btnMax.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleMaximize(flt.panelId);
    });
    actions.appendChild(btnMax);

    const btnClose = document.createElement("button");
    btnClose.className = "dock-action-btn";
    btnClose.type = "button";
    btnClose.title = "Ẩn panel";
    btnClose.textContent = "×";
    btnClose.addEventListener("click", (e) => {
      e.stopPropagation();
      this.togglePanel(flt.panelId);
    });
    actions.appendChild(btnClose);

    header.appendChild(actions);
    win.appendChild(header);

    // Drag floating header (normal move OR Shift+drag to dock back into drop zones)
    header.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest("button") || this.layout.locked) return;
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = flt.x;
      const origY = flt.y;
      let dockHit = null;

      const onMove = (me) => {
        const hostRect = this.floatingLayer.getBoundingClientRect();
        flt.x = Math.max(0, Math.min(hostRect.width - 120, Math.round(origX + (me.clientX - startX))));
        flt.y = Math.max(0, Math.min(hostRect.height - 40, Math.round(origY + (me.clientY - startY))));
        win.style.left = `${flt.x}px`;
        win.style.top = `${flt.y}px`;

        if (me.shiftKey) {
          dockHit = this.hitTestDropZone(me.clientX, me.clientY, flt.panelId);
          this.renderDropPreview(dockHit);
        } else {
          dockHit = null;
          this.dropPreviewEl.classList.add("hidden");
        }
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        this.dropPreviewEl.classList.add("hidden");
        if (dockHit && dockHit.targetTabsetId) {
          this.commitLayout(
            dockPanelRelative(
              this.layout,
              flt.panelId,
              dockHit.targetTabsetId,
              dockHit.zone,
              null
            )
          );
        } else {
          this.scheduleSave();
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });

    const content = document.createElement("div");
    content.className = "dock-floating-content";
    const slot = document.createElement("div");
    slot.className = "dock-panel-slot";
    content.appendChild(slot);
    win.appendChild(content);

    // Resize handle at bottom-right
    const resizeSe = document.createElement("div");
    resizeSe.className = "dock-floating-resize";
    resizeSe.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || this.layout.locked) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const origW = flt.width;
      const origH = flt.height;
      const onMove = (me) => {
        flt.width = Math.max(panel.minWidth || 260, Math.round(origW + (me.clientX - startX)));
        flt.height = Math.max(panel.minHeight || 160, Math.round(origH + (me.clientY - startY)));
        win.style.width = `${flt.width}px`;
        win.style.height = `${flt.height}px`;
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        this.scheduleSave();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
    win.appendChild(resizeSe);

    this.floatingLayer.appendChild(win);
    panel.mount(slot);
  }

  closeAllDropdowns() {
    document.getElementById("preset-dropdown-menu")?.classList.add("hidden");
    document.getElementById("window-dropdown-menu")?.classList.add("hidden");
  }

  bindTopbarControls() {
    if (this.topMenusBound) return;
    this.topMenusBound = true;

    const btnPreset = document.getElementById("btn-preset-menu");
    const menuPreset = document.getElementById("preset-dropdown-menu");
    const btnWindow = document.getElementById("btn-window-menu");
    const menuWindow = document.getElementById("window-dropdown-menu");
    const btnLock = document.getElementById("btn-lock-layout");
    const btnReset = document.getElementById("btn-reset-layout-top");

    if (btnPreset && menuPreset) {
      btnPreset.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = menuPreset.classList.contains("hidden");
        this.closeAllDropdowns();
        if (willOpen) {
          this.renderPresetMenu();
          menuPreset.classList.remove("hidden");
        }
      });
    }

    if (btnWindow && menuWindow) {
      btnWindow.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = menuWindow.classList.contains("hidden");
        this.closeAllDropdowns();
        if (willOpen) {
          this.renderWindowMenu();
          menuWindow.classList.remove("hidden");
        }
      });
    }

    if (btnLock) {
      btnLock.addEventListener("click", () => this.toggleLock());
    }
    if (btnReset) {
      btnReset.addEventListener("click", () => this.confirmResetLayout());
    }

    document.addEventListener("click", (e) => {
      if (!e.target.closest("#workspace-preset-wrap") && !e.target.closest("#workspace-window-wrap")) {
        this.closeAllDropdowns();
      }
    });
  }

  updateTopbarUI() {
    const presetLabel = document.getElementById("preset-menu-label");
    if (presetLabel) {
      const b = BUILTIN_PRESETS.find((p) => p.id === this.storage.activePresetId);
      const c = this.storage.customPresets.find((p) => p.id === this.storage.activePresetId);
      presetLabel.textContent = `Layout: ${(b || c)?.name || "Tùy chỉnh"}`;
    }

    const btnLock = document.getElementById("btn-lock-layout");
    const iconLock = document.getElementById("icon-lock-layout");
    if (btnLock && iconLock) {
      const locked = Boolean(this.layout.locked);
      btnLock.classList.toggle("is-locked", locked);
      btnLock.title = locked
        ? "Bố cục đang KHÓA — Click hoặc Ctrl+L để mở khóa"
        : "Khóa bố cục tránh kéo nhầm (Ctrl+L)";
      iconLock.innerHTML = locked
        ? `<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>`
        : `<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0"/>`;
    }

    const logBtn = document.getElementById("btn-toggle-logs");
    if (logBtn) {
      const hidden = Boolean(this.layout.hiddenPanels?.["log"]);
      logBtn.textContent = hidden ? "Mở Log" : "Ẩn Log";
    }
  }

  renderPresetMenu() {
    const menu = document.getElementById("preset-dropdown-menu");
    if (!menu) return;
    menu.innerHTML = "";

    const head1 = document.createElement("div");
    head1.className = "ws-menu-section";
    head1.textContent = "Preset Mặc Định";
    menu.appendChild(head1);

    BUILTIN_PRESETS.forEach((p) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `ws-menu-item${this.storage.activePresetId === p.id ? " active" : ""}`;
      item.innerHTML = `<span>${this.storage.activePresetId === p.id ? "✓ " : ""}${p.name}</span><span class="small-muted mono">${p.shortcut}</span>`;
      item.addEventListener("click", () => this.applyPreset(p.id));
      menu.appendChild(item);
    });

    if (this.storage.customPresets.length > 0) {
      const head2 = document.createElement("div");
      head2.className = "ws-menu-section";
      head2.textContent = "Preset Đã Lưu";
      menu.appendChild(head2);

      this.storage.customPresets.forEach((cp) => {
        const row = document.createElement("div");
        row.className = `ws-menu-custom-row${this.storage.activePresetId === cp.id ? " active" : ""}`;

        const applyBtn = document.createElement("button");
        applyBtn.type = "button";
        applyBtn.className = "ws-menu-item-main";
        applyBtn.textContent = `${this.storage.activePresetId === cp.id ? "✓ " : ""}${cp.name}`;
        applyBtn.addEventListener("click", () => this.applyPreset(cp.id));

        const renBtn = document.createElement("button");
        renBtn.type = "button";
        renBtn.className = "ws-menu-mini-act";
        renBtn.title = "Đổi tên";
        renBtn.textContent = "✎";
        renBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.promptRenamePreset(cp.id);
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "ws-menu-mini-act danger";
        delBtn.title = "Xóa";
        delBtn.textContent = "✕";
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.deletePreset(cp.id);
        });

        row.appendChild(applyBtn);
        row.appendChild(renBtn);
        row.appendChild(delBtn);
        menu.appendChild(row);
      });
    }

    const div = document.createElement("div");
    div.className = "ws-menu-divider";
    menu.appendChild(div);

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "ws-menu-item";
    saveBtn.textContent = "+ Lưu layout hiện tại thành preset…";
    saveBtn.addEventListener("click", () => this.promptSavePreset());
    menu.appendChild(saveBtn);

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "ws-menu-item danger";
    resetBtn.innerHTML = `<span>↺ Đặt lại mặc định</span><span class="small-muted mono">Ctrl+Shift+R</span>`;
    resetBtn.addEventListener("click", () => this.confirmResetLayout());
    menu.appendChild(resetBtn);
  }

  renderWindowMenu() {
    const menu = document.getElementById("window-dropdown-menu");
    if (!menu) return;
    menu.innerHTML = "";

    const head = document.createElement("div");
    head.className = "ws-menu-section";
    head.textContent = "Ẩn / Hiện Panel (Giữ State)";
    menu.appendChild(head);

    PANEL_IDS.forEach((pid) => {
      const panel = this.registry.get(pid);
      if (!panel) return;
      const isPinnedTimeline = pid === "timeline";
      const isVisible = isPinnedTimeline || !this.layout.hiddenPanels?.[pid];

      const label = document.createElement("label");
      label.className = "ws-window-check-row";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = isVisible;
      chk.disabled = isPinnedTimeline;
      chk.addEventListener("change", () => {
        this.togglePanel(pid);
        this.renderWindowMenu();
      });
      const txt = document.createElement("span");
      txt.textContent = isPinnedTimeline ? `${panel.title} (Cố định)` : panel.title;
      label.appendChild(chk);
      label.appendChild(txt);
      menu.appendChild(label);
    });
  }
}
