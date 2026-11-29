import assert from "node:assert/strict";
import {
  BUILTIN_PRESETS,
  PANEL_IDS,
  createPresetLayout,
  dockFloatingBack,
  dockPanelRelative,
  findTabsetContainingPanel,
  hidePanel,
  listVisiblePanelIds,
  setTabsetActiveTab,
  showPanel,
  undockToFloating,
  validateAndNormalizeStorage,
} from "../ui/src/workspace/layoutPresets.js";

// 1. All 4 built-in presets must validate and account for all 6 panels
for (const p of BUILTIN_PRESETS) {
  const layout = createPresetLayout(p.id);
  const storage = validateAndNormalizeStorage({
    version: 1,
    activePresetId: p.id,
    activeLayout: layout,
    customPresets: [],
  });
  assert.equal(storage.activePresetId, p.id);
  for (const id of PANEL_IDS) {
    const visible = listVisiblePanelIds(storage.activeLayout).includes(id);
    const hidden = Boolean(storage.activeLayout.hiddenPanels[id]);
    assert.ok(visible || hidden, `Panel ${id} missing from preset ${p.id}`);
    assert.ok(!(visible && hidden), `Panel ${id} both visible and hidden in preset ${p.id}`);
  }
}

// 2. Corrupt JSON & missing-panel JSON safely recover to default layout
for (const badInput of [
  "{not json",
  null,
  "{}",
  JSON.stringify({ version: 1, activeLayout: { root: null, floating: [], hiddenPanels: {} } }),
  JSON.stringify({
    version: 1,
    activeLayout: {
      root: { id: "t1", type: "tabset", tabs: ["pipeline", "preview"], activeTab: "preview" },
      floating: [],
      hiddenPanels: {},
    },
  }),
]) {
  const recovered = validateAndNormalizeStorage(badInput);
  assert.equal(recovered.activePresetId, "default");
  assert.ok(listVisiblePanelIds(recovered.activeLayout).includes("preview"));
  assert.ok(listVisiblePanelIds(recovered.activeLayout).includes("timeline"));
}

// 3. Dock panel relative (left/right/top/bottom/center) preserves state & collapses empty splits
let layout = createPresetLayout("default");
const previewTs = findTabsetContainingPanel(layout.root, "preview");
assert.ok(previewTs);

// Dock pipeline onto preview center (tab merge)
layout = dockPanelRelative(layout, "pipeline", previewTs.id, "center");
const mergedTs = findTabsetContainingPanel(layout.root, "pipeline");
assert.equal(mergedTs.id, previewTs.id);
assert.deepEqual(mergedTs.tabs, ["preview", "pipeline"]);
assert.equal(mergedTs.activeTab, "pipeline");

// Split inspector bottom of timeline
const tlTs = findTabsetContainingPanel(layout.root, "timeline");
layout = dockPanelRelative(layout, "inspector", tlTs.id, "bottom");
const inspTs = findTabsetContainingPanel(layout.root, "inspector");
assert.notEqual(inspTs.id, tlTs.id);
assert.equal(inspTs.activeTab, "inspector");

// Dragging sole tab onto itself should be a safe no-op
const noOp = dockPanelRelative(layout, "inspector", inspTs.id, "left");
assert.equal(noOp, layout);

// 4. Hide & Show restores into same lastLocations tabset & index
layout = setTabsetActiveTab(layout, mergedTs.id, "preview");
const hidRes = hidePanel(layout, "pipeline");
assert.equal(hidRes.changed, true);
assert.equal(hidRes.layout.hiddenPanels.pipeline, true);
assert.ok(!listVisiblePanelIds(hidRes.layout).includes("pipeline"));

layout = showPanel(hidRes.layout, "pipeline");
assert.ok(!layout.hiddenPanels.pipeline);
const restoredTs = findTabsetContainingPanel(layout.root, "pipeline");
assert.equal(restoredTs.id, mergedTs.id);

// 5. Float & Dock back keeps rect and puts panel back
layout = undockToFloating(layout, "log", { x: 100, y: 120, width: 420, height: 260 });
assert.equal(layout.floating.length, 1);
assert.equal(layout.floating[0].panelId, "log");
assert.ok(!findTabsetContainingPanel(layout.root, "log"));

layout = dockFloatingBack(layout, "log");
assert.equal(layout.floating.length, 0);
assert.ok(findTabsetContainingPanel(layout.root, "log"));

console.log("ALL_WORKSPACE_TREE_TESTS_PASSED");
