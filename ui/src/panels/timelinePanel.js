import { createDomPanel } from "./basePanel.js";

export function createTimelinePanel() {
  return createDomPanel({
    id: "timeline",
    title: "Timeline",
    minWidth: 360,
    minHeight: 120,
    observeResize: true,
  });
}
