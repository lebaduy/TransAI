/**
 * Shared lifecycle wrapper for singleton DOM panels mounted into a dockable workspace.
 * Moves the persistent DOM root between staging and dock slots without re-creating nodes.
 */
export function createDomPanel({
  id,
  title,
  minWidth = 240,
  minHeight = 140,
  observeResize = false,
  onInit = null,
  onBeforeMove = null,
  onAfterMount = null,
}) {
  let rootEl = null;
  let initialized = false;
  let resizeObserver = null;
  let resizeRaf = 0;

  function ensureRoot() {
    if (!rootEl) {
      rootEl = document.getElementById(`panel-root-${id}`);
    }
    if (rootEl && !initialized) {
      initialized = true;
      if (typeof onInit === "function") onInit(rootEl);
    }
    return rootEl;
  }

  function disconnectObserver() {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
  }

  function emitResize() {
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      window.dispatchEvent(new CustomEvent("dub:panel-resized", { detail: { id } }));
    });
  }

  function mount(container) {
    const el = ensureRoot();
    if (!el || !container) return;

    const beforeState = typeof onBeforeMove === "function" ? onBeforeMove(el) : null;
    if (el.parentElement !== container) {
      container.appendChild(el);
    }

    disconnectObserver();
    if (observeResize && typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => emitResize());
      resizeObserver.observe(container);
    }

    if (typeof onAfterMount === "function") {
      onAfterMount(el, container, beforeState);
    }
    if (observeResize) emitResize();
  }

  function unmount(stagingPool) {
    disconnectObserver();
    const el = ensureRoot();
    if (!el || !stagingPool) return;
    if (el.parentElement !== stagingPool) {
      const beforeState = typeof onBeforeMove === "function" ? onBeforeMove(el) : null;
      stagingPool.appendChild(el);
      if (typeof onAfterMount === "function") {
        onAfterMount(el, stagingPool, beforeState);
      }
    }
  }

  return {
    id,
    title,
    minWidth,
    minHeight,
    mount,
    unmount,
    getRoot: ensureRoot,
  };
}
