import { createPanelRegistry } from "../panels/index.js";
import { BUILTIN_PRESETS } from "./layoutPresets.js";
import { WorkspaceManager } from "./workspaceManager.js";

function isTypingTarget(el) {
  if (!el) return false;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(el.isContentEditable);
}

(async function bootstrapWorkspace() {
  const registry = createPanelRegistry();
  const manager = new WorkspaceManager({
    registry,
    rootContainer: document.getElementById("dock-root-container"),
    floatingLayer: document.getElementById("dock-floating-layer"),
    maximizedHost: document.getElementById("dock-maximized-host"),
    dropPreviewEl: document.getElementById("dock-drop-preview"),
    stagingPool: document.getElementById("panel-staging-pool"),
  });

  window.workspaceManager = manager;
  await manager.init();

  window.addEventListener("keydown", (e) => {
    if (isTypingTarget(document.activeElement)) return;

    // Backquote (`) or F11: Maximize / Restore focused panel
    if (e.code === "Backquote" || e.code === "F11") {
      e.preventDefault();
      manager.toggleMaximize();
      return;
    }

    // Ctrl+L (without Shift): Lock / Unlock workspace layout
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "l") {
      e.preventDefault();
      manager.toggleLock();
      return;
    }

    // Ctrl+Shift+R: Confirm and Reset layout to default
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      manager.confirmResetLayout();
      return;
    }

    // Ctrl+S: Save current project
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (typeof window.saveCurrentProjectShortcut === "function") {
        window.saveCurrentProjectShortcut();
      }
      return;
    }

    // Ctrl+1..4: Quick switch built-in presets
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && ["1", "2", "3", "4"].includes(e.key)) {
      const idx = parseInt(e.key, 10) - 1;
      const preset = BUILTIN_PRESETS[idx];
      if (preset) {
        e.preventDefault();
        manager.applyPreset(preset.id);
      }
    }
  });
})();
