import { createPipelinePanel } from "./pipelinePanel.js";
import { createPreviewPanel } from "./previewPanel.js";
import { createInspectorPanel } from "./inspectorPanel.js";
import { createTimelinePanel } from "./timelinePanel.js";
import { createSubtitleListPanel } from "./subtitleListPanel.js";
import { createLogPanel } from "./logPanel.js";

export const PANEL_ORDER = [
  "pipeline",
  "preview",
  "inspector",
  "timeline",
  "subtitle-list",
  "log",
];

export function createPanelRegistry() {
  const panels = [
    createPipelinePanel(),
    createPreviewPanel(),
    createInspectorPanel(),
    createTimelinePanel(),
    createSubtitleListPanel(),
    createLogPanel(),
  ];
  const map = new Map();
  panels.forEach((p) => map.set(p.id, p));
  return map;
}
