import { extractLegacyStateFromLayered } from "./migrate.js";
import { EditorStore } from "./store.js";

const store = new EditorStore({
  maxHistory: 120,
  onHistoryChange: ({ canUndo, canRedo }) => {
    window.dubAppBridge?.onHistoryStatusChange?.({ canUndo, canRedo });
  },
});

store.extractLegacyState = (proj = store.project) => extractLegacyStateFromLayered(proj);
store.startAutosave(30000);
window.editorStore = store;

// If app.js already loaded a project before this ES module finished loading, hydrate immediately
if (window.dubAppBridge && typeof window.dubAppBridge.getLegacySnapshot === "function") {
  const snap = window.dubAppBridge.getLegacySnapshot();
  if (snap?.meta?.id) {
    store.loadOrMigrateProject(snap);
  }
}
