// Plugin Effect, Filter, Adjust, Transition, Text & Sticker Registry (CapCut NLE Architecture)
// Pure ES module (no DOM assumptions) so both browser UI and Node tests can import it cleanly.

export const EFFECT_DEFINITIONS = Object.freeze([
  // ===========================
  // EFFECTS (category: "effect")
  // ===========================
  {
    id: "blur-region",
    category: "effect",
    segmentType: "effect",
    name: "Blur Che Vùng",
    badge: "Blur",
    defaultDuration: 5.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #1b2d3e, #00b8b0 140%)",
    defaultParams: {
      shape: "rect",
      x_pct: 50,
      y_pct: 82,
      w_pct: 56,
      h_pct: 12,
      blur_strength: 18,
      tint_opacity: 0.28,
      tint_color: "#090a0f",
    },
    paramSchema: [
      { key: "shape", label: "Hình dạng", type: "select", options: [{ value: "rect", label: "Chữ nhật bo góc" }, { value: "pill", label: "Viên thuốc (Pill)" }, { value: "ellipse", label: "Elip / Oval" }] },
      { key: "x_pct", label: "Vị trí X (%)", type: "range", min: 0, max: 100, step: 0.5, unit: "%" },
      { key: "y_pct", label: "Vị trí Y (%)", type: "range", min: 0, max: 100, step: 0.5, unit: "%" },
      { key: "w_pct", label: "Chiều rộng (%)", type: "range", min: 6, max: 100, step: 0.5, unit: "%" },
      { key: "h_pct", label: "Chiều cao (%)", type: "range", min: 4, max: 100, step: 0.5, unit: "%" },
      { key: "blur_strength", label: "Độ mờ (px)", type: "range", min: 2, max: 40, step: 1, unit: "px" },
      { key: "tint_opacity", label: "Độ tối nền", type: "range", min: 0, max: 0.9, step: 0.02 },
    ],
  },
  {
    id: "shake",
    category: "effect",
    segmentType: "effect",
    name: "Rung Camera (Shake)",
    badge: "Shake",
    defaultDuration: 2.5,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #3b1d2e, #c9a96e)",
    defaultParams: { amp: 8, speed: 12 },
    paramSchema: [
      { key: "amp", label: "Biên độ rung (px)", type: "range", min: 1, max: 28, step: 1, unit: "px" },
      { key: "speed", label: "Tốc độ (Hz)", type: "range", min: 2, max: 25, step: 1, unit: "Hz" },
    ],
  },
  {
    id: "glitch",
    category: "effect",
    segmentType: "effect",
    name: "Glitch Nhiễu Số",
    badge: "Glitch",
    defaultDuration: 2.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #00b8b0, #8a2be2)",
    defaultParams: { strength: 0.7, speed: 10 },
    paramSchema: [
      { key: "strength", label: "Cường độ glitch", type: "range", min: 0.1, max: 1.5, step: 0.05 },
      { key: "speed", label: "Tần số chớp", type: "range", min: 2, max: 24, step: 1 },
    ],
  },
  {
    id: "rgb-split",
    category: "effect",
    segmentType: "effect",
    name: "Tách Kênh RGB",
    badge: "RGB",
    defaultDuration: 2.5,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #e03e52, #00d2c8)",
    defaultParams: { offset: 6 },
    paramSchema: [
      { key: "offset", label: "Độ lệch kênh (px)", type: "range", min: 1, max: 24, step: 1, unit: "px" },
    ],
  },
  {
    id: "zoom-pulse",
    category: "effect",
    segmentType: "effect",
    name: "Zoom Nhịp (Pulse)",
    badge: "Zoom",
    defaultDuration: 3.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #16303d, #00b8b0)",
    defaultParams: { scaleAmp: 0.1, freq: 1.8 },
    paramSchema: [
      { key: "scaleAmp", label: "Biên độ zoom", type: "range", min: 0.02, max: 0.35, step: 0.01 },
      { key: "freq", label: "Nhịp / giây", type: "range", min: 0.4, max: 6, step: 0.2 },
    ],
  },
  {
    id: "flash-white",
    category: "effect",
    segmentType: "effect",
    name: "Chớp Trắng (Flash)",
    badge: "Flash",
    defaultDuration: 0.8,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #5c5340, #f5edd6)",
    defaultParams: { opacity: 0.85 },
    paramSchema: [
      { key: "opacity", label: "Độ sáng chớp", type: "range", min: 0.1, max: 1, step: 0.05 },
    ],
  },
  {
    id: "gaussian-blur",
    category: "effect",
    segmentType: "effect",
    name: "Làm Mờ Toàn Khung",
    badge: "Soft",
    defaultDuration: 3.5,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #1c222d, #5d708a)",
    defaultParams: { radius: 8 },
    paramSchema: [
      { key: "radius", label: "Bán kính mờ (px)", type: "range", min: 1, max: 32, step: 1, unit: "px" },
    ],
  },
  {
    id: "vignette",
    category: "effect",
    segmentType: "effect",
    name: "Viền Tối Điện Ảnh",
    badge: "Vig",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "radial-gradient(circle, #383329 20%, #070709 90%)",
    defaultParams: { amount: 0.65 },
    paramSchema: [
      { key: "amount", label: "Độ tối 4 góc", type: "range", min: 0.1, max: 1, step: 0.05 },
    ],
  },
  {
    id: "bw-noir",
    category: "effect",
    segmentType: "effect",
    name: "Đen Trắng Noir",
    badge: "B&W",
    defaultDuration: 4.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #101012, #7a7a82)",
    defaultParams: { contrast: 1.35 },
    paramSchema: [
      { key: "contrast", label: "Tương phản", type: "range", min: 0.8, max: 2.2, step: 0.05 },
    ],
  },
  {
    id: "mosaic",
    category: "effect",
    segmentType: "effect",
    name: "Pixelate / Mosaic",
    badge: "Grid",
    defaultDuration: 3.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #272233, #8f6cc9)",
    defaultParams: { size: 12 },
    paramSchema: [
      { key: "size", label: "Kích thước ô", type: "range", min: 4, max: 40, step: 2, unit: "px" },
    ],
  },
  {
    id: "light-leak",
    category: "effect",
    segmentType: "effect",
    name: "Vệt Sáng Vàng (Leak)",
    badge: "Glow",
    defaultDuration: 4.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #1a1510, #e6b86a)",
    defaultParams: { warmth: 0.8, opacity: 0.55 },
    paramSchema: [
      { key: "warmth", label: "Độ ấm vàng", type: "range", min: 0.1, max: 1, step: 0.05 },
      { key: "opacity", label: "Độ phủ ánh sáng", type: "range", min: 0.1, max: 1, step: 0.05 },
    ],
  },
  {
    id: "motion-ghost",
    category: "effect",
    segmentType: "effect",
    name: "Dư Ảnh Chuyển Động",
    badge: "Ghost",
    defaultDuration: 2.5,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #162436, #4b89dc)",
    defaultParams: { trail: 0.6 },
    paramSchema: [
      { key: "trail", label: "Độ vệt dư ảnh", type: "range", min: 0.1, max: 1, step: 0.05 },
    ],
  },

  // ===========================
  // FILTERS (category: "filter")
  // ===========================
  {
    id: "cinematic",
    category: "filter",
    segmentType: "filter",
    name: "Cinematic Luxury",
    badge: "Cine",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #142228, #c9a96e)",
    defaultParams: { cssFilter: "contrast(1.16) saturate(0.92) brightness(0.96)", tintColor: "rgba(201,169,110,0.12)" },
    paramSchema: [],
  },
  {
    id: "teal-orange",
    category: "filter",
    segmentType: "filter",
    name: "Teal & Orange",
    badge: "T&O",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #008b8b, #d97a38)",
    defaultParams: { cssFilter: "contrast(1.15) saturate(1.22) sepia(0.18)", tintColor: "rgba(0,184,176,0.10)" },
    paramSchema: [],
  },
  {
    id: "mono",
    category: "filter",
    segmentType: "filter",
    name: "Monochrome Sang",
    badge: "Mono",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #19191b, #85858c)",
    defaultParams: { cssFilter: "grayscale(1) contrast(1.22) brightness(0.98)", tintColor: "rgba(0,0,0,0)" },
    paramSchema: [],
  },
  {
    id: "warm-gold",
    category: "filter",
    segmentType: "filter",
    name: "Vàng Champagne",
    badge: "Gold",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #332714, #d4af37)",
    defaultParams: { cssFilter: "sepia(0.28) saturate(1.18) brightness(1.03)", tintColor: "rgba(212,175,55,0.14)" },
    paramSchema: [],
  },
  {
    id: "cool-steel",
    category: "filter",
    segmentType: "filter",
    name: "Xanh Thép Lạnh",
    badge: "Cool",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #0f1b2b, #569cd6)",
    defaultParams: { cssFilter: "contrast(1.1) saturate(0.88) hue-rotate(8deg)", tintColor: "rgba(56,120,196,0.14)" },
    paramSchema: [],
  },
  {
    id: "vintage",
    category: "filter",
    segmentType: "filter",
    name: "Film Cổ Điển",
    badge: "90s",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #2d231d, #b88b64)",
    defaultParams: { cssFilter: "sepia(0.42) contrast(1.08) brightness(0.95)", tintColor: "rgba(184,139,100,0.16)" },
    paramSchema: [],
  },
  {
    id: "dramatic",
    category: "filter",
    segmentType: "filter",
    name: "Tương Phản Gắt",
    badge: "HDR",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #0f1117, #616a7e)",
    defaultParams: { cssFilter: "contrast(1.36) saturate(1.12) brightness(0.92)", tintColor: "rgba(0,0,0,0.08)" },
    paramSchema: [],
  },
  {
    id: "fade-matte",
    category: "filter",
    segmentType: "filter",
    name: "Matte Film Mờ",
    badge: "Matte",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #24262b, #707787)",
    defaultParams: { cssFilter: "contrast(0.88) saturate(0.86) brightness(1.06)", tintColor: "rgba(180,185,200,0.08)" },
    paramSchema: [],
  },

  // ===========================
  // ADJUSTMENT (category: "adjust")
  // ===========================
  {
    id: "color-adjust",
    category: "adjust",
    segmentType: "adjust",
    name: "Chỉnh Màu Tùy Biến",
    badge: "Adj",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #1b2824, #00b8b0)",
    defaultParams: { brightness: 1.0, contrast: 1.0, saturation: 1.0, temperature: 0, sharpen: 0, vignette: 0 },
    paramSchema: [
      { key: "brightness", label: "Độ sáng", type: "range", min: 0.4, max: 1.8, step: 0.02 },
      { key: "contrast", label: "Tương phản", type: "range", min: 0.4, max: 2.0, step: 0.02 },
      { key: "saturation", label: "Bão hòa màu", type: "range", min: 0, max: 2.2, step: 0.02 },
      { key: "temperature", label: "Nhiệt độ màu", type: "range", min: -40, max: 40, step: 1 },
      { key: "sharpen", label: "Độ nét (Sharpen)", type: "range", min: 0, max: 1, step: 0.05 },
      { key: "vignette", label: "Viền tối (Vignette)", type: "range", min: 0, max: 1, step: 0.05 },
    ],
  },
  {
    id: "adjust-vivid",
    category: "adjust",
    segmentType: "adjust",
    name: "Tăng Nét & Rực Rỡ",
    badge: "Vivid",
    defaultDuration: 6.0,
    defaultApplyTo: "below",
    previewGradient: "linear-gradient(135deg, #1b2f3a, #41c7b8)",
    defaultParams: { brightness: 1.04, contrast: 1.16, saturation: 1.28, temperature: 4, sharpen: 0.35, vignette: 0.15 },
    paramSchema: [
      { key: "brightness", label: "Độ sáng", type: "range", min: 0.4, max: 1.8, step: 0.02 },
      { key: "contrast", label: "Tương phản", type: "range", min: 0.4, max: 2.0, step: 0.02 },
      { key: "saturation", label: "Bão hòa màu", type: "range", min: 0, max: 2.2, step: 0.02 },
      { key: "temperature", label: "Nhiệt độ màu", type: "range", min: -40, max: 40, step: 1 },
      { key: "sharpen", label: "Độ nét (Sharpen)", type: "range", min: 0, max: 1, step: 0.05 },
      { key: "vignette", label: "Viền tối (Vignette)", type: "range", min: 0, max: 1, step: 0.05 },
    ],
  },

  // ===========================
  // TRANSITIONS (category: "transition")
  // ===========================
  {
    id: "dissolve",
    category: "transition",
    segmentType: "transition",
    name: "Hòa Tan (Dissolve)",
    badge: "Mix",
    defaultDuration: 0.6,
    previewGradient: "linear-gradient(90deg, #1d222c, #00b8b0, #1d222c)",
    defaultParams: { duration: 0.6 },
    paramSchema: [{ key: "duration", label: "Thời lượng (s)", type: "range", min: 0.2, max: 2.0, step: 0.1, unit: "s" }],
  },
  {
    id: "fade-black",
    category: "transition",
    segmentType: "transition",
    name: "Mờ Sang Đen",
    badge: "Black",
    defaultDuration: 0.6,
    previewGradient: "linear-gradient(90deg, #2d323e, #060608, #2d323e)",
    defaultParams: { duration: 0.6 },
    paramSchema: [{ key: "duration", label: "Thời lượng (s)", type: "range", min: 0.2, max: 2.0, step: 0.1, unit: "s" }],
  },
  {
    id: "fade-white",
    category: "transition",
    segmentType: "transition",
    name: "Lóe Sáng Trắng",
    badge: "White",
    defaultDuration: 0.5,
    previewGradient: "linear-gradient(90deg, #2d323e, #f5f5f7, #2d323e)",
    defaultParams: { duration: 0.5 },
    paramSchema: [{ key: "duration", label: "Thời lượng (s)", type: "range", min: 0.2, max: 2.0, step: 0.1, unit: "s" }],
  },
  {
    id: "slide-left",
    category: "transition",
    segmentType: "transition",
    name: "Trượt Sang Trái",
    badge: "←Slide",
    defaultDuration: 0.5,
    previewGradient: "linear-gradient(90deg, #00b8b0, #16181f)",
    defaultParams: { duration: 0.5 },
    paramSchema: [{ key: "duration", label: "Thời lượng (s)", type: "range", min: 0.2, max: 2.0, step: 0.1, unit: "s" }],
  },
  {
    id: "slide-right",
    category: "transition",
    segmentType: "transition",
    name: "Trượt Sang Phải",
    badge: "Slide→",
    defaultDuration: 0.5,
    previewGradient: "linear-gradient(90deg, #16181f, #00b8b0)",
    defaultParams: { duration: 0.5 },
    paramSchema: [{ key: "duration", label: "Thời lượng (s)", type: "range", min: 0.2, max: 2.0, step: 0.1, unit: "s" }],
  },
  {
    id: "zoom-in",
    category: "transition",
    segmentType: "transition",
    name: "Phóng Vào Cảnh Mới",
    badge: "Zoom+",
    defaultDuration: 0.5,
    previewGradient: "radial-gradient(circle, #c9a96e, #12141a)",
    defaultParams: { duration: 0.5 },
    paramSchema: [{ key: "duration", label: "Thời lượng (s)", type: "range", min: 0.2, max: 2.0, step: 0.1, unit: "s" }],
  },
  {
    id: "blur-trans",
    category: "transition",
    segmentType: "transition",
    name: "Mờ Chuyển Cảnh",
    badge: "BlurX",
    defaultDuration: 0.6,
    previewGradient: "linear-gradient(135deg, #253445, #5e7a99)",
    defaultParams: { duration: 0.6 },
    paramSchema: [{ key: "duration", label: "Thời lượng (s)", type: "range", min: 0.2, max: 2.0, step: 0.1, unit: "s" }],
  },

  // ===========================
  // TEXT PRESETS (category: "text")
  // ===========================
  {
    id: "title-bold",
    category: "text",
    segmentType: "text",
    name: "Tiêu Đề Đậm Sang",
    badge: "Tiêu đề",
    defaultDuration: 4.0,
    previewGradient: "linear-gradient(135deg, #141418, #c9a96e)",
    defaultText: "TIÊU ĐỀ CHÍNH",
    defaultStyle: { fontSize: 54, fontWeight: 800, color: "#FFFFFF", strokeColor: "#000000", bgColor: "rgba(10,10,12,0.55)", letterSpacing: 1 },
    defaultTransform: { x: 50, y: 24, scale: 1, rotation: 0, opacity: 1 },
    defaultParams: {},
    paramSchema: [],
  },
  {
    id: "subtitle-clean",
    category: "text",
    segmentType: "text",
    name: "Chú Thích Gọn",
    badge: "Text",
    defaultDuration: 4.0,
    previewGradient: "linear-gradient(135deg, #1b1e24, #495264)",
    defaultText: "Nội dung chú thích",
    defaultStyle: { fontSize: 34, fontWeight: 600, color: "#F4EFE6", strokeColor: "#000000", bgColor: "rgba(0,0,0,0)", letterSpacing: 0 },
    defaultTransform: { x: 50, y: 74, scale: 1, rotation: 0, opacity: 1 },
    defaultParams: {},
    paramSchema: [],
  },
  {
    id: "badge-gold",
    category: "text",
    segmentType: "text",
    name: "Nhãn Vàng Luxury",
    badge: "Gold",
    defaultDuration: 5.0,
    previewGradient: "linear-gradient(135deg, #2a2114, #d4af37)",
    defaultText: "EXCLUSIVE • 4K",
    defaultStyle: { fontSize: 28, fontWeight: 700, color: "#0A0A0C", strokeColor: "transparent", bgColor: "#C9A96E", letterSpacing: 1.5, padding: "5px 14px", radius: "999px" },
    defaultTransform: { x: 18, y: 14, scale: 1, rotation: 0, opacity: 1 },
    defaultParams: {},
    paramSchema: [],
  },
  {
    id: "callout",
    category: "text",
    segmentType: "text",
    name: "Highlight Kêu Gọi",
    badge: "CTA",
    defaultDuration: 4.0,
    previewGradient: "linear-gradient(135deg, #113033, #00b8b0)",
    defaultText: "Đừng bỏ lỡ!",
    defaultStyle: { fontSize: 38, fontWeight: 700, color: "#00D2C8", strokeColor: "#041618", bgColor: "rgba(10,10,12,0.72)", letterSpacing: 0.5, padding: "6px 14px", radius: "8px" },
    defaultTransform: { x: 50, y: 50, scale: 1, rotation: 0, opacity: 1 },
    defaultParams: {},
    paramSchema: [],
  },

  // ===========================
  // BUILT-IN STICKERS (category: "sticker")
  // ===========================
  {
    id: "sticker-fire",
    category: "sticker",
    segmentType: "sticker",
    name: "Nhãn HOT 🔥",
    badge: "🔥",
    defaultDuration: 3.5,
    previewGradient: "linear-gradient(135deg, #2d1616, #d9534f)",
    defaultParams: { emoji: "🔥" },
    paramSchema: [],
  },
  {
    id: "sticker-star",
    category: "sticker",
    segmentType: "sticker",
    name: "Ngôi Sao ✨",
    badge: "✨",
    defaultDuration: 3.5,
    previewGradient: "linear-gradient(135deg, #292313, #c9a96e)",
    defaultParams: { emoji: "✨" },
    paramSchema: [],
  },
  {
    id: "sticker-arrow",
    category: "sticker",
    segmentType: "sticker",
    name: "Mũi Tên Chỉ ➔",
    badge: "➔",
    defaultDuration: 3.5,
    previewGradient: "linear-gradient(135deg, #152b2a, #00b8b0)",
    defaultParams: { emoji: "➔" },
    paramSchema: [],
  },
  {
    id: "sticker-target",
    category: "sticker",
    segmentType: "sticker",
    name: "Tâm Ngắm 🎯",
    badge: "🎯",
    defaultDuration: 3.5,
    previewGradient: "linear-gradient(135deg, #271923, #c94c7a)",
    defaultParams: { emoji: "🎯" },
    paramSchema: [],
  },
]);

export function getEffectDef(id) {
  return EFFECT_DEFINITIONS.find((d) => d.id === id) || null;
}

export function listEffectsByCategory(category) {
  return EFFECT_DEFINITIONS.filter((d) => d.category === category);
}

/**
 * Computes pure visual CSS/transform evaluation for an effect/filter/adjust segment at localSec.
 * Used by browser compositor.js and unit tests without any DOM dependency.
 */
export function evaluateEffectVisual(seg, localSec = 0) {
  const intensity = Math.max(0, Math.min(2, Number(seg?.intensity ?? 1)));
  const params = seg?.params || {};
  const defId = seg?.effectId || "";
  const out = {
    cssFilter: "",
    tintBg: "",
    vignetteAmount: 0,
    flashOpacity: 0,
    shakeX: 0,
    shakeY: 0,
    zoomScale: 1,
    rgbOffset: 0,
    mosaicSize: 0,
    blurRegion: null,
  };

  if (seg?.type === "filter") {
    const def = getEffectDef(defId);
    const rawFilter = params.cssFilter || def?.defaultParams?.cssFilter || "";
    const rawTint = params.tintColor || def?.defaultParams?.tintColor || "";
    out.cssFilter = intensity >= 0.05 ? rawFilter : "";
    if (rawTint && intensity > 0) {
      out.tintBg = rawTint;
    }
    return out;
  }

  if (seg?.type === "adjust") {
    const b = 1 + ((Number(params.brightness ?? 1) - 1) * intensity);
    const c = 1 + ((Number(params.contrast ?? 1) - 1) * intensity);
    const s = 1 + ((Number(params.saturation ?? 1) - 1) * intensity);
    const temp = Number(params.temperature ?? 0) * intensity;
    const filters = [
      `brightness(${b.toFixed(3)})`,
      `contrast(${c.toFixed(3)})`,
      `saturate(${s.toFixed(3)})`,
    ];
    if (Math.abs(temp) > 0.5) {
      if (temp > 0) {
        filters.push(`sepia(${Math.min(0.45, temp / 90).toFixed(3)})`);
      } else {
        filters.push(`hue-rotate(${Math.max(-25, temp * 0.5).toFixed(1)}deg)`);
      }
    }
    out.cssFilter = filters.join(" ");
    out.vignetteAmount = Math.max(0, Math.min(1, Number(params.vignette ?? 0) * intensity));
    return out;
  }

  // seg.type === "effect"
  switch (defId) {
    case "blur-region":
      out.blurRegion = {
        shape: params.shape || "rect",
        x_pct: Number(params.x_pct ?? 50),
        y_pct: Number(params.y_pct ?? 82),
        w_pct: Number(params.w_pct ?? 56),
        h_pct: Number(params.h_pct ?? 12),
        blur_strength: Math.max(0, Number(params.blur_strength ?? 18) * intensity),
        tint_opacity: Math.max(0, Math.min(1, Number(params.tint_opacity ?? 0.28) * intensity)),
        tint_color: params.tint_color || "#090a0f",
      };
      break;
    case "shake": {
      const amp = Number(params.amp ?? 8) * intensity;
      const spd = Number(params.speed ?? 12);
      out.shakeX = Math.sin(localSec * spd * Math.PI * 2) * amp;
      out.shakeY = Math.cos(localSec * (spd * 1.31) * Math.PI * 2) * (amp * 0.72);
      break;
    }
    case "zoom-pulse": {
      const amp = Number(params.scaleAmp ?? 0.1) * intensity;
      const freq = Number(params.freq ?? 1.8);
      out.zoomScale = 1 + ((Math.sin(localSec * freq * Math.PI * 2) * 0.5 + 0.5) * amp);
      break;
    }
    case "glitch": {
      const str = Number(params.strength ?? 0.7) * intensity;
      const spd = Number(params.speed ?? 10);
      const pulse = Math.sin(localSec * spd * Math.PI * 2);
      if (Math.abs(pulse) > 0.35) {
        out.shakeX = pulse * 6 * str;
        out.rgbOffset = Math.round(5 * str);
        out.cssFilter = `contrast(${(1 + 0.35 * str).toFixed(2)}) saturate(${(1 + 0.4 * str).toFixed(2)}) hue-rotate(${Math.round(pulse * 24 * str)}deg)`;
      }
      break;
    }
    case "rgb-split":
      out.rgbOffset = Math.round(Number(params.offset ?? 6) * intensity);
      break;
    case "flash-white": {
      const dur = Math.max(0.15, Number(seg.duration ?? 0.8));
      const p = Math.max(0, Math.min(1, localSec / dur));
      const peak = Math.sin(p * Math.PI);
      out.flashOpacity = Math.max(0, Math.min(1, Number(params.opacity ?? 0.85) * peak * intensity));
      break;
    }
    case "gaussian-blur": {
      const r = Math.max(0, Number(params.radius ?? 8) * intensity);
      out.cssFilter = `blur(${r.toFixed(1)}px)`;
      break;
    }
    case "vignette":
      out.vignetteAmount = Math.max(0, Math.min(1, Number(params.amount ?? 0.65) * intensity));
      break;
    case "bw-noir": {
      const c = 1 + ((Number(params.contrast ?? 1.35) - 1) * intensity);
      out.cssFilter = `grayscale(${Math.min(1, intensity).toFixed(2)}) contrast(${c.toFixed(2)})`;
      break;
    }
    case "mosaic":
      out.mosaicSize = Math.max(0, Number(params.size ?? 12) * intensity);
      break;
    case "light-leak": {
      const op = Math.max(0, Math.min(1, Number(params.opacity ?? 0.55) * intensity));
      const warm = Math.max(0, Math.min(1, Number(params.warmth ?? 0.8)));
      out.tintBg = `radial-gradient(circle at ${Math.round(25 + Math.sin(localSec * 1.3) * 18)}% 25%, rgba(${Math.round(255)}, ${Math.round(180 + warm * 40)}, ${Math.round(90 - warm * 30)}, ${op.toFixed(3)}), transparent 65%)`;
      break;
    }
    case "motion-ghost": {
      const tr = Number(params.trail ?? 0.6) * intensity;
      out.rgbOffset = Math.round(4 * tr);
      out.cssFilter = `brightness(${(1 + 0.08 * tr).toFixed(2)})`;
      break;
    }
    default:
      break;
  }
  return out;
}
