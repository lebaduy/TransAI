import { createDomPanel } from "./basePanel.js";

export function createSubtitleListPanel() {
  return createDomPanel({
    id: "subtitle-list",
    title: "Danh Sách Phụ Đề",
    minWidth: 320,
    minHeight: 150,
    observeResize: false,
  });
}
