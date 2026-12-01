// Liquid Glass — đèn nền chạy theo con trỏ.
// Một khối tròn 820px nằm sau lớp kính, trượt bằng translate3d (mượt, không repaint).
(() => {
  const body = document.body;
  if (!body) return;

  const SIZE = 820;
  const HALF = SIZE / 2;

  const glow = document.createElement("div");
  glow.className = "cursor-glow";
  glow.setAttribute("aria-hidden", "true");
  body.appendChild(glow);

  let raf = 0;
  let x = -HALF;
  let y = -HALF;

  const paint = () => {
    raf = 0;
    glow.style.transform = `translate3d(${x - HALF}px, ${y - HALF}px, 0)`;
  };

  const track = (e) => {
    x = e.clientX;
    y = e.clientY;
    body.classList.add("cursor-lit");
    if (!raf) raf = requestAnimationFrame(paint);
  };

  window.addEventListener("pointermove", track, { passive: true });
  window.addEventListener("pointerdown", track, { passive: true });
  document.addEventListener("pointerleave", () => body.classList.remove("cursor-lit"));
  window.addEventListener("blur", () => body.classList.remove("cursor-lit"));
})();
