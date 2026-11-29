// Bootstrap LayeredCompositor, LayeredTimeline & LibraryController once EditorStore is initialized

import { LayeredCompositor } from "./compositor.js";
import { LayeredTimeline } from "./layeredTimeline.js";
import { LibraryController } from "./libraryController.js";

function bootEditorModules() {
  const store = window.editorStore;
  if (!store) {
    setTimeout(bootEditorModules, 25);
    return;
  }
  if (window.__nleEditorUIBooted) return;
  window.__nleEditorUIBooted = true;

  const compositor = new LayeredCompositor(store);
  compositor.init();

  const timeline = new LayeredTimeline(store);
  timeline.init();

  const library = new LibraryController(store, timeline);
  library.init();

  window.nleUI = { compositor, timeline, library };
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => setTimeout(bootEditorModules, 0));
} else {
  setTimeout(bootEditorModules, 0);
}
