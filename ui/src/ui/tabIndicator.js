// Liquid Glass — viên kính trượt (indicator) cho segmented control 5 tab.
// Tự dò tab đang `.active`, đo vị trí/kích thước rồi trượt tới đó.
// Không phụ thuộc app.js nên vẫn chạy khi mở UI tĩnh.
(() => {
  const nav = document.querySelector(".tabs-nav.tabs-figma-5");
  if (!nav) return;

  const pill = document.createElement("span");
  pill.className = "tab-indicator";
  pill.setAttribute("aria-hidden", "true");
  nav.prepend(pill);

  const move = () => {
    const active = nav.querySelector(".tab-btn.active");
    if (!active || !active.offsetWidth) return;
    const nb = nav.getBoundingClientRect();
    const ab = active.getBoundingClientRect();
    pill.style.width = `${ab.width}px`;
    pill.style.height = `${ab.height}px`;
    pill.style.transform = `translate(${ab.left - nb.left - nav.clientLeft}px, ${ab.top - nb.top - nav.clientTop}px)`;
  };

  // Đặt đúng chỗ ngay (chưa transition) rồi mới bật animation.
  move();
  requestAnimationFrame(() => {
    pill.classList.add("ready");
    move();
    requestAnimationFrame(move);
  });

  // Đổi tab (class thay đổi) → trượt theo.
  new MutationObserver((muts) => {
    if (muts.some((m) => m.target.classList?.contains("tab-btn"))) move();
  }).observe(nav, { subtree: true, attributes: true, attributeFilter: ["class"] });

  if (typeof ResizeObserver === "function") new ResizeObserver(move).observe(nav);
  window.addEventListener("resize", move);
  if (document.fonts?.ready) document.fonts.ready.then(move);
})();
