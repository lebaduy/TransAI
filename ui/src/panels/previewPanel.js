import { createDomPanel } from "./basePanel.js";

export function createPreviewPanel() {
  function snapshotPlayingMedia(root) {
    const ids = ["preview-video", "preview-dub-audio", "bg-novocals-sync"];
    return ids
      .map((id) => root.querySelector(`#${id}`))
      .filter((el) => el && !el.paused);
  }

  function resumeMedia(playingList) {
    if (!playingList || !playingList.length) return;
    const ensurePlay = () => {
      playingList.forEach((media) => {
        if (media && media.paused && media.src) {
          media.play().catch(() => {});
        }
      });
    };
    ensurePlay();
    requestAnimationFrame(ensurePlay);
  }

  return createDomPanel({
    id: "preview",
    title: "Player Xem Trước",
    minWidth: 320,
    minHeight: 180,
    observeResize: true,
    onBeforeMove: snapshotPlayingMedia,
    onAfterMount: (_root, container, playingList) => {
      if (container && container.id !== "panel-staging-pool") {
        resumeMedia(playingList);
      }
    },
  });
}
