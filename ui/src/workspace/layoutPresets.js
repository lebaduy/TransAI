export const PANEL_IDS = [
  "pipeline",
  "preview",
  "inspector",
  "timeline",
  "subtitle-list",
  "log",
];

export const BUILTIN_PRESETS = [
  { id: "default", name: "Mặc định", shortcut: "Ctrl+1" },
  { id: "translate-edit", name: "Dịch & Sửa", shortcut: "Ctrl+2" },
  { id: "video-edit", name: "Chỉnh Video", shortcut: "Ctrl+3" },
  { id: "widescreen", name: "Màn hình rộng", shortcut: "Ctrl+4" },
];

let uidCounter = 1;
export function nextNodeId(prefix = "n") {
  uidCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${uidCounter}`;
}

export function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function createPresetLayout(presetId = "default") {
  if (presetId === "translate-edit") {
    return {
      root: {
        id: "sp_root",
        type: "split",
        direction: "column",
        sizes: [72, 28],
        defaultSizes: [72, 28],
        children: [
          {
            id: "sp_top",
            type: "split",
            direction: "row",
            sizes: [26, 38, 36],
            defaultSizes: [26, 38, 36],
            children: [
              { id: "ts_pipeline", type: "tabset", tabs: ["pipeline"], activeTab: "pipeline" },
              { id: "ts_sublist", type: "tabset", tabs: ["subtitle-list"], activeTab: "subtitle-list" },
              {
                id: "sp_right_col",
                type: "split",
                direction: "column",
                sizes: [54, 46],
                defaultSizes: [54, 46],
                children: [
                  { id: "ts_preview", type: "tabset", tabs: ["preview"], activeTab: "preview" },
                  { id: "ts_inspector", type: "tabset", tabs: ["inspector"], activeTab: "inspector" },
                ],
              },
            ],
          },
          { id: "ts_bottom", type: "tabset", tabs: ["timeline", "log"], activeTab: "timeline" },
        ],
      },
      floating: [],
      hiddenPanels: {},
      lastLocations: {},
      focusedPanelId: "subtitle-list",
      maximizedPanelId: null,
      locked: false,
    };
  }

  if (presetId === "video-edit") {
    return {
      root: {
        id: "sp_root",
        type: "split",
        direction: "column",
        sizes: [62, 38],
        defaultSizes: [62, 38],
        children: [
          {
            id: "sp_top",
            type: "split",
            direction: "row",
            sizes: [72, 28],
            defaultSizes: [72, 28],
            children: [
              { id: "ts_preview", type: "tabset", tabs: ["preview"], activeTab: "preview" },
              { id: "ts_right", type: "tabset", tabs: ["inspector", "pipeline"], activeTab: "inspector" },
            ],
          },
          {
            id: "ts_bottom",
            type: "tabset",
            tabs: ["timeline", "subtitle-list", "log"],
            activeTab: "timeline",
          },
        ],
      },
      floating: [],
      hiddenPanels: {},
      lastLocations: {},
      focusedPanelId: "preview",
      maximizedPanelId: null,
      locked: false,
    };
  }

  if (presetId === "widescreen") {
    return {
      root: {
        id: "sp_root",
        type: "split",
        direction: "column",
        sizes: [56, 44],
        defaultSizes: [56, 44],
        children: [
          { id: "ts_preview", type: "tabset", tabs: ["preview"], activeTab: "preview" },
          {
            id: "sp_bottom",
            type: "split",
            direction: "row",
            sizes: [26, 48, 26],
            defaultSizes: [26, 48, 26],
            children: [
              {
                id: "ts_left",
                type: "tabset",
                tabs: ["pipeline", "subtitle-list"],
                activeTab: "pipeline",
              },
              { id: "ts_center", type: "tabset", tabs: ["timeline", "log"], activeTab: "timeline" },
              { id: "ts_inspector", type: "tabset", tabs: ["inspector"], activeTab: "inspector" },
            ],
          },
        ],
      },
      floating: [],
      hiddenPanels: {},
      lastLocations: {},
      focusedPanelId: "preview",
      maximizedPanelId: null,
      locked: false,
    };
  }

  // "default" — matches original CapCut NLE layout: pipeline | preview | inspector, timeline bottom
  return {
    root: {
      id: "sp_root",
      type: "split",
      direction: "column",
      sizes: [71, 29],
      defaultSizes: [71, 29],
      children: [
        {
          id: "sp_top",
          type: "split",
          direction: "row",
          sizes: [24, 52, 24],
          defaultSizes: [24, 52, 24],
          children: [
            { id: "ts_pipeline", type: "tabset", tabs: ["pipeline"], activeTab: "pipeline" },
            { id: "ts_preview", type: "tabset", tabs: ["preview"], activeTab: "preview" },
            { id: "ts_inspector", type: "tabset", tabs: ["inspector"], activeTab: "inspector" },
          ],
        },
        { id: "ts_bottom", type: "tabset", tabs: ["subtitle-list", "timeline", "log"], activeTab: "subtitle-list" },
      ],
    },
    floating: [],
    hiddenPanels: {},
    lastLocations: {},
    focusedPanelId: "preview",
    maximizedPanelId: null,
    locked: false,
  };
}

export function normalizeSizes(sizes, count) {
  if (!Array.isArray(sizes) || sizes.length !== count) {
    return Array.from({ length: count }, () => +(100 / count).toFixed(3));
  }
  const clean = sizes.map((v) => (Number.isFinite(v) && v > 1 ? v : 100 / count));
  const sum = clean.reduce((a, b) => a + b, 0);
  if (sum <= 0) return Array.from({ length: count }, () => +(100 / count).toFixed(3));
  return clean.map((v) => +((v / sum) * 100).toFixed(3));
}

function normalizeNode(node, seenPanels) {
  if (!node || typeof node !== "object") return null;

  if (node.type === "tabset") {
    const rawTabs = Array.isArray(node.tabs) ? node.tabs : [];
    const tabs = [];
    for (const t of rawTabs) {
      if (PANEL_IDS.includes(t) && !seenPanels.has(t)) {
        seenPanels.add(t);
        tabs.push(t);
      }
    }
    if (!tabs.length) return null;
    const activeTab = tabs.includes(node.activeTab) ? node.activeTab : tabs[0];
    return {
      id: typeof node.id === "string" && node.id ? node.id : nextNodeId("ts"),
      type: "tabset",
      tabs,
      activeTab,
    };
  }

  if (node.type === "split") {
    const dir = node.direction === "row" ? "row" : "column";
    const rawChildren = Array.isArray(node.children) ? node.children : [];
    const keptChildren = [];
    const keptSizes = [];
    const keptDefaults = [];
    const origSizes = Array.isArray(node.sizes) ? node.sizes : [];
    const origDefaults = Array.isArray(node.defaultSizes) ? node.defaultSizes : origSizes;

    rawChildren.forEach((child, idx) => {
      const normalized = normalizeNode(child, seenPanels);
      if (normalized) {
        keptChildren.push(normalized);
        keptSizes.push(Number.isFinite(origSizes[idx]) ? origSizes[idx] : 100 / Math.max(1, rawChildren.length));
        keptDefaults.push(Number.isFinite(origDefaults[idx]) ? origDefaults[idx] : 100 / Math.max(1, rawChildren.length));
      }
    });

    if (!keptChildren.length) return null;
    if (keptChildren.length === 1) return keptChildren[0];

    const normSizes = normalizeSizes(keptSizes, keptChildren.length);
    const normDefaults = normalizeSizes(keptDefaults, keptChildren.length);
    return {
      id: typeof node.id === "string" && node.id ? node.id : nextNodeId("sp"),
      type: "split",
      direction: dir,
      sizes: normSizes,
      defaultSizes: normDefaults,
      children: keptChildren,
    };
  }

  return null;
}

export function validateAndNormalizeLayout(rawLayout) {
  if (!rawLayout || typeof rawLayout !== "object") {
    return null;
  }

  const seenPanels = new Set();
  const root = rawLayout.root ? normalizeNode(rawLayout.root, seenPanels) : null;

  const floating = [];
  if (Array.isArray(rawLayout.floating)) {
    for (const f of rawLayout.floating) {
      if (!f || typeof f !== "object") continue;
      if (!PANEL_IDS.includes(f.panelId) || seenPanels.has(f.panelId)) continue;
      seenPanels.add(f.panelId);
      floating.push({
        id: typeof f.id === "string" && f.id ? f.id : nextNodeId("flt"),
        panelId: f.panelId,
        x: Number.isFinite(f.x) ? Math.max(0, f.x) : 80,
        y: Number.isFinite(f.y) ? Math.max(0, f.y) : 60,
        width: Number.isFinite(f.width) ? Math.max(240, f.width) : 480,
        height: Number.isFinite(f.height) ? Math.max(180, f.height) : 340,
      });
    }
  }

  const hiddenPanels = {};
  if (rawLayout.hiddenPanels && typeof rawLayout.hiddenPanels === "object") {
    for (const id of PANEL_IDS) {
      if (rawLayout.hiddenPanels[id] && !seenPanels.has(id)) {
        seenPanels.add(id);
        hiddenPanels[id] = true;
      }
    }
  }

  // Must account for every required panel (either visible in root/floating or marked hidden)
  // AND at least one panel must be visible; otherwise treat as corrupt & fallback to default.
  const allPresent = PANEL_IDS.every((id) => seenPanels.has(id));
  const hasVisible = Boolean(root) || floating.length > 0;
  if (!allPresent || !hasVisible) {
    return null;
  }

  const focusedPanelId =
    PANEL_IDS.includes(rawLayout.focusedPanelId) && !hiddenPanels[rawLayout.focusedPanelId]
      ? rawLayout.focusedPanelId
      : "preview";
  const maximizedPanelId =
    PANEL_IDS.includes(rawLayout.maximizedPanelId) && !hiddenPanels[rawLayout.maximizedPanelId]
      ? rawLayout.maximizedPanelId
      : null;

  const lastLocations = {};
  if (rawLayout.lastLocations && typeof rawLayout.lastLocations === "object") {
    for (const [k, loc] of Object.entries(rawLayout.lastLocations)) {
      if (PANEL_IDS.includes(k) && loc && typeof loc === "object") {
        lastLocations[k] = cloneJson(loc);
      }
    }
  }

  return {
    root,
    floating,
    hiddenPanels,
    lastLocations,
    focusedPanelId,
    maximizedPanelId,
    locked: Boolean(rawLayout.locked),
  };
}

export function createDefaultStorageState() {
  return {
    version: 1,
    activePresetId: "default",
    activeLayout: createPresetLayout("default"),
    customPresets: [],
  };
}

export function validateAndNormalizeStorage(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    try {
      parsed = JSON.parse(rawInput);
    } catch (_) {
      return createDefaultStorageState();
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return createDefaultStorageState();
  }

  const activeLayout = validateAndNormalizeLayout(parsed.activeLayout);
  if (!activeLayout) {
    return createDefaultStorageState();
  }

  const customPresets = [];
  if (Array.isArray(parsed.customPresets)) {
    for (const cp of parsed.customPresets) {
      if (!cp || typeof cp !== "object" || !cp.name) continue;
      const validLayout = validateAndNormalizeLayout(cp.layout);
      if (validLayout) {
        customPresets.push({
          id: typeof cp.id === "string" && cp.id ? cp.id : nextNodeId("preset"),
          name: String(cp.name).trim().slice(0, 40) || "Preset tùy chỉnh",
          layout: validLayout,
        });
      }
    }
  }

  return {
    version: 1,
    activePresetId: typeof parsed.activePresetId === "string" ? parsed.activePresetId : "default",
    activeLayout,
    customPresets,
  };
}

export function findTabsetById(node, tabsetId) {
  if (!node) return null;
  if (node.type === "tabset") return node.id === tabsetId ? node : null;
  for (const child of node.children) {
    const hit = findTabsetById(child, tabsetId);
    if (hit) return hit;
  }
  return null;
}

export function findTabsetContainingPanel(node, panelId) {
  if (!node) return null;
  if (node.type === "tabset") return node.tabs.includes(panelId) ? node : null;
  for (const child of node.children) {
    const hit = findTabsetContainingPanel(child, panelId);
    if (hit) return hit;
  }
  return null;
}

export function listVisiblePanelIds(layout) {
  const out = [];
  function walk(node) {
    if (!node) return;
    if (node.type === "tabset") {
      out.push(...node.tabs);
    } else if (node.type === "split") {
      node.children.forEach(walk);
    }
  }
  walk(layout?.root);
  if (Array.isArray(layout?.floating)) {
    layout.floating.forEach((f) => out.push(f.panelId));
  }
  return out;
}

function removePanelLocationRecord(layout, panelId) {
  const ts = findTabsetContainingPanel(layout.root, panelId);
  if (ts) {
    layout.lastLocations[panelId] = {
      tabsetId: ts.id,
      index: Math.max(0, ts.tabs.indexOf(panelId)),
      wasFloating: false,
    };
    return;
  }
  const flt = (layout.floating || []).find((f) => f.panelId === panelId);
  if (flt) {
    layout.lastLocations[panelId] = {
      ...(layout.lastLocations[panelId] || {}),
      wasFloating: true,
      floatingRect: { x: flt.x, y: flt.y, width: flt.width, height: flt.height },
    };
  }
}

function stripPanelFromTree(node, panelId) {
  if (!node) return null;
  if (node.type === "tabset") {
    const nextTabs = node.tabs.filter((t) => t !== panelId);
    if (!nextTabs.length) return null;
    const activeTab = nextTabs.includes(node.activeTab) ? node.activeTab : nextTabs[0];
    return { ...node, tabs: nextTabs, activeTab };
  }
  const nextChildren = [];
  const nextSizes = [];
  const nextDefaults = [];
  node.children.forEach((c, idx) => {
    const res = stripPanelFromTree(c, panelId);
    if (res) {
      nextChildren.push(res);
      nextSizes.push(node.sizes[idx]);
      nextDefaults.push(node.defaultSizes ? node.defaultSizes[idx] : node.sizes[idx]);
    }
  });
  if (!nextChildren.length) return null;
  if (nextChildren.length === 1) return nextChildren[0];
  return {
    ...node,
    children: nextChildren,
    sizes: normalizeSizes(nextSizes, nextChildren.length),
    defaultSizes: normalizeSizes(nextDefaults, nextChildren.length),
  };
}

function insertIntoTargetTabset(node, panelId, targetTabsetId, zone, insertIndex) {
  if (!node) return null;
  if (node.type === "tabset") {
    if (node.id !== targetTabsetId) return node;
    if (zone === "center") {
      const tabs = [...node.tabs];
      const at = Number.isInteger(insertIndex)
        ? Math.max(0, Math.min(tabs.length, insertIndex))
        : tabs.length;
      tabs.splice(at, 0, panelId);
      return { ...node, tabs, activeTab: panelId };
    }
    const needDir = zone === "left" || zone === "right" ? "row" : "column";
    const placeFirst = zone === "left" || zone === "top";
    const newTabset = {
      id: nextNodeId("ts"),
      type: "tabset",
      tabs: [panelId],
      activeTab: panelId,
    };
    const pair = placeFirst ? [newTabset, node] : [node, newTabset];
    return {
      id: nextNodeId("sp"),
      type: "split",
      direction: needDir,
      sizes: [50, 50],
      defaultSizes: [50, 50],
      children: pair,
    };
  }

  // If targetTabsetId is a direct child and matches split direction, keep tree flat!
  const needDir = zone === "left" || zone === "right" ? "row" : "column";
  if (zone !== "center" && node.direction === needDir) {
    const directIdx = node.children.findIndex(
      (c) => c.type === "tabset" && c.id === targetTabsetId
    );
    if (directIdx >= 0) {
      const placeFirst = zone === "left" || zone === "top";
      const newTabset = {
        id: nextNodeId("ts"),
        type: "tabset",
        tabs: [panelId],
        activeTab: panelId,
      };
      const nextChildren = [...node.children];
      const nextSizes = [...node.sizes];
      const nextDefaults = [...(node.defaultSizes || node.sizes)];
      const half = +(nextSizes[directIdx] / 2).toFixed(3);
      const halfDef = +(nextDefaults[directIdx] / 2).toFixed(3);
      nextSizes.splice(directIdx, 1, half, half);
      nextDefaults.splice(directIdx, 1, halfDef, halfDef);
      nextChildren.splice(placeFirst ? directIdx : directIdx + 1, 0, newTabset);
      return {
        ...node,
        children: nextChildren,
        sizes: normalizeSizes(nextSizes, nextChildren.length),
        defaultSizes: normalizeSizes(nextDefaults, nextDefaults.length),
      };
    }
  }

  return {
    ...node,
    children: node.children.map((c) =>
      insertIntoTargetTabset(c, panelId, targetTabsetId, zone, insertIndex)
    ),
  };
}

export function dockPanelRelative(layout, panelId, targetTabsetId, zone = "center", insertIndex = null) {
  if (!PANEL_IDS.includes(panelId)) return layout;
  const next = cloneJson(layout);

  // Guard: dragging the sole tab of a tabset onto the same tabset is a no-op
  const srcTs = findTabsetContainingPanel(next.root, panelId);
  if (srcTs && srcTs.id === targetTabsetId && srcTs.tabs.length === 1) {
    return layout;
  }
  // If reordering inside same tabset at identical index, adjust insertIndex cleanly
  let adjIndex = insertIndex;
  if (srcTs && srcTs.id === targetTabsetId && zone === "center" && Number.isInteger(insertIndex)) {
    const oldIdx = srcTs.tabs.indexOf(panelId);
    if (oldIdx >= 0 && insertIndex > oldIdx) {
      adjIndex = insertIndex - 1;
    }
  }

  delete next.hiddenPanels[panelId];
  next.floating = (next.floating || []).filter((f) => f.panelId !== panelId);
  next.root = stripPanelFromTree(next.root, panelId);

  if (!next.root) {
    next.root = {
      id: nextNodeId("ts"),
      type: "tabset",
      tabs: [panelId],
      activeTab: panelId,
    };
  } else if (findTabsetById(next.root, targetTabsetId)) {
    next.root = insertIntoTargetTabset(next.root, panelId, targetTabsetId, zone, adjIndex);
  } else {
    const fallbackTs = findFirstTabset(next.root);
    next.root = insertIntoTargetTabset(next.root, panelId, fallbackTs.id, zone, adjIndex);
  }

  next.focusedPanelId = panelId;
  if (next.maximizedPanelId === panelId) next.maximizedPanelId = null;
  return validateAndNormalizeLayout(next) || layout;
}

export function findFirstTabset(node) {
  if (!node) return null;
  if (node.type === "tabset") return node;
  for (const child of node.children) {
    const ts = findFirstTabset(child);
    if (ts) return ts;
  }
  return null;
}

export function setTabsetActiveTab(layout, tabsetId, panelId) {
  const next = cloneJson(layout);
  const ts = findTabsetById(next.root, tabsetId);
  if (ts && ts.tabs.includes(panelId)) {
    ts.activeTab = panelId;
    next.focusedPanelId = panelId;
  }
  return next;
}

export function undockToFloating(layout, panelId, rect = {}) {
  if (!PANEL_IDS.includes(panelId)) return layout;
  const next = cloneJson(layout);
  removePanelLocationRecord(next, panelId);
  delete next.hiddenPanels[panelId];
  next.root = stripPanelFromTree(next.root, panelId);
  next.floating = (next.floating || []).filter((f) => f.panelId !== panelId);

  const prevRect = next.lastLocations[panelId]?.floatingRect;
  next.floating.push({
    id: nextNodeId("flt"),
    panelId,
    x: Number.isFinite(rect.x) ? rect.x : (prevRect?.x ?? 120),
    y: Number.isFinite(rect.y) ? rect.y : (prevRect?.y ?? 70),
    width: Number.isFinite(rect.width) ? Math.max(280, rect.width) : (prevRect?.width ?? 520),
    height: Number.isFinite(rect.height) ? Math.max(200, rect.height) : (prevRect?.height ?? 360),
  });
  next.focusedPanelId = panelId;
  if (next.maximizedPanelId === panelId) next.maximizedPanelId = null;
  return validateAndNormalizeLayout(next) || layout;
}

export function dockFloatingBack(layout, panelId) {
  const next = cloneJson(layout);
  const flt = (next.floating || []).find((f) => f.panelId === panelId);
  if (!flt) return layout;

  next.lastLocations[panelId] = {
    ...(next.lastLocations[panelId] || {}),
    floatingRect: { x: flt.x, y: flt.y, width: flt.width, height: flt.height },
  };
  next.floating = next.floating.filter((f) => f.panelId !== panelId);

  const prevTsId = next.lastLocations[panelId]?.tabsetId;
  const prevIdx = next.lastLocations[panelId]?.index;
  if (prevTsId && findTabsetById(next.root, prevTsId)) {
    next.root = insertIntoTargetTabset(next.root, panelId, prevTsId, "center", prevIdx);
  } else if (next.root) {
    const firstTs = findFirstTabset(next.root);
    next.root = insertIntoTargetTabset(next.root, panelId, firstTs.id, "right", null);
  } else {
    next.root = {
      id: nextNodeId("ts"),
      type: "tabset",
      tabs: [panelId],
      activeTab: panelId,
    };
  }
  next.focusedPanelId = panelId;
  return validateAndNormalizeLayout(next) || layout;
}

export function hidePanel(layout, panelId) {
  if (!PANEL_IDS.includes(panelId) || layout.hiddenPanels?.[panelId]) {
    return { layout, changed: false };
  }
  const visible = listVisiblePanelIds(layout);
  if (visible.length <= 1) {
    return { layout, changed: false, reason: "last-visible" };
  }
  const next = cloneJson(layout);
  removePanelLocationRecord(next, panelId);
  next.root = stripPanelFromTree(next.root, panelId);
  next.floating = (next.floating || []).filter((f) => f.panelId !== panelId);
  next.hiddenPanels[panelId] = true;
  if (next.maximizedPanelId === panelId) next.maximizedPanelId = null;
  const remaining = listVisiblePanelIds(next);
  if (!remaining.includes(next.focusedPanelId)) {
    next.focusedPanelId = remaining[0] || "preview";
  }
  return { layout: validateAndNormalizeLayout(next) || layout, changed: true };
}

export function showPanel(layout, panelId) {
  if (!PANEL_IDS.includes(panelId) || !layout.hiddenPanels?.[panelId]) {
    return layout;
  }
  const next = cloneJson(layout);
  delete next.hiddenPanels[panelId];

  const loc = next.lastLocations?.[panelId];
  if (loc?.wasFloating && loc.floatingRect) {
    next.floating.push({
      id: nextNodeId("flt"),
      panelId,
      ...loc.floatingRect,
    });
  } else if (loc?.tabsetId && findTabsetById(next.root, loc.tabsetId)) {
    next.root = insertIntoTargetTabset(next.root, panelId, loc.tabsetId, "center", loc.index);
  } else if (!next.root) {
    next.root = {
      id: nextNodeId("ts"),
      type: "tabset",
      tabs: [panelId],
      activeTab: panelId,
    };
  } else {
    const firstTs = findFirstTabset(next.root);
    const zone = panelId === "log" || panelId === "timeline" ? "bottom" : "right";
    next.root = insertIntoTargetTabset(next.root, panelId, firstTs.id, zone, null);
  }
  next.focusedPanelId = panelId;
  return validateAndNormalizeLayout(next) || layout;
}

export function computeNodeMinSize(node, minMap, splitterPx = 5) {
  if (!node) return { minWidth: 160, minHeight: 120 };
  if (node.type === "tabset") {
    let minWidth = 220;
    let minHeight = 110;
    for (const pid of node.tabs) {
      const m = minMap[pid];
      if (m) {
        minWidth = Math.max(minWidth, m.minWidth || 220);
        minHeight = Math.max(minHeight, (m.minHeight || 110) + 30);
      }
    }
    return { minWidth, minHeight };
  }
  const gaps = Math.max(0, node.children.length - 1) * splitterPx;
  if (node.direction === "row") {
    let minWidth = gaps;
    let minHeight = 120;
    for (const c of node.children) {
      const cm = computeNodeMinSize(c, minMap, splitterPx);
      minWidth += cm.minWidth;
      minHeight = Math.max(minHeight, cm.minHeight);
    }
    return { minWidth, minHeight };
  }
  let minWidth = 220;
  let minHeight = gaps;
  for (const c of node.children) {
    const cm = computeNodeMinSize(c, minMap, splitterPx);
    minWidth = Math.max(minWidth, cm.minWidth);
    minHeight += cm.minHeight;
  }
  return { minWidth, minHeight };
}
