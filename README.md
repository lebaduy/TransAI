# AI Dubbing & Mini Video Editor (`AI Dubbing Studio`)

Ứng dụng Desktop trên Windows kết hợp **Rust (Tauri v2)** và **Python Sidecar (`k2-fsa/OmniVoice` FP16)**, tối ưu riêng cho **NVIDIA RTX 2050 (4GB VRAM)** & FFmpeg `8.0.1`.

## Cấu trúc dự án

```text
d:\ai-dubbing-studio\
├── package.json                  # Tauri CLI scripts (npm run dev / build)
├── sidecar\
│   └── omnivoice_server.py       # HTTP Sidecar lazy FP16 + Sorted-Batch=8 + FFmpeg atempo
├── ui\
│   ├── index.html                # Giao diện Studio (Preview, Timeline, Inspector, Bảng SRT)
│   ├── styles.css
│   └── app.js
└── src-tauri\
    ├── Cargo.toml                # Default dùng faster-whisper worker; feature whisper-cpp-cuda tùy chọn
    ├── tauri.conf.json
    └── src\
        ├── models.rs             # Struct dữ liệu & helper CREATE_NO_WINDOW
        ├── whisper_engine.rs     # Bóc phụ đề VAD + parse/serialize SRT + giải phóng VRAM 100%
        ├── ai_translator.rs      # Dịch theo lô JSON (Gemini, OpenAI, Ollama, Google Free) + Từ điển Delta Force
        ├── omnivoice_bridge.rs   # Quản lý vòng đời sidecar & stream tiến độ
        ├── timeline_audio.rs     # Ghép WAV 24kHz mono bằng hound (chống đè 40ms + micro-fade)
        ├── ffmpeg_editor.rs      # Overlay logo, trộn BGM/SFX, hardsub & xuất MP4 (NVENC -> libx264 fallback)
        ├── lib.rs                # AppState, GPU mutex & Tauri commands
        └── main.rs
```

## Quy tắc quản lý 4GB VRAM (RTX 2050)

1. `AppState.gpu_mutex` đảm bảo Whisper và OmniVoice **không bao giờ nạp cùng lúc** vào VRAM.
2. Khi chạy Whisper (`extract_subtitles`), Rust tự động gọi `/unload` + `/shutdown` tắt hẳn sidecar OmniVoice trước, sau đó chạy worker `faster-whisper` độc lập và chờ tiến trình thoát để Windows giải phóng 100% VRAM.
3. OmniVoice luôn nạp ở chuẩn `float16` (`.half()`, ~1.8GB VRAM), `num_step = 10`, gom cụm câu cùng độ dài **Sorted-Batch = 8**, có fallback giảm batch xuống 2/1 nếu gặp câu quá dài, và ép `_asr_device = "cpu"` nếu bỏ trống `ref_text`.
4. Ollama local tự động truyền `keep_alive: 0` ở lô dịch cuối cùng để nhả VRAM trước khi render giọng.

## Hướng dẫn chạy & build

### 1. Cài Tauri CLI (chỉ chạy 1 lần)
```powershell
cd d:\ai-dubbing-studio
npm install
```

### 2. Chạy chế độ phát triển (Dev)
```powershell
npm run dev
```

### 3. Build bộ cài đặt Windows (`.exe` / `.msi`)
```powershell
npm run build
```

### 4. Chạy kiểm thử Rust
```powershell
cargo test --manifest-path d:\ai-dubbing-studio\src-tauri\Cargo.toml
```

### Tùy chọn: Bật `whisper-rs` C++ CUDA trực tiếp
Mặc định `Cargo.toml` không bật `whisper-rs` vì máy chưa cài `cmake` và `nvcc` (`CUDA_PATH`), thay vào đó dùng `faster-whisper` CUDA worker có sẵn trong môi trường Python. Nếu sau này bạn cài CUDA Toolkit + CMake, có thể build với:
```powershell
cargo build --manifest-path d:\ai-dubbing-studio\src-tauri\Cargo.toml --features whisper-cpp-cuda
```
