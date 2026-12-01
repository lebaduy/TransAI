# CKH Studio — AI Dubbing & Mini Video Editor

Ứng dụng Desktop Windows kết hợp **Rust (Tauri v2)** và **Python AI Sidecar**, giao diện **Dark Liquid Glass** gọn nhẹ 4 bước (`Sub` → `Dịch` → `Giọng` → `Xóa Sub`), tối ưu chạy mượt ngay cả trên **GPU NVIDIA 4 GB VRAM** (như RTX 2050 / GTX 1650) hoặc máy chỉ có CPU.

---

## Tính năng chính

1. **Bóc Sub (`faster-whisper`):** Tự động tách lời thoại đa ngôn ngữ (`zh`, `en`, `ja`, `ko`, `vi`...) và chia câu ngắn gọn theo độ dài ký tự.
2. **Dịch AI theo lô (`Gemini API`, `OpenAI / Groq`, `Ollama Local`, `Google Dịch`):** Giữ đúng nhịp độ dài câu thoại, kèm bộ từ điển chuyên ngành game FPS và chuẩn hóa cách đọc số/đơn vị cho giọng AI.
3. **Đọc & Clone giọng bản địa (`OmniVoice` FP16, `VieNeu-TTS`, `F5-TTS`):**
   - Hỗ trợ gộp nhiều file giọng mẫu, tự động cắt khoảng lặng sạch, điều chỉnh tốc độ gốc ngay trong model và kéo nối đàn hồi không đè chữ.
   - Tách giọng & nhạc nền AI (`audio-separator` / `demucs`) để giữ nhạc nền gốc sạch tiếng nói.
4. **Xóa phụ đề cứng trong suốt (`Delogo` & `Kéo pixel dọc`):**
   - Dùng làm **Nền che Sub** trực tiếp dưới phụ đề tiếng Việt, hoặc tạo nhiều vùng xóa/che riêng lẻ trên khung hình với xem trước thời gian thực.
   - Hỗ trợ bấm **Áp dụng Xóa Sub vào Video** để ghi thẳng vào video nguồn trước khi xuất hoặc đẩy sang CapCut.
5. **Timeline kiểu CapCut & Xuất file:**
   - Tách clip (`Ctrl+B`), cắt đầu/đuôi (`[`, `]`), nhân bản (`Ctrl+D`), hoàn tác/làm lại (`Ctrl+Z` / `Ctrl+Shift+Z`), bắt dính (`N`), liên kết Sub/Voice (`Ctrl+Shift+L`), tắt tiếng / ẩn từng layer.
   - Xuất thẳng **MP4** (tăng tốc **NVIDIA NVENC**, tự lùi về `libx264` nếu không có GPU) hoặc bấm **CapCut** để tạo dự án CapCut PC hoàn chỉnh.

---

## Yêu cầu hệ thống

| Thành phần | Tối thiểu | Khuyến nghị |
| :--- | :--- | :--- |
| **Hệ điều hành** | Windows 10 / 11 (64-bit) | Windows 11 64-bit |
| **RAM** | 8 GB | 16 GB |
| **GPU** | Bất kỳ (chạy CPU nếu không có NVIDIA) | NVIDIA GeForce GTX / RTX ≥ 4 GB VRAM |
| **Ổ cứng trống** | 10 GB (chứa Python env + model AI) | 15–20 GB SSD |

> **Lưu ý:** Windows 10/11 mặc định đã có **Microsoft Edge WebView2 Runtime** nên không cần cài thêm trình duyệt.

---

## Cách 1: Cài nhanh cho mọi máy từ bản `.exe` (Khuyên dùng)

### Bước 1 — Tải CKH Studio
Vào trang Releases: **https://github.com/lebaduy/TransAI/releases/latest**

- **Bản cài đặt:** tải `CKH-Studio-*-x64-setup.exe` và chạy cài đặt như phần mềm bình thường.
- **Bản chạy ngay (Portable):** tải `CKH-Studio-*-win-x64-portable.zip`, giải nén ra một thư mục (ví dụ `D:\CKH-Studio\`).  
  *(Quan trọng: với bản Portable, giữ nguyên thư mục `sidecar\` nằm cạnh `CKH-Studio.exe`.)*

### Bước 2 — Cài công cụ nền (`FFmpeg`, `Python 3.12`, `eSpeak-NG`, `Git`)
Mở **PowerShell** và chạy lệnh sau (Windows 10/11 đã có sẵn `winget`):

```powershell
winget install Gyan.FFmpeg Python.Python.3.12 eSpeak-NG.eSpeak-NG Git.Git
```

Sau khi cài xong, **đóng PowerShell cũ và mở lại PowerShell mới** để cập nhật `PATH`. Kiểm tra nhanh:

```powershell
ffmpeg -version
py -3.12 --version
```

### Bước 3 — (Tùy chọn) Chuyển nơi lưu Model AI khỏi ổ C
Model AI (`OmniVoice`, `Whisper`, `VieNeu-TTS`...) nặng khoảng 3–6 GB. Nếu ổ C ít dung lượng, chạy lệnh này trước để lưu model sang ổ D:

```powershell
setx HF_HOME "D:\huggingface_cache"
```

*(Đóng và mở lại PowerShell sau khi chạy `setx`.)*

### Bước 4 — Cài môi trường Python AI (`venv` chuẩn cho mọi máy)
App tự động tìm và ưu tiên Python tại `%LOCALAPPDATA%\AIDubbingStudio\venv\Scripts\python.exe` trên **mọi máy Windows** mà không cần cấu hình thủ công.

Chạy lần lượt các lệnh dưới đây trong **PowerShell**:

```powershell
# 1. Tạo môi trường ảo tại đường dẫn mặc định của app
py -3.12 -m venv "$env:LOCALAPPDATA\AIDubbingStudio\venv"
& "$env:LOCALAPPDATA\AIDubbingStudio\venv\Scripts\Activate.ps1"
python -m pip install --upgrade pip

# 2. Cài PyTorch — CHỌN 1 TRONG 2 DÒNG PHÙ HỢP VỚI MÁY BẠN:
# [Lựa chọn A] Máy có GPU NVIDIA (RTX 20xx / 30xx / 40xx — CUDA 12.4):
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu124
# (Nếu dùng RTX 50xx Blackwell, thay cu124 bằng cu128)

# [Lựa chọn B] Máy KHÔNG có GPU NVIDIA (chỉ chạy CPU):
# pip install torch torchaudio

# 3. Cài các thư viện cốt lõi (Bóc sub Whisper + xử lý âm thanh + OmniVoice)
pip install faster-whisper librosa soundfile numpy scipy transformers huggingface_hub
pip install git+https://github.com/k2-fsa/OmniVoice.git

# 4. (Tùy chọn) Model giọng Việt VieNeu-TTS & F5-TTS dự phòng
pip install vieneu f5-tts

# 5. (Tùy chọn) Tách giọng & nhạc nền chất lượng cao
pip install "audio-separator[gpu]" demucs
# (Nếu máy chỉ chạy CPU thì dùng: pip install audio-separator demucs)
```

> Lần đầu bấm **Bóc Sub** hoặc **Đọc Tất Cả**, app sẽ tự tải weight model từ HuggingFace về thư mục cache (`HF_HOME`). Những lần sau chạy offline hoàn toàn.

---

## Tùy chỉnh đường dẫn nâng cao (nếu không dùng `venv` mặc định)

Nếu bạn đã cài sẵn Python / FFmpeg ở thư mục khác trên máy (ví dụ Python global hoặc ổ đĩa riêng), có thể tạo file `%LOCALAPPDATA%\AIDubbingStudio\runtime_env.json`:

```json
{
  "python_bin": "C:\\Path\\To\\python.exe",
  "ffmpeg_dir": "D:\\Tools\\ffmpeg\\bin",
  "omnivoice_repo_dir": "D:\\OmniVoice",
  "hf_home": "D:\\huggingface_cache"
}
```

Hoặc đặt biến môi trường Windows:
- `DUBSTUDIO_PYTHON`: đường dẫn tới `python.exe`
- `OMNIVOICE_REPO_DIR`: thư mục source `OmniVoice` (nếu không cài qua `pip`)
- `HF_HOME`: thư mục cache model HuggingFace
- `DUBSTUDIO_WORKDIR`: thư mục lưu dữ liệu dự án tùy chọn

---

## Cách 2: Chạy & Build từ mã nguồn (Dành cho Developer)

### Yêu cầu thêm
- **Node.js 20+**
- **Rust (`rustup` stable)** + **Visual Studio C++ Build Tools** (Desktop development with C++)

### Các lệnh thường dùng

```powershell
git clone https://github.com/lebaduy/TransAI.git
cd TransAI

# Cài Tauri CLI (chỉ cần chạy lần đầu)
npm install

# Chạy chế độ phát triển (Dev)
npm run dev

# Build file .exe & bộ cài NSIS trong src-tauri/target/release/
npm run build

# Chạy toàn bộ unit test Rust
cargo test --manifest-path src-tauri/Cargo.toml
```

### Tự động xuất bản `.exe` lên GitHub Releases
Repo đã cấu hình sẵn GitHub Actions tại `.github/workflows/release.yml`. Để build và phát hành phiên bản mới tự động lên tab **Releases**:

```powershell
git tag v0.2.0
git push origin v0.2.0
```

*(Hoặc vào tab **Actions → Release Windows EXE → Run workflow** trên GitHub.)*

---

## Cấu trúc dự án

```text
TransAI/
├── .github/workflows/release.yml # Tự động build Windows NSIS + EXE + Portable ZIP
├── package.json                  # Tauri CLI scripts (npm run dev / build)
├── sidecar/
│   └── omnivoice_server.py       # HTTP Sidecar (OmniVoice FP16, VieNeu-TTS, F5-TTS, trim mẫu)
├── ui/
│   ├── index.html                # Giao diện Dark Liquid Glass 4 bước + Timeline
│   ├── styles.css                # Styling & hiệu ứng Liquid Glass
│   ├── app.js                    # State, Player, Live Delogo Canvas, Bảng SRT, Audio sync
│   └── src/
│       ├── editor/               # Store, History Undo/Redo, LayeredTimeline, Compositor
│       ├── ui/                   # Tab indicator trượt mượt & hiệu ứng con trỏ
│       └── workspace/            # Dockable panel layout & presets
└── src-tauri/
    ├── Cargo.toml
    ├── tauri.conf.json
    └── src/
        ├── models.rs             # Struct cấu hình & resolver đa máy (venv, runtime_env, WinGet)
        ├── whisper_engine.rs     # Bóc sub faster-whisper, chia câu & tạo file ASS
        ├── ai_translator.rs      # Dịch lô JSON (Gemini, OpenAI, Ollama, Google) + chuẩn hóa đọc
        ├── omnivoice_bridge.rs   # Quản lý HTTP sidecar & gộp câu liền mạch
        ├── vocal_separator.rs    # Tách giọng/nhạc nền (RoFormer -> Demucs -> HDemucs)
        ├── timeline_audio.rs     # Ghép WAV 24kHz mono + đẩy sớm đàn hồi chống đè chữ
        ├── ffmpeg_editor.rs      # Delogo/Stretch/Blur, Logo, Hardsub ASS & xuất MP4
        ├── capcut_exporter.rs    # Xuất bản nháp CapCut PC (Video, Voice, Sub, Audio tách)
        └── lib.rs                # AppState, GPU mutex & Tauri commands
```

---

## Cơ chế tối ưu 4 GB VRAM GPU

1. **`AppState.gpu_mutex`** đảm bảo Whisper và TTS Sidecar không bao giờ chiếm VRAM cùng lúc.
2. Trước khi chạy `faster-whisper`, Rust tự động gọi `/unload` + `/shutdown` tắt hẳn sidecar TTS để nhả sạch VRAM.
3. **OmniVoice** luôn nạp ở chuẩn `float16`, gom cụm câu cùng độ dài theo batch (tự hạ batch xuống 2 hoặc 1 nếu gặp OOM), và giữ phần nhận diện lời gốc (`_asr_device`) ở CPU nếu bỏ trống lời mẫu.
4. **Ollama local** tự gửi `keep_alive: 0` ở lô dịch cuối cùng để trả VRAM trước khi đọc giọng.

---

## Xử lý lỗi thường gặp

- **Báo thiếu `ffmpeg` hoặc `python`:** Mở lại PowerShell kiểm tra `ffmpeg -version` và đảm bảo đã tạo venv tại `%LOCALAPPDATA%\AIDubbingStudio\venv\Scripts\python.exe` (hoặc cấu hình `runtime_env.json`).
- **Lỗi `espeak` / `phonemizer` khi chọn `VieNeu-TTS`:** Đảm bảo đã cài `eSpeak-NG.eSpeak-NG` ở Bước 2 rồi mở lại ứng dụng.
- **Đẩy sang CapCut nhưng chưa thấy dự án mới:** Nếu CapCut PC đang mở sẵn, hãy tắt CapCut đi mở lại để CapCut nạp lại danh sách draft từ `root_meta_info.json`.
- **Lỗi `NVENC` khi xuất MP4:** App tự động chuyển về bộ mã hóa phần mềm `libx264` để xuất bình thường ngay cả trên máy không có card NVIDIA.
