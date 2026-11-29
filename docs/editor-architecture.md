# Kiến Trúc Chỉnh Sửa Video Đa Lớp (Layered NLE Engine) — AI Dubbing Studio

> **Phạm vi tài liệu:** Tài liệu thiết kế kỹ thuật (Bước 1 / Lộ trình 8 bước) nhằm nâng cấp trình dựng video của **AI Dubbing Studio — CapCut NLE Edition** lên cơ chế đa layer chuẩn CapCut Desktop, đảm bảo tương thích ngược 100% với pipeline **Whisper · Dịch AI · OmniVoice FP16 · HDemucs · Hardsub ASS · Logo · Blur che**.

---

## 1. Tổng Quan & Nghiên Cứu Mã Nguồn Mở (Đã Kiểm Chứng Giấy Phép)

| Dự án | Kiến trúc & Điểm học hỏi cốt lõi | Giấy phép kiểm chứng | Cách áp dụng (Viết mới sạch bản quyền) |
|---|---|---|---|
| **Omniclip** (`omni-media/omniclip`) | Kiến trúc local-first tách web components; sử dụng **WebCodecs API** giải mã & dựng từng frame tới 4K với `fps` linh hoạt (10–120fps). | **MIT** | Thiết kế pool giải mã frame (`VideoDecoder` / `<video>`) & mã hóa `VideoEncoder` bằng GPU ngay trong WebView2. |
| **Diffusion Studio Core** (`diffusionstudio/core`) | Phân cấp `Composition → Layer/Track → Clip` (`VideoClip`, `ImageClip`, `TextClip`); loại bỏ `ffmpeg.wasm` nặng, render bằng Canvas/WebGL + keyframe. | **MPL-2.0** | Học mô hình cây phân cấp `Timeline → Track (zIndex) → Segment` tách rời hoàn toàn khỏi DOM. *(Không nhúng trực tiếp package MPL-2.0 để codebase thuần MIT/nội bộ).* |
| **react-timeline-editor** (`xzdarcy/react-timeline-editor`) | Tách rời engine toán học timeline (quy đổi thời gian ↔ pixel, vạch nam châm snapping, blade tool, kéo sắp xếp hàng) khỏi UI. | **MIT** | Xây dựng tầng headless timeline math + render track/clip trên HTML5 Canvas 60fps thay vì lệ thuộc React. |
| **Etro** (`etro-js/etro`) | Phân cấp framework-agnostic `Movie → Layer → Effect`, dùng GLSL fragment shader chuẩn hóa và thuộc tính biến thiên theo thời gian `t`. | **Apache-2.0** *(không phải GPL)* | Thiết kế chuẩn plugin `EffectDefinition` (`params`, `glsl`, `thumbnail`) và bộ nội suy keyframe độc lập UI. |
| **Kdenlive / Shotcut** (`MLT Framework`) | Mô hình `Producer → Playlist → Tractor → Filter`; thứ tự track trong `Tractor` quyết định thứ tự compositing; `Filter` gắn theo track hoặc clip. | **GPLv3** *(Chỉ học ý tưởng)* | Áp dụng cơ chế `applyTo: "below" \| "main" \| "segment:<id>"` và `clipEffects[]`. Tuyệt đối không sao chép mã. |
| **OpenShot** (`libopenshot`) | Đánh số `layer` (`zIndex`), làm tròn mốc thời gian theo frame `round(t * fps)`, nội suy keyframe (Linear, Bezier/Ease, Hold). | **LGPLv3** *(Chỉ học ý tưởng)* | Chuẩn hóa snap theo frame ngay từ model dữ liệu và bộ hàm easing chuẩn. Tuyệt đối không sao chép mã. |
| **Olive Video Editor** | Đồ thị compositing trên GPU sử dụng cặp **Ping-Pong Framebuffer Objects (`FBO_A` ↔ `FBO_B`)** và tạo **Proxy 720p** chạy nền. | **GPLv3** *(Chỉ học ý tưởng)* | Áp dụng kỹ thuật Ping-Pong FBO trên **WebGL2** để chồng N hiệu ứng không tạo pass dư; dùng FFmpeg backend sinh proxy 720p. |
| **LosslessCut** | Dùng FFmpeg native đọc metadata, tách luồng và ghép container siêu nhanh mà không tái mã hóa vô ích (`-c:v copy`). | **GPLv3** *(Chỉ học ý tưởng)* | Dùng FFmpeg trong Rust backend để trích xuất waveform, filmstrip thumbnail và mux luồng `.h264` + audio ra `.mp4` với `-c:v copy`. |

> **Cam kết bản quyền:** Không sao chép bất kỳ dòng mã nguồn nào từ dự án GPL/LGPL, không sử dụng **Remotion** (điều khoản thương mại riêng). Toàn bộ lõi NLE được thiết kế và cài đặt mới trực tiếp cho **AI Dubbing Studio**.

---

## 2. Đề Xuất Thư Viện & Công Nghệ (Zero-Bloat, Tương Thích Tauri v2)

| Thành phần | Công nghệ lựa chọn | Lý do |
|---|---|---|
| **Module Frontend** | **Vanilla ES Modules (`ui/src/editor/...`)** | Không cần cài React/Vue/bundler phức tạp; khớp trực tiếp với hệ thống `Dockable Workspace` đã hoàn thành ở Giai đoạn 1. |
| **Timeline Render** | **HTML5 2D Canvas (`devicePixelRatio`) + Virtualization** | Vẽ ruler `mm:ss:ff`, waveform, filmstrip thumbnail, đường keyframe ◆ và vạch snap vàng với **60fps** kể cả khi đạt **≥ 20 layer & ≥ 500 segment**. Cột header bên trái giữ bằng DOM đồng bộ `scrollTop` để hỗ trợ double-click đổi tên, nút khóa 🔒 / ẩn 👁 / tắt tiếng 🔊 và kéo thả đổi thứ tự track. |
| **Video Compositor** | **WebGL2 Ping-Pong FBO (`RGBA8`)** + Offscreen 2D Canvas | Hợp nhất N lớp video/ảnh/chữ/sticker/blur/LUT/shader trực tiếp trên GPU; chỉ tái vẽ 2D Canvas cho `Text` / `Subtitle` khi nội dung chữ hoặc kích thước thay đổi (`gl.texSubImage2D`). |
| **Icon & Theme** | **Lucide Inline SVG (`16px`, `stroke: 1.5`, MIT)** + **Luxury Minimal CSS Tokens** | Đồng bộ thẩm mỹ đen tối giản `#0A0A0A` & Champagne Gold `#C9A96E` ở Giai đoạn 2. |
| **Audio & Hậu cần** | **Web Audio API** (Preview) + **Rust / FFmpeg Native** (Waveform, Thumbnail, Proxy 720p, Mux `.mp4`) | Tái sử dụng binary FFmpeg đã đóng gói sẵn; xử lý `amix` + `atempo` + ducking chính xác bên backend. |

---

## 3. Kiến Trúc Mô Hình Layer Giống CapCut (`ui/src/editor/model.js`)

### 3.1 Cấu trúc dữ liệu nguồn sự thật duy nhất (`version: 2`)

```text
Project {
  version: 2,
  id, name,
  timeline: {
    fps: 30,                  // Mặc định đọc từ ffprobe hoặc 30/60fps
    width: 1920,
    height: 1080,
    duration: number,
    mainTrackMagnet: true,    // Nam châm hít liền các clip trên MAIN TRACK
    linkageEnabled: true,     // Segment lớp trên đi theo clip MAIN bên dưới
    autoNewLayerPerEffect: true, // Mặc định BẬT: thêm hiệu ứng = thêm layer mới
    useProxy: false,
    inPoint: null | number,
    outPoint: null | number,
    markers: [{ id, time, color, note }],
    tracks: Track[]           // Sắp xếp chuẩn xác theo zIndex tăng dần (hoặc lưu explicit zIndex)
  }
}
```

#### Cấu trúc `Track` & `Segment`
* **`Track` (`= Layer`):**
  * `id`, `kind`: `"main" | "video" | "text" | "sticker" | "effect" | "filter" | "adjust" | "subtitle" | "voice" | "audio"`
  * `name`, `zIndex` (lớp vẽ: số lớn nằm trên), `locked`, `hidden`, `muted`, `collapsed`, `height` (px), `segments: Segment[]`.
* **`Segment` Media / Visual (`video | image | audio | text | sticker | subtitle`):**
  * `id`, `type`, `start`, `inPoint`, `outPoint`, `speed` (`0.1`–`10`), `reverse`, `speedCurve?` (`points[]`), `volume`, `fadeIn`, `fadeOut`
  * `transform: { x, y, scale, rotation, opacity, flipH, flipV, crop: { left, top, right, bottom, ratio } }`
  * `blendMode: "normal" | "screen" | "multiply"`
  * `keyframes: { [prop]: Keyframe[] }` (`linear | easeIn | easeOut | easeInOut | hold`)
  * `clipEffects: ClipEffectInstance[]` (gắn trực tiếp khi giữ `Alt` + thả hiệu ứng lên clip, hiện badge `fx`)
  * `transitionOut?: { id, duration, params }` (nằm tại điểm nối với clip liền sau, không sinh layer)
  * `linkedGroupId?`, `linkedMainSegmentId?`, `text?`, `style?`, `sourceId?`, `sourcePath?`
* **`Segment` Hiệu ứng / Bộ lọc / Điều chỉnh (`effect | filter | adjust`):**
  * `id`, `type`, `start`, `duration` (đều snap về `round(t * fps) / fps`)
  * `effectId`, `params: { ... }`, `intensity` (`0`–`100`), `keyframes: { [paramKey]: Keyframe[] }`
  * `applyTo: "below" | "main" | "segment:<id>"`

### 3.2 Trật tự phân tầng Layer từ TRÊN xuống DƯỚI (Hiển thị Timeline)

```text
▲  [ Effect / Filter / Adjust ]   ← zIndex cao nhất (tác động lên các lớp nằm dưới theo applyTo)
│  [ Subtitle / Phụ đề ]          ← Phụ đề tiếng Việt (luôn sắc nét phía trên hình nếu ở đỉnh)
│  [ Text / Sticker / Banner ]    ← Chữ trang trí, Logo, Ảnh Banner che sub gốc
│  [ Video Overlay (PIP) ]        ← Lớp phủ video/ảnh phụ
━  [ MAIN TRACK (kind = "main") ] ← Track nền cố định của hình ảnh, bật Magnetic Ripple (zIndex = 0)
│  [ Voice / OmniVoice ]          ← Giọng đọc AI đã render & khớp timeline
▼  [ Audio / No-Vocals / BGM ]    ← Âm thanh gốc đã tách giọng, nhạc nền, SFX (không tham gia WebGL)
```

* Trong nhóm **Track hình ảnh** (`zIndex >= 0`), người dùng được phép kéo header hoặc segment tự do (kể cả đưa `text` xuống dưới `video` PIP để video che chữ); riêng **`main`** luôn neo ở vị trí nền dưới cùng phần hình (trừ khi bật *"Bỏ khóa track chính"* trong cài đặt).

### 3.3 Quy tắc `"Thêm Hiệu Ứng = Thêm Layer"` & Tự động dọn Track
1. Khi bấm `+` trên thẻ hiệu ứng / filter / adjust / văn bản / sticker (hoặc kéo thả vào vùng trống):
   * Tính `start = snapToFrame(playheadSec, fps)`.
   * Thời lượng mặc định: `3.0s` (nếu là hiệu ứng/filter/adjust và đang chọn 1 clip trên `main` track thì có thể lấy theo thời lượng clip đó hoặc `3.0s`); media lấy độ dài gốc file.
   * Nếu `autoNewLayerPerEffect === true` *(mặc định BẬT)*: **tự động chèn 1 `Track` mới** ngay trên track cao nhất cùng nhóm loại (`visual zIndex`) và đặt `Segment` mới vào đó.
   * Nếu `autoNewLayerPerEffect === false`: tìm track cùng loại gần nhất từ dưới lên mà `[start, start + duration]` không giao với bất kỳ segment nào; chỉ tạo track mới nếu bị chồng thời gian.
2. **Tự động chọn & mở Inspector:** `Segment` mới tạo được chọn ngay và panel `Thuộc Tính (Inspector)` chuyển thẳng sang tab tham số tương ứng.
3. **Auto-prune track rỗng:** Khi xóa segment hoặc di chuyển toàn bộ segment ra khỏi một track (`track.kind !== "main"` và `track.segments.length === 0`), track đó tự động biến mất.
4. **Một bước Undo:** Toàn bộ việc sinh track + chèn segment + dọn track rỗng được gói gọn trong **1 entry Undo**.

### 3.4 Cơ chế Compositor WebGL2 & Phạm Vi `applyTo`
Tại mỗi frame $t$:
1. Duyệt **MAIN TRACK** → vẽ segment đang active (kèm transition nếu đang ở vùng giao 2 clip + `clipEffects` của chính clip đó) vào **`FBO_Main`**, đồng thời blit sang **`FBO_Accum`**.
2. Duyệt từng track hình ảnh phía trên theo chiều `zIndex` tăng dần:
   * Nếu track là `video` / `sticker` / `text` / `subtitle`: áp `clipEffects` của segment (nếu có) và lọc các segment `effect` khác có `applyTo === "segment:" + seg.id` trực tiếp lên texture nguồn của segment đó → vẽ qua shader Transform/Opacity/BlendMode lên **`FBO_Accum`**.
   * Nếu track là `effect` / `filter` / `adjust` và segment đang active tại $t$:
     * `applyTo === "below"`: đọc **`FBO_Accum`** qua GLSL shader của hiệu ứng (nội suy tham số keyframe tại $t$) → xuất sang `FBO_Swap` → đổi con trỏ `FBO_Accum ↔ FBO_Swap` (Ping-Pong, **0 cấp phát bộ nhớ thêm**).
     * `applyTo === "main"`: áp shader lên kết quả riêng của `MAIN TRACK` (`FBO_Main`) và re-composite phần lớp trên (khi có ít nhất 1 `applyTo: "main"` đang active, compositor chạy nhánh tách **`FBO_Main` sạch → áp effect `main` → vẽ PIP/Text phía trên**).
     * `applyTo === "segment:<id>"`: bỏ qua ở bước global vì đã được xử lý cục bộ ngay lúc vẽ segment `<id>`.

---

## 4. Lựa Chọn Kiến Trúc Export: **Hướng (A) — Shared WebGL2 GPU Shader + WebCodecs NVENC + FFmpeg Audio Mux**

### So sánh Hướng (A) vs Hướng (B)

| Tiêu chí | Hướng (A): WebGL2 Shader + WebCodecs + FFmpeg Mux **(ĐƯỢC CHỌN)** | Hướng (B): Dịch sang FFmpeg `filter_complex` hoàn toàn |
|---|---|---|
| **Độ khớp Preview ↔ Export** | **Tuyệt đối 100% (Pixel-identical):** Dùng đúng cùng code GLSL shader, keyframe easing, `applyTo`, `.cube` LUT và vẽ chữ. | **Dễ sai lệch:** Nhiều shader (Glitch, RGB Split, Shake phức tạp, Feather blur, easing Bezier) khó viết 1:1 bằng biểu thức FFmpeg `geq`/`crop`. |
| **Bảo trì Plugin Hiệu Ứng** | Thêm 1 hiệu ứng chỉ cần viết **1 GLSL fragment shader**, tự chạy cả Preview lẫn Export. | Phải viết song song 2 bản (GLSL + chuỗi FFmpeg filter phức tạp). |
| **Áp lực VRAM 4GB (RTX 2050)** | **Thấp (~20–40MB GPU cho FBO 1080p)**; tách biệt hoàn toàn thời điểm chạy với Whisper/OmniVoice (có nút Xả VRAM). | `filter_complex` dài hàng chục layer dễ tràn RAM/timeout hoặc fail parser CLI khi ≥ 20 layer. |
| **Tốc độ Export** | Rất nhanh nhờ `WebCodecs VideoEncoder` (`hardwareAcceleration: "prefer-hardware"` → NVENC GPU) + FFmpeg mux audio `-c:v copy`. | Nhanh nếu filter đơn giản, nhưng chậm nghẽn CPU khi có `geq` hoặc `ass` nhiều lớp. |

### Luồng thực thi chi tiết của Hướng (A)
1. **Giai đoạn chuẩn bị (`ExportController`):**
   * Giải phóng model AI nếu cần qua command `release_vram` sẵn có.
   * Tạo chuỗi frame $f = 0 \dots N-1$ theo `fps` và vùng `inPoint..outPoint` (hoặc toàn timeline).
2. **Decode chính xác frame + Render WebGL2:**
   * Đọc frame của từng nguồn video tại mốc $t_{src}$ (hỗ trợ tốc độ `speed`, `speedCurve`, `reverse`) thông qua `VideoFrameExtractor` (ưu tiên `WebCodecs VideoDecoder` hoặc exact seek queue cho MP4/MOV/MKV).
   * Gọi chính hàm `compositor.renderFrameAt(project, t, targetFBO)` để xuất khung hình hoàn chỉnh kích thước Export (720p / 1080p / 4K).
3. **Mã hóa H.264/HEVC siêu nhẹ không cần muxer JS nặng:**
   * Đưa `new VideoFrame(glCanvas, { timestamp })` vào `VideoEncoder` cấu hình `{ codec: "avc1.640028", bitrate, framerate: fps, hardwareAcceleration: "prefer-hardware", avc: { format: "annexb" } }`.
   * Truyền các chunk `.h264` Annex-B sang Rust theo batch ghi xuống file tạm `export_video_stream.h264` *(nếu máy không hỗ trợ WebCodecs encode phần cứng, tự động chuyển sang pipe frame RGBA/NV12 sang `ffmpeg -c:v h264_nvenc / libx264`)*.
4. **Mix Âm Thanh & Đóng Gói MP4 ở Backend Rust (`ffmpeg_editor.rs`):**
   * Rust tổng hợp audio từ các track `main` (nếu bật audio gốc), `voice` (`timeline_dub.wav` hoặc từng câu), và `audio` (`no_vocals`, BGM, SFX) kèm `volume`, `fadeIn`, `fadeOut`, `atempo`, và tùy chọn **Audio Ducking**.
   * Lệnh FFmpeg cuối cùng ghép **`-i export_video_stream.h264 -c:v copy`** với luồng audio đã mix ra file `.mp4` (có `-movflags +faststart`, báo tiến độ thực qua Tauri `dub://progress` và hỗ trợ **Hủy Export** ngay lập tức).

---

## 5. Chiến Lược Tương Thích Ngược & Bảo Toàn Tính Năng Hiện Có

### 5.1 Tích hợp Panel Thư Viện Tài Nguyên (`assets`)
* Trên nền tảng **Workspace Dockable** đã xây ở Giai đoạn 1, hệ thống giữ nguyên hoàn toàn 4 khu chức năng của panel `pipeline` (**1. Whisper · 2. Dịch AI · 3. Voice · 4. Sửa Câu**) và bổ sung **Panel `assets` (`Thư Viện Tài Nguyên`)** chứa 8 tab: `Media · Âm thanh · Văn bản · Nhãn dán · Hiệu ứng · Chuyển cảnh · Bộ lọc · Điều chỉnh`.
* *(Điểm cần xác nhận từ bạn: đặt `assets` thành 1 panel dockable riêng hoặc mở mặc định thành tab chung với `pipeline` để không làm chật màn hình `1440×900`.)*

### 5.2 Di chuyển dữ liệu dự án cũ (`migrateLegacyProjectToLayered`)
Khi mở bất kỳ dự án v1 (`meta.json` + `autosave_segments.json` + `dubstudio_editor_prefs`), hàm migrate tự động ánh xạ sang `Project (version: 2)` mà **không xóa dữ liệu v1 trên đĩa**:

| Dữ liệu v1 hiện có | Ánh xạ sang Layer v2 mới |
|---|---|
| `meta.video_clips[]` / `meta.video_path` | **`MAIN TRACK` (`kind: "main"`, `zIndex: 0`)** với từng clip giữ nguyên `trim_start`, `trim_end`. |
| `segments[]` (`!hide_sub`) + `HardsubStyle` | **Track `Phụ đề` (`kind: "subtitle"`)** giữ nguyên `id`, `start_sec`, `end_sec`, `original_text`, `translated_text`. |
| `HardsubStyle.bg_mode === "image"` + `bg_image_path` | **Track `Banner Phụ Đề` (`kind: "sticker"`)** nằm ngay dưới Track `Phụ đề`. |
| `segments[]` (`!hide_voice`) + `wav_path` | **Track `OmniVoice` (`kind: "voice"`)** đồng bộ theo cặp `linkedGroupId` hoặc độc lập nếu đã tách liên kết (`hide_voice` / `hide_sub`). |
| `meta.blur_shapes[]` | Mỗi phần tử trong `blur_shapes[]` trở thành **1 layer `effect` riêng (`effectId: "blur-region"`)** giữ nguyên shape (`rect`, `rounded`, `ellipse`, `feather`), `blur_strength`, `tint_opacity`, tọa độ `%` và `start_sec / end_sec`. |
| `logo` (nếu bật) | **Track `Logo` (`kind: "sticker"`)** giữ nguyên tỷ lệ, vị trí, opacity, thời gian hiện. |
| `meta.no_vocals_path` + `meta.extra_audios[]` | Các **Track `Audio` (`kind: "audio"`)** giữ nguyên volume, loop, start. |

### 5.3 Cầu nối hai chiều cho AI Dubbing (`syncLayeredToDubbingState`)
* Mọi thao tác **Bóc phụ đề Whisper**, **Tách câu gọn**, **Dịch hàng loạt AI**, **Render Toàn Bộ / Render Thiếu OmniVoice**, **Render lại 1 câu**, **Xuất SRT**, và **Tách giọng Trung HDemucs** tiếp tục chạy qua các Tauri command Rust nguyên bản, rồi tự động đồng bộ kết quả vào các Track `subtitle`, `voice`, `audio` trong mô hình NLE mới.

---

## 6. Kiểm Thử So Sánh Preview vs Export & Lộ Trình Tiếp Theo

1. **Test đối chiếu 5 Frame (Bước 8):**
   * Lấy 5 mốc thời gian ngẫu nhiên chứa đủ tổ hợp `MAIN + PIP + Effect (applyTo=below/main/segment) + LUT Filter + Blur + Text + Transition`.
   * Chụp `ImageData` từ WebGL2 Preview tại mốc $t_i$ và tách frame tương ứng từ `.mp4` đã xuất bằng FFmpeg.
   * Đo **PSNR / MAE sai khác trung bình pixel** (ngưỡng đạt: `MAE <= 3 / 255` sau nén H.264 8-bit).
2. **Thứ tự triển khai tiếp theo (Bước 2 → Bước 8):**
   * **Bước 2:** `ui/src/editor/model.js` + `migrate.js` + `history.js` (Undo/Redo ≥ 100 bước) + lưu/mở JSON v2.
   * **Bước 3:** Timeline UI Canvas đa layer (Header kéo đổi thứ tự, màu Luxury theo loại, tự động thêm/xóa track).
   * **Bước 4:** Compositor Preview WebGL2 theo `zIndex` + Render chữ/sticker + Blur Region layer.
   * **Bước 5:** Hệ thống Plugin Hiệu Ứng (`src/editor/effects/registry.js`) + Panel Thư Viện Tài Nguyên (`assets`) + Quy tắc *"Thêm hiệu ứng = Thêm layer"* + `applyTo` + `clipEffects`.
   * **Bước 6:** Transition tại điểm nối + LUT `.cube` Filters + Adjust + Keyframe tham số & Bezier easing.
   * **Bước 7:** Main Track Magnetic + Linkage + Toàn bộ thao tác cắt/trim/ripple/speed/rate/J-K-L/In-Out cho mọi loại segment.
   * **Bước 8:** Export Hướng (A) + Audio Ducking/Keyframe + Proxy 720p + Test đối chiếu 5 Frame + Tối ưu ≥ 20 layer / ≥ 500 segment @ 60fps & Build Release Tauri.
