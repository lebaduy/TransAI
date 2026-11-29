import { createDomPanel } from "./basePanel.js";

export function createLogPanel() {
  return createDomPanel({
    id: "log",
    title: "Nhật Ký (Log)",
    minWidth: 240,
    minHeight: 110,
    observeResize: false,
    onInit: (root) => {
      const logEl = root.querySelector("#log-console");
      const clearBtn = root.querySelector("#btn-clear-logs");
      const copyBtn = root.querySelector("#btn-copy-logs");

      if (clearBtn && logEl) {
        clearBtn.addEventListener("click", () => {
          logEl.textContent = "";
        });
      }
      if (copyBtn && logEl) {
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(logEl.textContent || "");
            const old = copyBtn.textContent;
            copyBtn.textContent = "Đã chép";
            setTimeout(() => {
              copyBtn.textContent = old;
            }, 1200);
          } catch (_) {}
        });
      }
    },
  });
}
