use crate::models::{GlossaryEntry, SrtSegment, TranslateConfig};
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

pub fn default_delta_force_glossary() -> Vec<GlossaryEntry> {
    let pairs = [
        // Game, chế độ & bản đồ chuẩn Garena Delta Force VN
        ("三角洲行动", "Delta Force"),
        ("烽火地带", "Chiến Dịch"),
        ("全面战场", "Chiến Trường"),
        ("攻防", "Công và Thủ"),
        ("占领", "Chiếm Đóng"),
        ("黑鹰坠落", "Black Hawk Down"),
        ("零号大坝", "Đập Nước Zero"),
        ("长弓溪谷", "Thung Lũng Layali"),
        ("巴克什", "Phố Cổ Brakkesh"),
        ("航天基地", "Trạm Không Gian"),
        ("潮汐监狱", "Ngục Giam Thủy Triều"),
        ("普通模式", "Chế độ Thường"),
        ("机密模式", "Chế độ Cơ Mật"),
        ("绝密模式", "Chế độ Tuyệt Mật"),
        ("机密", "Cơ Mật"),
        ("绝密", "Tuyệt Mật"),
        // Hệ thống, vật phẩm & nhân vật chuẩn Garena VN
        ("改枪台", "Xưởng Súng"),
        ("枪匠", "Xưởng Súng"),
        ("武器改装", "Xưởng Súng"),
        ("特勤处", "Căn Cứ Ngầm"),
        ("安全箱", "Két An Toàn"),
        ("哈夫币", "Hợp Kim Tekniq"),
        ("泰克尼克合金", "Hợp Kim Tekniq"),
        ("曼德尔砖", "MandelBrick"),
        ("哈夫克", "Haavk"),
        ("阿萨拉", "Ahsarah"),
        ("撤离点", "Điểm Rút Quân"),
        ("撤离", "Rút Quân"),
        ("改枪码", "Mã độ súng"),
        ("干员", "Đặc Vụ"),
        ("红狼", "D-Wolf"),
        ("威龙", "Vyron"),
        ("蜂医", "Stinger"),
        ("露娜", "Luna"),
        ("牧羊人", "Shepherd"),
        ("骇爪", "Hackclaw"),
        ("乌鲁鲁", "Uluru"),
        ("深蓝", "Sineva"),
        ("蛊", "Toxik"),
        // Chỉ số Xưởng Súng, đạn dược & sửa lỗi đồng âm Whisper tiếng Trung
        ("炎魂MCX", "MCX Viêm Hồn"),
        ("燕魂MCX", "MCX Viêm Hồn"),
        ("炎魂", "Viêm Hồn"),
        ("燕魂", "Viêm Hồn"),
        ("点三百", "chấm 300"),
        ("点三买", "chấm 300"),
        ("爆炸弹", "đạn nổ"),
        ("混装弹", "đạn hỗn hợp"),
        ("穿甲弹", "đạn xuyên giáp"),
        ("肉伤", "sát thương cơ thể"),
        ("甲伤", "sát thương giáp"),
        ("大弹匣", "băng đạn lớn"),
        ("扩容弹匣", "băng đạn mở rộng"),
        ("枪管", "nòng súng"),
        ("枪口", "đầu nòng"),
        ("前握把", "tay cầm trước"),
        ("后握把", "tay cầm sau"),
        ("枪托", "báng súng"),
        ("瞄准镜", "ống ngắm"),
        ("后坐力控制", "kiểm soát độ giật"),
        ("据枪稳定性", "độ ổn định khi ngắm"),
        ("开镜速度", "tốc độ mở ngắm"),
        ("操控速度", "tốc độ thao tác"),
        ("腰射", "bắn không ngắm"),
        ("跑射延迟", "độ trễ chạy bắn"),
        ("子弹出速", "sơ tốc đầu nòng"),
        ("有效射程", "tầm bắn hiệu quả"),
        ("躯干", "thân người"),
        ("驱干", "thân người"),
        // Thuật ngữ tiếng Anh -> chuẩn Garena VN
        ("Delta Force", "Delta Force"),
        ("Havoc Warfare", "Chiến Trường"),
        ("Hazard Operations", "Chiến Dịch"),
        ("Black Hawk Down", "Black Hawk Down"),
        ("MandelBrick", "MandelBrick"),
        ("Zero Dam", "Đập Nước Zero"),
        ("Layali Grove", "Thung Lũng Layali"),
        ("Brakkesh", "Phố Cổ Brakkesh"),
        ("Space City", "Trạm Không Gian"),
        ("Tide Prison", "Ngục Giam Thủy Triều"),
        ("Safe Box", "Két An Toàn"),
        ("Black Site", "Căn Cứ Ngầm"),
        ("Gunsmith", "Xưởng Súng"),
        ("Extraction Point", "Điểm Rút Quân"),
        ("Extraction", "Rút Quân"),
        ("Operator", "Đặc Vụ"),
        ("Stinger", "Stinger"),
        ("D-Wolf", "D-Wolf"),
        ("Luna", "Luna"),
        ("Shepherd", "Shepherd"),
        ("Hackclaw", "Hackclaw"),
        ("Vyron", "Vyron"),
        ("Toxik", "Toxik"),
        ("Uluru", "Uluru"),
        ("Sineva", "Sineva"),
        ("Tekniq Alloy", "Hợp Kim Tekniq"),
        ("Armor Piercing", "đạn xuyên giáp"),
        ("Recoil Control", "kiểm soát độ giật"),
        ("ADS Stability", "độ ổn định khi ngắm"),
        ("ADS Speed", "tốc độ mở ngắm"),
        ("Handling", "tốc độ thao tác"),
        ("Muzzle Velocity", "sơ tốc đầu nòng"),
        ("Headshot", "bắn đầu"),
        ("Hipfire", "bắn không ngắm"),
        ("TTK", "thời gian hạ gục"),
        ("BTK", "viên hạ gục"),
        ("BDK", "viên hạ gục"),
    ];
    pairs
        .into_iter()
        .map(|(s, t)| GlossaryEntry {
            source: s.to_string(),
            target: t.to_string(),
        })
        .collect()
}

pub fn default_translation_rules_prompt() -> String {
    [
        "1. SÁT ĐỘ DÀI GỐC (`target_words` / `dur_sec`): Dịch câu tiếng Việt có số từ KHỚP SÁT `target_words` (±1–2 từ, tốc độ ~4.2 âm tiết/giây), viết đúng 1 dòng gọn tối đa 48 ký tự. Không thêm từ đệm dài dòng gây trễ tiếng, cũng không dịch quá cụt.",
        "2. LIỀN MẠCH & ĐÚNG DẤU CÂU: Nếu 2 dòng nối tiếp nhau thuộc CÙNG 1 câu đang nói dở, dòng trước KHÔNG thêm dấu `.` hay `,` ở cuối và dòng sau bắt đầu bằng chữ thường. Khi sang câu mới hoặc ý mới, kết thúc câu trước bằng `.`/`?`/`!` và viết HOA chữ cái đầu câu mới.",
        "3. STYLE GARENA DELTA FORCE VN: Văn phong bình luận/game thủ FPS nhanh, máu lửa, tự nhiên (mở ngắm, bắn không ngắm, vẩy ngắm, hạ gục, kê góc, đẩy lên, giáp xịn, đạn vàng, rút lui, Đặc vụ). Dịch triệt để 100% sang tiếng Việt, tự sửa lỗi nghe nhầm tiếng Trung của Whisper (`点三买`/`点三百` -> `chấm 300`, `4BDK` -> `4 viên hạ gục`, `24万` -> `240 nghìn`, `驱干` -> `thân người`).",
        "4. CHUẨN HÓA ĐỌC CHO OMNIVOICE: `.300` -> `chấm 300`, `.45` -> `chấm 45`, `5.56` -> `5 chấm 56`, `7.62` -> `7 chấm 62`, `0.1s` -> `0 phẩy 1 giây`, `30m` -> `30 mét`, `15%` -> `15 phần trăm`, `240k` -> `240 nghìn`, `+15` -> `cộng 15`, `ADS` -> `mở ngắm`, `Hipfire` -> `bắn không ngắm`.",
    ]
    .join("\n")
}

#[derive(Debug, Serialize)]
struct PromptLine<'a> {
    id: usize,
    dur_sec: f64,
    target_words: usize,
    text: &'a str,
}

#[derive(Debug, Deserialize)]
struct TranslatedItem {
    id: usize,
    vi: String,
}

#[derive(Debug, Deserialize)]
struct WrappedItems {
    items: Vec<TranslatedItem>,
}

fn strip_markdown_fences(raw: &str) -> String {
    let s = raw.trim();
    if let Some(rest) = s.strip_prefix("```json") {
        return rest.trim().trim_end_matches("```").trim().to_string();
    }
    if let Some(rest) = s.strip_prefix("```") {
        return rest.trim().trim_end_matches("```").trim().to_string();
    }
    s.to_string()
}

pub fn parse_translated_json(raw: &str) -> Result<HashMap<usize, String>> {
    let cleaned = strip_markdown_fences(raw);
    if let Ok(list) = serde_json::from_str::<Vec<TranslatedItem>>(&cleaned) {
        return Ok(list.into_iter().map(|i| (i.id, i.vi)).collect());
    }
    if let Ok(wrapped) = serde_json::from_str::<WrappedItems>(&cleaned) {
        return Ok(wrapped.items.into_iter().map(|i| (i.id, i.vi)).collect());
    }
    // Try extracting the outermost JSON array substring if the model added prose around it.
    if let (Some(l), Some(r)) = (cleaned.find('['), cleaned.rfind(']')) {
        if r > l {
            let slice = &cleaned[l..=r];
            if let Ok(list) = serde_json::from_str::<Vec<TranslatedItem>>(slice) {
                return Ok(list.into_iter().map(|i| (i.id, i.vi)).collect());
            }
        }
    }
    Err(anyhow!("Could not parse translation JSON array from LLM response: {cleaned}"))
}

fn replace_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return haystack.to_string();
    }
    let hay_lower = haystack.to_lowercase();
    let needle_lower = needle.to_lowercase();
    if !hay_lower.contains(&needle_lower) {
        return haystack.to_string();
    }
    // Fallback to ASCII-safe iterative scan only when byte lengths align; otherwise split cleanly.
    let mut result = String::with_capacity(haystack.len());
    let mut idx = 0usize;
    let hay_bytes = haystack.as_bytes();
    while idx < haystack.len() {
        if let Some(rel) = haystack[idx..].to_lowercase().find(&needle_lower) {
            // Check char boundary safety
            let match_start = idx + rel;
            let match_end = match_start + needle.len();
            if haystack.is_char_boundary(match_start) && haystack.is_char_boundary(match_end) {
                result.push_str(&haystack[idx..match_start]);
                result.push_str(replacement);
                idx = match_end;
                continue;
            }
        }
        // Advance one UTF-8 character safely
        if let Some(ch) = std::str::from_utf8(&hay_bytes[idx..])
            .ok()
            .and_then(|s| s.chars().next())
        {
            result.push(ch);
            idx += ch.len_utf8();
        } else {
            break;
        }
    }
    result
}

pub fn apply_glossary_post(text: &str, glossary: &[GlossaryEntry]) -> String {
    let mut sorted = glossary.to_vec();
    sorted.sort_by(|a, b| b.source.len().cmp(&a.source.len()));
    let mut out = text.to_string();
    for entry in sorted {
        if entry.source.trim().is_empty() || entry.source.eq_ignore_ascii_case(&entry.target) {
            continue;
        }
        out = replace_case_insensitive(&out, entry.source.trim(), entry.target.trim());
    }
    out
}

pub fn protect_glossary_placeholders(
    text: &str,
    glossary: &[GlossaryEntry],
) -> (String, Vec<(String, String)>) {
    let mut sorted = glossary.to_vec();
    sorted.sort_by(|a, b| b.source.len().cmp(&a.source.len()));

    let mut protected = text.to_string();
    let mut mapping = Vec::new();
    for (idx, entry) in sorted.into_iter().enumerate() {
        let src = entry.source.trim();
        let tgt = entry.target.trim();
        if src.is_empty() {
            continue;
        }
        let token = format!("__GT_TERM_{idx}__");
        let updated = replace_case_insensitive(&protected, src, &token);
        if updated != protected {
            protected = updated;
            mapping.push((token, tgt.to_string()));
        }
    }
    (protected, mapping)
}

pub fn restore_glossary_placeholders(text: &str, mapping: &[(String, String)]) -> String {
    let mut out = text.to_string();
    for (token, target) in mapping {
        out = replace_case_insensitive(&out, token, target);
    }
    out
}

fn replace_ascii_token(text: &str, token: &str, replacement: &str, allow_digit_prefix: bool) -> String {
    let bytes = text.as_bytes();
    let tbytes = token.as_bytes();
    let mut out = String::with_capacity(text.len() + 16);
    let mut i = 0usize;
    while i < bytes.len() {
        if i + tbytes.len() <= bytes.len() && bytes[i..i + tbytes.len()].eq_ignore_ascii_case(tbytes) {
            let prev_ok = if i == 0 {
                true
            } else {
                let p = bytes[i - 1];
                if allow_digit_prefix {
                    !p.is_ascii_alphabetic()
                } else {
                    !p.is_ascii_alphanumeric()
                }
            };
            let next_ok = if i + tbytes.len() == bytes.len() {
                true
            } else {
                !bytes[i + tbytes.len()].is_ascii_alphanumeric()
            };
            if prev_ok && next_ok {
                if allow_digit_prefix && i > 0 && bytes[i - 1].is_ascii_digit() && !out.ends_with(' ') {
                    out.push(' ');
                }
                out.push_str(replacement);
                i += tbytes.len();
                continue;
            }
        }
        if let Some(ch) = std::str::from_utf8(&bytes[i..]).ok().and_then(|s| s.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

pub fn normalize_vi_for_omnivoice(text: &str) -> String {
    let mut s = text
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    s = replace_ascii_token(&s, "BDK", "viên hạ gục", true);
    s = replace_ascii_token(&s, "BTK", "viên hạ gục", true);
    s = replace_ascii_token(&s, "ADS", "mở ngắm", false);
    s = replace_ascii_token(&s, "TTK", "thời gian hạ gục", false);
    s = replace_ascii_token(&s, "RPM", "viên một phút", false);

    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() + 24);
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];

        // +<digits> -> cộng <digits>
        if c == '+' && i + 1 < chars.len() && chars[i + 1].is_ascii_digit() {
            let prev_ok = i == 0 || chars[i - 1].is_whitespace() || matches!(chars[i - 1], '(' | '[');
            if prev_ok {
                out.push_str("cộng ");
                i += 1;
                continue;
            }
        }

        // .<digits> -> chấm <digits> (calibers like .300, .45, .338)
        if c == '.' && i + 1 < chars.len() && chars[i + 1].is_ascii_digit() {
            let prev_ok = i == 0 || chars[i - 1].is_whitespace() || matches!(chars[i - 1], '(' | '[' | '"' | '\'');
            if prev_ok {
                out.push_str("chấm ");
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    out.push(chars[i]);
                    i += 1;
                }
                continue;
            }
        }

        // <digits>[.<digits> | ,<digits>][unit]
        if c.is_ascii_digit() {
            let start_digits = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                out.push(chars[i]);
                i += 1;
            }
            let _ = start_digits;
            if i + 1 < chars.len() && (chars[i] == '.' || chars[i] == ',') && chars[i + 1].is_ascii_digit() {
                let sep = chars[i];
                out.push_str(if sep == '.' { " chấm " } else { " phẩy " });
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    out.push(chars[i]);
                    i += 1;
                }
            }

            // Peek optional space before unit
            let mut j = i;
            while j < chars.len() && chars[j] == ' ' {
                j += 1;
            }
            if j < chars.len() && chars[j] == '%' {
                out.push_str(" phần trăm");
                i = j + 1;
                continue;
            }
            if j < chars.len() && matches!(chars[j], 'k' | 'K') {
                let next_ok = j + 1 == chars.len() || !chars[j + 1].is_alphanumeric();
                if next_ok {
                    out.push_str(" nghìn");
                    i = j + 1;
                    continue;
                }
            }
            if j + 1 < chars.len()
                && chars[j].eq_ignore_ascii_case(&'m')
                && chars[j + 1].eq_ignore_ascii_case(&'s')
            {
                let next_ok = j + 2 == chars.len() || !chars[j + 2].is_alphanumeric();
                if next_ok {
                    out.push_str(" mi li giây");
                    i = j + 2;
                    continue;
                }
            }
            if j < chars.len() && chars[j] == 'm' {
                let next_ok = j + 1 == chars.len() || !chars[j + 1].is_alphanumeric();
                if next_ok {
                    out.push_str(" mét");
                    i = j + 1;
                    continue;
                }
            }
            continue;
        }

        out.push(c);
        i += 1;
    }

    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn build_llm_prompts(
    batch: &[SrtSegment],
    prev_context: &[SrtSegment],
    cfg: &TranslateConfig,
) -> (String, String) {
    let mut glossary_block = String::new();
    if !cfg.glossary.is_empty() {
        glossary_block.push_str("\nBẮT BUỘC dùng đúng bảng thuật ngữ Garena Delta Force VN sau:\n");
        for g in &cfg.glossary {
            if !g.source.trim().is_empty() && !g.target.trim().is_empty() {
                glossary_block.push_str(&format!("- \"{}\" => \"{}\"\n", g.source.trim(), g.target.trim()));
            }
        }
    }

    let rules = if cfg.custom_prompt.trim().is_empty() {
        default_translation_rules_prompt()
    } else {
        cfg.custom_prompt.trim().to_string()
    };

    let system_prompt = format!(
        "Bạn là chuyên gia bản địa hóa kịch bản game Garena Delta Force Việt Nam từ `{}` sang `{}`.\n\
        QUY TẮC BẮT BUỘC:\n{rules}\n\
        Giữ đại từ nhân xưng tự nhiên, nhất quán theo ngữ cảnh.{glossary_block}\n\
        Trả về ĐÚNG một mảng JSON hợp lệ có cấu trúc: [{{\"id\": <number>, \"vi\": \"<nội dung dịch 1 dòng>\"}}], không thêm lời giải thích.",
        cfg.source_lang, cfg.target_lang
    );

    fn to_prompt_line(s: &SrtSegment) -> PromptLine<'_> {
        let dur = ((s.end_sec - s.start_sec).max(0.25) * 100.0).round() / 100.0;
        let target_words = (dur * 4.2).round().clamp(2.0, 20.0) as usize;
        PromptLine {
            id: s.id,
            dur_sec: dur,
            target_words,
            text: s.original_text.trim(),
        }
    }

    let context_lines: Vec<PromptLine<'_>> = prev_context.iter().map(to_prompt_line).collect();
    let target_lines: Vec<PromptLine<'_>> = batch.iter().map(to_prompt_line).collect();

    let user_prompt = format!(
        "[CONTEXT ONLY - DO NOT OUTPUT]:\n{}\n\n[TRANSLATE THESE LINES TO JSON ARRAY]:\n{}",
        serde_json::to_string_pretty(&context_lines).unwrap_or_else(|_| "[]".into()),
        serde_json::to_string_pretty(&target_lines).unwrap_or_else(|_| "[]".into())
    );

    (system_prompt, user_prompt)
}

pub fn normalize_gemini_model(raw: &str) -> String {
    let trimmed = raw.trim().strip_prefix("models/").unwrap_or(raw.trim());
    if trimmed.is_empty() {
        return "gemini-2.5-flash".to_string();
    }
    match trimmed {
        "gemini-3.1pro" | "gemini-3.1-pro" => "gemini-3.1-pro-preview".to_string(),
        "gemini-3-flash" => "gemini-3-flash-preview".to_string(),
        other => other.to_string(),
    }
}

pub fn parse_gemini_retry_seconds(json_val: &serde_json::Value, attempt: usize) -> Option<u64> {
    let raw_str = json_val.to_string();
    if raw_str.contains("limit: 0") {
        return None;
    }

    let mut parsed_secs: Option<f64> = None;
    if let Some(details) = json_val["error"]["details"].as_array() {
        for item in details {
            if let Some(delay) = item.get("retryDelay").and_then(|v| v.as_str()) {
                let d = delay.trim();
                if let Some(ms_str) = d.strip_suffix("ms") {
                    if let Ok(ms) = ms_str.parse::<f64>() {
                        parsed_secs = Some(ms / 1000.0);
                        break;
                    }
                } else if let Some(s_str) = d.strip_suffix('s') {
                    if let Ok(s) = s_str.parse::<f64>() {
                        parsed_secs = Some(s);
                        break;
                    }
                }
            }
        }
    }

    let fallback = match attempt {
        0 => 15,
        1 => 25,
        2 => 35,
        _ => 45,
    };
    let wait = parsed_secs
        .map(|s| s.ceil() as u64)
        .unwrap_or(fallback)
        .clamp(12, 90);
    Some(wait)
}

async fn call_gemini<F>(
    client: &reqwest::Client,
    cfg: &TranslateConfig,
    system_prompt: &str,
    user_prompt: &str,
    on_wait: F,
) -> Result<String>
where
    F: Fn(String),
{
    if cfg.api_key.trim().is_empty() {
        return Err(anyhow!("Thiếu Gemini API Key."));
    }
    let model = normalize_gemini_model(&cfg.model);
    let url = format!(
        "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={}",
        cfg.api_key.trim()
    );
    let body = serde_json::json!({
        "system_instruction": {
            "parts": [{"text": system_prompt}]
        },
        "contents": [{
            "role": "user",
            "parts": [{"text": user_prompt}]
        }],
        "generationConfig": {
            "responseMimeType": "application/json",
            "temperature": 0.2
        }
    });

    let max_attempts = 5usize;
    for attempt in 0..max_attempts {
        let resp = client.post(&url).json(&body).send().await?;
        let status = resp.status();
        let json_val: serde_json::Value = resp.json().await?;
        if status.is_success() {
            let text = json_val["candidates"][0]["content"]["parts"][0]["text"]
                .as_str()
                .ok_or_else(|| anyhow!("Empty Gemini response: {json_val}"))?;
            return Ok(text.to_string());
        }

        if (status.as_u16() == 429 || status.as_u16() == 503) && attempt + 1 < max_attempts {
            let Some(wait_s) = parse_gemini_retry_seconds(&json_val, attempt) else {
                return Err(anyhow!(
                    "Model `{model}` có hạn mức Free Tier = 0 trên Google AI Studio. Hãy đổi sang `gemini-2.5-flash` hoặc `gemini-3-flash-preview`."
                ));
            };
            on_wait(format!(
                "Chạm giới hạn RPM gói Free Tier ({status}), tự đợi {wait_s}s rồi dịch tiếp lô hiện tại (lần thử {}/{})...",
                attempt + 2,
                max_attempts
            ));
            tokio::time::sleep(Duration::from_secs(wait_s)).await;
            continue;
        }

        return Err(anyhow!("Gemini API error {status}: {json_val}"));
    }

    Err(anyhow!("Gemini API retry exhausted"))
}

async fn call_openai_compatible<F>(
    client: &reqwest::Client,
    cfg: &TranslateConfig,
    system_prompt: &str,
    user_prompt: &str,
    on_wait: F,
) -> Result<String>
where
    F: Fn(String),
{
    let base = if cfg.base_url.trim().is_empty() {
        "https://api.openai.com/v1"
    } else {
        cfg.base_url.trim().trim_end_matches('/')
    };
    let model = if cfg.model.trim().is_empty() {
        "gpt-4o-mini"
    } else {
        cfg.model.trim()
    };
    let url = format!("{base}/chat/completions");
    let body = serde_json::json!({
        "model": model,
        "temperature": 0.2,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt}
        ]
    });

    let max_attempts = 4usize;
    for attempt in 0..max_attempts {
        let mut req = client.post(&url).json(&body);
        if !cfg.api_key.trim().is_empty() {
            req = req.bearer_auth(cfg.api_key.trim());
        }
        let resp = req.send().await?;
        let status = resp.status();
        let json_val: serde_json::Value = resp.json().await?;
        if status.is_success() {
            let text = json_val["choices"][0]["message"]["content"]
                .as_str()
                .ok_or_else(|| anyhow!("Empty OpenAI response: {json_val}"))?;
            return Ok(text.to_string());
        }

        if (status.as_u16() == 429 || status.as_u16() == 503) && attempt + 1 < max_attempts {
            let wait_s = 12 + (attempt as u64) * 10;
            on_wait(format!(
                "API rate limit ({status}), tự đợi {wait_s}s rồi thử lại..."
            ));
            tokio::time::sleep(Duration::from_secs(wait_s)).await;
            continue;
        }

        return Err(anyhow!("OpenAI-compatible error {status}: {json_val}"));
    }

    Err(anyhow!("OpenAI-compatible API retry exhausted"))
}

async fn call_ollama(
    client: &reqwest::Client,
    cfg: &TranslateConfig,
    system_prompt: &str,
    user_prompt: &str,
    is_last_batch: bool,
) -> Result<String> {
    let base = if cfg.base_url.trim().is_empty() {
        "http://127.0.0.1:11434"
    } else {
        cfg.base_url.trim().trim_end_matches('/')
    };
    let model = if cfg.model.trim().is_empty() {
        "qwen2.5:7b"
    } else {
        cfg.model.trim()
    };
    let url = format!("{base}/api/chat");
    let mut body = serde_json::json!({
        "model": model,
        "stream": false,
        "format": "json",
        "options": {"temperature": 0.2},
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt}
        ]
    });
    // Evict Ollama model immediately after the final batch to leave 100% of RTX 2050 4GB VRAM for OmniVoice.
    if is_last_batch {
        body["keep_alive"] = serde_json::json!(0);
    }

    let resp = client.post(url).json(&body).send().await?;
    let status = resp.status();
    let json_val: serde_json::Value = resp.json().await?;
    if !status.is_success() {
        return Err(anyhow!("Ollama error {status}: {json_val}"));
    }
    let text = json_val["message"]["content"]
        .as_str()
        .ok_or_else(|| anyhow!("Empty Ollama response: {json_val}"))?;
    Ok(text.to_string())
}

async fn translate_google_free_batch<F>(
    client: &reqwest::Client,
    batch: &[SrtSegment],
    cfg: &TranslateConfig,
    on_wait: &F,
) -> Result<HashMap<usize, String>>
where
    F: Fn(String) + Send + Sync,
{
    let sl = if cfg.source_lang.trim().is_empty() || cfg.source_lang == "auto" {
        "auto"
    } else {
        cfg.source_lang.trim()
    };
    let tl = if cfg.target_lang.trim().is_empty() {
        "vi"
    } else {
        cfg.target_lang.trim()
    };

    // Group lines up to ~1200 chars per request and pace calls with retry/backoff to avoid Google 429.
    let mut out_map = HashMap::new();
    let mut chunk_segs: Vec<&SrtSegment> = Vec::new();
    let mut chunk_lines: Vec<String> = Vec::new();
    let mut chunk_maps: Vec<Vec<(String, String)>> = Vec::new();
    let mut current_chars = 0usize;
    let mut chunk_idx = 0usize;

    let flush = |client: &reqwest::Client,
                 segs: &[&SrtSegment],
                 lines: &[String],
                 maps: &[Vec<(String, String)>]| {
        let joined = lines.join("\n");
        let sl = sl.to_string();
        let tl = tl.to_string();
        let client = client.clone();
        let seg_ids: Vec<usize> = segs.iter().map(|s| s.id).collect();
        let owned_maps = maps.to_vec();
        async move {
            let endpoints = [
                "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t",
                "https://translate.googleapis.com/translate_a/single?client=dict-chrome-ex&dt=t",
                "https://clients5.google.com/translate_a/single?client=gtx&dt=t",
            ];
            let delays_ms = [1500_u64, 3500, 7000, 12000];
            let mut last_err: Option<anyhow::Error> = None;

            for attempt in 0..=delays_ms.len() {
                let ep = endpoints[attempt % endpoints.len()];
                let resp_res = client
                    .post(ep)
                    .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
                    .form(&[("sl", sl.as_str()), ("tl", tl.as_str()), ("q", joined.as_str())])
                    .send()
                    .await;

                match resp_res {
                    Ok(resp) => {
                        let status = resp.status();
                        if status == reqwest::StatusCode::TOO_MANY_REQUESTS
                            || status == reqwest::StatusCode::SERVICE_UNAVAILABLE
                        {
                            last_err = Some(anyhow!("Google Dịch giới hạn tốc độ (HTTP {status})"));
                            if attempt < delays_ms.len() {
                                let wait_ms = delays_ms[attempt];
                                on_wait(format!(
                                    "Google Dịch bị giới hạn (429), tự thử lại sau {:.1}s...",
                                    wait_ms as f64 / 1000.0
                                ));
                                tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                                continue;
                            }
                            break;
                        }
                        let resp = resp.error_for_status()?;
                        let arr: serde_json::Value = resp.json().await?;
                        let mut full_translated = String::new();
                        if let Some(sentences) = arr.get(0).and_then(|v| v.as_array()) {
                            for s in sentences {
                                if let Some(piece) = s.get(0).and_then(|v| v.as_str()) {
                                    full_translated.push_str(piece);
                                }
                            }
                        }
                        let split_lines: Vec<&str> = full_translated.lines().collect();
                        let mut partial = HashMap::new();
                        for (idx, seg_id) in seg_ids.iter().enumerate() {
                            let raw_line = split_lines.get(idx).copied().unwrap_or("").trim();
                            let restored =
                                restore_glossary_placeholders(raw_line, &owned_maps[idx]);
                            partial.insert(*seg_id, restored);
                        }
                        return Ok::<_, anyhow::Error>(partial);
                    }
                    Err(e) => {
                        last_err = Some(e.into());
                        if attempt < delays_ms.len() {
                            tokio::time::sleep(Duration::from_millis(delays_ms[attempt])).await;
                        }
                    }
                }
            }

            Err(last_err.unwrap_or_else(|| anyhow!("Google Dịch thất bại sau nhiều lần thử lại")))
        }
    };

    for seg in batch {
        let clean = seg.original_text.replace('\n', " ").trim().to_string();
        let (protected, mapping) = protect_glossary_placeholders(&clean, &cfg.glossary);
        if !chunk_segs.is_empty() && current_chars + protected.len() > 1200 {
            if chunk_idx > 0 {
                tokio::time::sleep(Duration::from_millis(750)).await;
            }
            let res = flush(client, &chunk_segs, &chunk_lines, &chunk_maps).await?;
            out_map.extend(res);
            chunk_idx += 1;
            chunk_segs.clear();
            chunk_lines.clear();
            chunk_maps.clear();
            current_chars = 0;
        }
        current_chars += protected.len() + 1;
        chunk_segs.push(seg);
        chunk_lines.push(protected);
        chunk_maps.push(mapping);
    }

    if !chunk_segs.is_empty() {
        if chunk_idx > 0 {
            tokio::time::sleep(Duration::from_millis(750)).await;
        }
        let res = flush(client, &chunk_segs, &chunk_lines, &chunk_maps).await?;
        out_map.extend(res);
    }

    Ok(out_map)
}

pub async fn translate_segments<F>(
    segments: &[SrtSegment],
    cfg: &TranslateConfig,
    on_progress: F,
) -> Result<Vec<SrtSegment>>
where
    F: Fn(usize, usize, String) + Send + Sync,
{
    if segments.is_empty() {
        return Ok(Vec::new());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .context("Failed to build HTTP client for translation")?;

    let batch_size = cfg.batch_size.clamp(5, 150);
    let total = segments.len();
    let mut updated = segments.to_vec();

    for chunk_start in (0..total).step_by(batch_size) {
        let chunk_end = (chunk_start + batch_size).min(total);
        let is_last = chunk_end == total;
        let batch = &segments[chunk_start..chunk_end];
        let prev_start = chunk_start.saturating_sub(3);
        let prev_context = &segments[prev_start..chunk_start];
        let on_wait = |msg: String| on_progress(chunk_start, total, msg);

        let translated_map = match cfg.provider.as_str() {
            "google_free" => {
                if chunk_start > 0 {
                    tokio::time::sleep(Duration::from_millis(850)).await;
                }
                translate_google_free_batch(&client, batch, cfg, &on_wait).await?
            }
            "gemini" | "openai" | "ollama" => {
                let (sys_p, usr_p) = build_llm_prompts(batch, prev_context, cfg);
                let raw_resp = match cfg.provider.as_str() {
                    "gemini" => call_gemini(&client, cfg, &sys_p, &usr_p, on_wait).await?,
                    "openai" => {
                        call_openai_compatible(&client, cfg, &sys_p, &usr_p, on_wait).await?
                    }
                    "ollama" => call_ollama(&client, cfg, &sys_p, &usr_p, is_last).await?,
                    _ => unreachable!(),
                };
                parse_translated_json(&raw_resp)?
            }
            other => return Err(anyhow!("Unsupported translator provider: {other}")),
        };

        for seg in &mut updated[chunk_start..chunk_end] {
            if let Some(tr) = translated_map.get(&seg.id) {
                let enforced = apply_glossary_post(tr.trim(), &cfg.glossary);
                seg.translated_text = normalize_vi_for_omnivoice(&enforced);
            } else if seg.translated_text.trim().is_empty() {
                seg.translated_text = seg.original_text.clone();
            }
        }

        let done = chunk_end;
        on_progress(
            done,
            total,
            format!("Đã dịch {done}/{total} câu qua {}", cfg.provider),
        );
    }

    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_glossary_placeholder_roundtrip() {
        let glossary = default_delta_force_glossary();
        let src = "Deploy to Zero Dam in Hazard Operations and grab MandelBrick with D-Wolf.";
        let (protected, mapping) = protect_glossary_placeholders(src, &glossary);
        assert!(protected.contains("__GT_TERM_"));
        assert!(!protected.contains("Zero Dam"));
        assert!(!protected.contains("Hazard Operations"));
        let simulated_vi = protected.replace("Deploy to", "Triển khai tới").replace("and grab", "và lấy");
        let restored = restore_glossary_placeholders(&simulated_vi, &mapping);
        assert!(restored.contains("Đập Nước Zero"));
        assert!(restored.contains("Chiến Dịch"));
        assert!(restored.contains("MandelBrick"));
        assert!(restored.contains("D-Wolf"));

        let zh = apply_glossary_post("进入零号大坝机密烽火地带用点三买", &glossary);
        assert!(zh.contains("Đập Nước Zero"));
        assert!(zh.contains("Cơ Mật"));
        assert!(zh.contains("Chiến Dịch"));
        assert!(zh.contains("chấm 300"));
    }

    #[test]
    fn test_normalize_vi_for_omnivoice() {
        let out = normalize_vi_for_omnivoice(".300 nổ 240k tầm 30m tăng 15% bắn 5.56 trong 0,2ms và 4BDK");
        assert_eq!(
            out,
            "chấm 300 nổ 240 nghìn tầm 30 mét tăng 15 phần trăm bắn 5 chấm 56 trong 0 phẩy 2 mi li giây và 4 viên hạ gục"
        );
        // Should not break URLs or millimeter units
        assert_eq!(
            normalize_vi_for_omnivoice("garena.vn dùng đạn 9mm ở +15 tầm"),
            "garena.vn dùng đạn 9mm ở cộng 15 tầm"
        );
    }

    #[test]
    fn test_parse_translated_json_variants() {
        let fenced = "```json\n[{\"id\": 1, \"vi\": \"Xin chào\"}, {\"id\": 2, \"vi\": \"Rút quân ngay\"}]\n```";
        let m1 = parse_translated_json(fenced).unwrap();
        assert_eq!(m1.get(&1).map(String::as_str), Some("Xin chào"));
        assert_eq!(m1.get(&2).map(String::as_str), Some("Rút quân ngay"));

        let wrapped = r#"Here is the output: {"items": [{"id": 3, "vi": "Cẩn thận"}]}"#;
        // Outer wrapper direct JSON
        let wrapped_pure = r#"{"items": [{"id": 3, "vi": "Cẩn thận"}]}"#;
        let m2 = parse_translated_json(wrapped_pure).unwrap();
        assert_eq!(m2.get(&3).map(String::as_str), Some("Cẩn thận"));
        let m3 = parse_translated_json(wrapped).unwrap();
        assert_eq!(m3.get(&3).map(String::as_str), Some("Cẩn thận"));
    }

    #[test]
    fn test_gemini_model_norm_and_429_retry_parse() {
        assert_eq!(normalize_gemini_model("gemini-3.1pro"), "gemini-3.1-pro-preview");
        assert_eq!(normalize_gemini_model("models/gemini-3-flash"), "gemini-3-flash-preview");
        assert_eq!(normalize_gemini_model("gemini-2.5-flash"), "gemini-2.5-flash");

        let zero_quota = serde_json::json!({
            "error": {
                "code": 429,
                "message": "Quota exceeded for metric: ... limit: 0, model: gemini-3.1-pro"
            }
        });
        assert_eq!(parse_gemini_retry_seconds(&zero_quota, 0), None);

        let rpm_limit_ms = serde_json::json!({
            "error": {
                "code": 429,
                "message": "Quota exceeded, limit: 5, model: gemini-3-flash",
                "details": [{"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "2.216ms"}]
            }
        });
        assert_eq!(parse_gemini_retry_seconds(&rpm_limit_ms, 0), Some(12));

        let rpm_limit_sec = serde_json::json!({
            "error": {
                "code": 429,
                "details": [{"retryDelay": "28s"}]
            }
        });
        assert_eq!(parse_gemini_retry_seconds(&rpm_limit_sec, 0), Some(28));
    }
}
