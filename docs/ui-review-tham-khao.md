# UI Review — CKH Studio (tài liệu tham khảo)

> **Trạng thái:** tài liệu tham khảo + đã **thử áp dụng Bước 1–2** (accent & độ tương phản) ngày 2026-12-01.
> **Ngày tạo:** 2026-12-01
> **Phạm vi:** giao diện chính của CKH Studio (Pipeline AI / Preview / Thuộc Tính / Timeline).
> **Nguồn:** ảnh chụp màn hình `image.png` (1913×1079) + đối chiếu trực tiếp source trong `ui/`.

---

## 1. Thông tin môi trường

| Mục | Giá trị |
|---|---|
| Ứng dụng | CKH Studio — AI Dubbing & Mini Video Editor |
| Công nghệ | Tauri 2 (Rust) + HTML/CSS/JS thuần (không framework) |
| Source | `D:\ai-dubbing-studio` |
| UI | `ui/index.html`, `ui/styles.css`, `ui/app.js`, `ui/src/**` |
| Design token | `ui/src/styles/tokens.css` |
| Bản đang chạy trên Desktop | `src-tauri\target\release\ai_dubbing_studio.exe` (**bản build release**) |
| Chạy bản dev | `npm run dev` trong `D:\ai-dubbing-studio` |

> ⚠️ Bản `.exe` trên Desktop là **release build**. Sửa CSS xong phải `npm run build` (hoặc chạy `npm run dev`) mới thấy thay đổi.

---

## 2. Kết luận nhanh

Giao diện **không hỏng bố cục** — nó đủ chức năng và có design token khá tốt. Cảm giác "hơi xấu" đến từ **5 nguyên nhân hệ thống**:

1. **Không có màu nhấn thật** (`--accent` đang là màu trắng) → mọi nút ngang hàng nhau, không có hành động chính.
2. **Chữ phụ quá tối + quá nhỏ** → panel phải trông "xám bẩn", khó đọc.
3. **Nhịp khoảng cách bị override chồng chéo** (6/7/8/10px lộn xộn) → vừa dày vừa rời rạc.
4. **Hardcode màu ghi đè token** → cùng loại ô nhập nhưng nền/viền/bo góc khác nhau.
5. **Preview nhồi nhiều lớp chữ** (nếu các lớp đó do app render) → vùng giữa rối nhất màn hình.

Thứ tự ưu tiên sửa: **1 → 2 → 3 → 4 → 5**.

---

## 3. Bảng chẩn đoán

| # | Vấn đề | Bằng chứng trong code | Ảnh hưởng |
|---|---|---|---|
| 1 | Không có màu nhấn thật | `tokens.css:17` → `--accent: #ffffff` | `Export`, `Dịch`, `Lưu`, `CapCut` cùng trắng/xám; không phân cấp |
| 2 | Chữ phụ tương phản thấp | `tokens.css:15` → `--text-muted: #6b6b76` trên `--bg-app: #09090c` ≈ **3.77:1** | Dưới chuẩn WCAG AA (4.5:1) cho chữ thường |
| 3 | Chữ phụ quá nhỏ | `styles.css:483` (10.5px), `:1952` (10px), `:1956` (11px) | 10px + xám mờ = gần như không đọc được |
| 4 | Spacing bị override 3 lần | `styles.css:469` (10/8) → `:1947` (8/6) → `:1994` (10/8); `:1945` gap 7px | Nhịp 6/7/8/10px lộn xộn, panel phải dày, panel trái trống |
| 5 | Hardcode ghi đè token | `styles.css:2003–2007` (nền/viền card), `:2018` (nền input) | Cùng "ô nhập" nhưng mỗi chỗ một kiểu |
| 6 | Nút "warn" trùng màu accent | `styles.css:177–185` dùng `--accent` (trắng) làm chữ | Nút cảnh báo không khác nút thường |
| 7 | Overlay trên preview quá nhiều lớp | Phụ thuộc nội dung video/subtitle (không phải CSS thuần) | Vùng giữa bị "mùn", khó tập trung |

---

## 4. Chi tiết từng vấn đề và cách sửa

### 4.1. Không có màu nhấn thật

**Hiện tại**

```css
/* ui/src/styles/tokens.css:17 */
--accent: #ffffff;
--accent-hover: #e4e4e7;
```

Vì "accent" = trắng, `btn-primary`, `btn-accent`, `btn-warn` đều ra màu trắng. Trong ảnh, `Export` và `CapCut` trông y hệt nhau về độ quan trọng.

**Đề xuất** — chọn **một** màu nhấn và dùng nhất quán:

| Lựa chọn | Màu | Ghi chú |
|---|---|---|
| Amber (khớp playhead hiện có) | `#f59e0b` | Đã dùng cho playhead/timeline → đồng bộ |
| Indigo (đã có token `--indigo-glow`) | `#6366f1` | Hợp phong cách "liquid glass" |

```css
/* Ví dụ phương án Amber — tokens.css */
--accent:        #f59e0b;
--accent-hover:  #fbbf24;
--accent-soft:   rgba(245, 158, 11, 0.14);
--accent-text:   #09090c;   /* chữ trên nền accent */
```

Quy tắc:
- **Chỉ 1 nút chính / màn hình** dùng nền accent (`Export`, `Dịch`).
- Nút phụ: viền + nền trong suốt (`.btn-secondary`).
- Nút nguy hiểm: `--danger`, không dùng accent.

> Độ tương phản `#f59e0b` với chữ `#09090c` ≈ **9.3:1** → đạt AA/AAA.

### 4.2. Chữ phụ quá tối + quá nhỏ

**Hiện tại**

- `--text-muted: #6b6b76` trên nền `#09090c` ≈ **3.77:1**.
- Dùng cho label ở 10–11px → dưới ngưỡng đọc thoải mái.

**Đề xuất**

```css
--text-secondary: #a1a1aa;  /* ~8.6:1 — giữ nguyên nếu đang tốt */
--text-muted:     #8b8b96;  /* ~5.4:1 — đủ AA cho chữ thường */
```

| Cặp màu | Tỷ lệ | Kết luận |
|---|---|---|
| `#6b6b76` trên `#09090c` | ~3.77:1 | ✗ dưới AA |
| `#8b8b96` trên `#09090c` | ~5.4:1 | ✓ AA |
| `#a1a1aa` trên `#09090c` | ~8.6:1 | ✓ AAA |
| `#f59e0b` trên `#09090c` | ~9.3:1 | ✓ AAA |

Kèm theo:
- Label/tiêu đề section tối thiểu **11.5–12px**, không xuống 10px.
- Placeholder dùng `--text-secondary`, không dùng `--text-muted`.
- Chữ số trên slider (`X 50.0%`, `Opacity 92%`) nên cùng màu `--text-primary`.

### 4.3. Nhịp khoảng cách không nhất quán

**Hiện tại** — cùng selector, 3 định nghĩa:

```css
/* styles.css:469 */
.inspector-section { padding: 10px 12px; gap: 8px; }

/* styles.css:1947 (override) */
.right-inspector .inspector-section { padding: 8px 10px; gap: 6px; }

/* styles.css:1994 (override tiếp) */
.tab-panel { padding: 10px 12px; gap: 8px; }

/* styles.css:1945 */
.right-inspector .tab-panel { padding: 8px 12px; gap: 7px; }
```

**Đề xuất** — chốt một thang 4px và gom override về một chỗ:

```css
:root {
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 24px;
}

.inspector-section {
  padding: var(--space-2) var(--space-3);
  gap: var(--space-2);
}
```

Nguyên tắc:
- Khoảng cách giữa các nhóm > khoảng cách trong nhóm.
- Panel phải: `8px` giữa hàng, `12px` giữa section.
- Bên trái: lấp ô trống "Nâng cao" hoặc thu gọn chiều cao để cân bằng với panel phải.

### 4.4. Hardcode màu ghi đè token

**Hiện tại**

- `styles.css` có **34 mã hex + 80 giá trị rgba viết tay**.
- `styles.css:2003` ghi đè nền card bằng `rgba(24,24,30,0.56)`, trong khi `tokens.css:5` đã có `--bg-elevated`.
- `styles.css:2018` đặt nền input `rgba(10,10,14,0.78)`, lệch với `--bg-input`.

Hệ quả: ô `Phông` (swatch trắng), `Chữ` (đen), `Viên` (đen) nằm cạnh nhau nhưng khác "chất liệu" → cảm giác dở dang.

**Đề xuất**

1. Thay mọi hardcode trong khối input/glass card bằng token.
2. Tạo class dùng chung cho swatch:

```css
.swatch {
  width: 100%;
  height: 28px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  padding: 0 8px;
  background: var(--bg-input);
  display: flex;
  align-items: center;
  gap: 8px;
}
.swatch-chip {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  border: 1px solid rgba(255,255,255,0.25);
}
```

3. Trong inspector, label/control căn cột cố định:

```css
.inspector-row {
  display: grid;
  grid-template-columns: 96px 1fr;
  align-items: center;
  gap: var(--space-2);
}
```

### 4.5. Nút "warn" trùng màu accent

`styles.css:177`:

```css
.btn-warn {
  border-color: var(--border-strong);
  color: var(--accent);   /* trắng → không còn là cảnh báo */
}
```

Sửa thành:

```css
.btn-warn {
  color: var(--amber-accent);
  border-color: rgba(245, 158, 11, 0.45);
}
```

### 4.6. Preview quá nhiều lớp chữ

> Phần này phụ thuộc việc các lớp chữ trong video là **burn-in** (nằm sẵn trong file video) hay **do app render**. Nếu là burn-in thì app không sửa được; nếu do app render (subtitle/text layer) thì áp dụng các quy tắc sau.

Quy tắc đề xuất cho layer chữ trên preview:
- Tối đa **2 lớp** hiển thị đồng thời ở vùng giữa.
- Caption luôn có **nền bán trong suốt + padding**, không dùng khung viền đứt nét.
- Không đặt chữ tối trên nền tối; nếu cần thì thêm **stroke/shadow**.
- Thanh điều khiển (transport) tách khỏi vùng chữ: thêm gradient đen mờ phía dưới.

```css
.preview-caption {
  background: rgba(0, 0, 0, 0.62);
  backdrop-filter: blur(6px);
  border: 1px solid rgba(255,255,255,0.12);
  border-radius: 6px;
  padding: 4px 10px;
  color: #fff;
  text-shadow: 0 1px 2px rgba(0,0,0,0.9);
}
```

---

## 5. Thứ tự thực hiện đề xuất

| Bước | Việc | File | Mức rủi ro |
|---|---|---|---|
| 1 | Đổi `--accent` sang màu thật + sửa `.btn-warn` | `tokens.css`, `styles.css:177` | Thấp |
| 2 | Nâng `--text-muted`, tăng size label | `tokens.css`, `styles.css:483/1952/1956` | Thấp |
| 3 | Gộp override spacing về thang 4/8/12 | `styles.css:469/1945/1947/1994` | Thấp |
| 4 | Token hóa input/swatch/card | `styles.css:2003–2018` | Trung bình |
| 5 | Chuẩn hóa panel Thuộc Tính (grid row) | `index.html`, `styles.css` | Trung bình |
| 6 | Quy tắc caption preview | `styles.css`, `app.js` | Trung bình |

---

## 6. Checklist kiểm thử sau khi sửa

- [ ] Độ tương phản chữ ≥ 4.5:1 (dùng DevTools Accessibility hoặc WebAIM Contrast Checker).
- [ ] Chỉ **một** nút chính nổi bật trên mỗi màn hình.
- [ ] Không còn hex/rgba viết tay trong khối input/card (grep `#[0-9a-f]{3,8}` và `rgba(`).
- [ ] Resize cửa sổ ở 1280 / 1440 / 1920 px: không cắt chữ, không tràn nút.
- [ ] Zoom 125% / 150% (Windows scaling): label không chồng.
- [ ] Bật/tắt từng tab: panel phải không nhảy layout.
- [ ] Chạy `npm run dev`, kiểm tra console không lỗi CSS.
- [ ] Build lại release nếu muốn xem trên `.exe` Desktop.

---

## 7. Ghi chú về độ tin cậy của phân tích

- Ảnh được đọc bằng **model vision miễn phí** (Nemotron 3.5 Super VL) vì model chat hiện tại chỉ nhận văn bản.
- Model vision **đọc sai một số nhãn tiếng Việt/Trung** (ví dụ "Thuộc Tính" → "Thức Tính"). Vì vậy:
  - Các nhận xét **bố cục / màu / khoảng cách**: độ tin cậy khá.
  - Các **nhãn chữ cụ thể**: đã đối chiếu lại với `index.html`, không dùng nguyên văn từ model.
- Các con số tương phản được tính theo công thức WCAG 2.1 (sRGB).

---

## 8. Lệnh tham khảo

```bash
cd D:\ai-dubbing-studio

# chạy bản dev (thấy thay đổi UI ngay)
npm run dev

# build bản release
npm run build
```

---

## 9. Nhật ký áp dụng thử (2026-12-01)

Đã thử áp dụng **Bước 1 + 2** trong mục 5 (thay đổi nhỏ, dễ revert bằng `git checkout`).

### File đã sửa

| File | Thay đổi |
|---|---|
| `ui/src/styles/tokens.css` | `--accent` trắng → amber `#f59e0b`; `--accent-hover` `#fbbf24`; `--accent-soft` amber 14%; thêm `--accent-contrast: #09090c`; `--text-muted` `#6b6b76` → `#8b8b96` |
| `ui/styles.css` | `.brand-monogram` chữ trắng → `--accent-contrast`; `.btn-primary/.btn-accent` bỏ hardcode trắng → dùng token; `.btn-warn` viền amber; label `11px → 11.5px`; section title `10.5px → 11px`; right-inspector title `10px → 11px`; `.small-muted` `11px → 11.5px` |

### Kết quả đo được

| Mục | Trước | Sau |
|---|---|---|
| `--accent` | `#ffffff` | `#f59e0b` |
| `--text-muted` trên nền `#09090c` | ~3.77:1 | ~5.9:1 |
| Label panel phải | 11px | 11.5px |
| Tiêu đề section | 10–10.5px | 11px |
| Nút chính (`Export`, `Bóc Sub`, `Dịch`) | trắng | amber, chữ tối |

### Cách xem

- Bản dev: `npm run dev` (biên dịch Rust lần đầu có thể mất vài phút).
- Bản release: `npm run build` rồi chạy lại `.exe`.
- Có thể xem trước tĩnh bằng cách mở `ui/index.html` trong trình duyệt (một số chức năng Tauri sẽ không chạy, chỉ để xem màu/chữ).

### Revert

```bash
cd D:\ai-dubbing-studio
git checkout -- ui/src/styles/tokens.css ui/styles.css
```

> Các bước 3–6 (spacing, token hóa input, panel phải, caption preview) **chưa làm**.

---

## 10. Liquid Glass v2 — bản thay thế (2026-12-01)

Bản amber ở mục 9 đã được thay bằng giao diện **kính thuỷ tinh đơn sắc** theo yêu cầu: bỏ cam, bỏ chữ xanh, accent tối hơn, ánh sáng logo xuyên qua panel.

### Thay đổi chính

| Hạng mục | Giá trị |
|---|---|
| Accent (nền nút chính) | `#26354e` (navy tối), hover `#324660`, chữ trắng |
| Text | toàn bộ trắng/xám trung tính, không còn chữ xanh/teal |
| Khung kính | `.topbar`, `.dock-tabset` có `backdrop-filter: blur(36px) saturate(135%)` |
| Ánh sáng nền | `body::before` — 4 lớp radial gradient tím vũ trụ rất nhẹ trên nền đen |
| Tia sáng logo | quầng sáng đặt **phía sau** kính (`body::before`), panel trong suốt hứng sáng; không phủ lớp sáng lên trên |
| Logo | logo tuỳ chỉnh (chữ C + play, gradient indigo→sky), kính indigo, quầng tím `0 0 20px` — giữ ánh màu gốc, không dùng trắng |
| Preview | `.dock-tabset:has(#panel-root-preview)` đục gần 100%, `backdrop-filter: none` → **không nhận ánh sáng** từ nền |
| Chỉ báo | tab active, playhead, checkbox, slider thumb đều **trắng** |
| Nút / input / card | nền `rgba(255,255,255,0.05–0.07)`, viền trắng mờ, highlight 1px phía trên |
| 5 tab (Sub/Dịch/Giọng/Sửa/Xuất) | segmented control kính kiểu iOS: khay bo 16px, mỗi tab là viên 12px, icon đổi từ **ô vuông → hình tròn**; **viên kính trượt** (`.tab-indicator`) chạy theo tab active bằng JS |
| Checkbox | bỏ ô vuông native → **hình tròn** kiểu iOS, khi chọn nền trắng + dấu tick tối, có quầng sáng |
| Ánh sáng | nền **đen sâu** `#06060a → #030305`; chỉ còn quầng tím vũ trụ rất nhẹ (alpha 0.035–0.055), `saturate(135%)` để không ám màu |
| Đèn theo con trỏ | `.cursor-glow` 820px trượt bằng `translate3d` sau lớp kính, alpha 0.085 → nền sáng nhẹ quanh chuột; preview đục nên không bị ảnh hưởng |
| Giảm nhiễu (mục 16) | nút phụ/chip bỏ viền, inspector bỏ khung card (chỉ còn đường phân cách), icon 5 tab bỏ vòng tròn, ô nhập & bảng dùng viền mảnh hơn, slider thumb 10px |
| Font | **Source Sans 3** (Adobe Open Font — cùng họ thiết kế với Adobe Clean của After Effects), bundle offline tại `ui/assets/fonts` + `src/styles/fonts.css` |

### Vị trí code

- Toàn bộ theme nằm ở **cuối `ui/styles.css`**, block `LIQUID GLASS v2`. Xoá block này là quay lại giao diện cũ (không ảnh hưởng JS).
- Token màu ở `ui/src/styles/tokens.css`.
- Đã kiểm tra: không còn `#f59e0b` trong `styles.css`; quét DOM thấy **0 phần tử chữ màu xanh/teal**.

> Nếu muốn hiệu ứng khúc xạ thật như iOS 26, có thể thêm SVG `feTurbulence` + `feDisplacementMap` và đặt `backdrop-filter: url(#liquid)`. Cách này nặng hơn và có thể giật trên máy yếu — chưa bật mặc định.

---

*Tài liệu này chỉ để tham khảo. Khi muốn áp dụng, nên làm từng bước 1 → 6 và kiểm tra checklist mục 6 sau mỗi bước.*
