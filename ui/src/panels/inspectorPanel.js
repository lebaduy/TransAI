import { createDomPanel } from "./basePanel.js";

export function createInspectorPanel() {
  return createDomPanel({
    id: "inspector",
    title: "Thuộc Tính",
    minWidth: 260,
    minHeight: 200,
    observeResize: false,
  });
}
