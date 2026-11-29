import { createDomPanel } from "./basePanel.js";

export function createPipelinePanel() {
  return createDomPanel({
    id: "pipeline",
    title: "Pipeline AI",
    minWidth: 260,
    minHeight: 200,
    observeResize: false,
  });
}
