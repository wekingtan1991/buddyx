//! 单文件预览载荷（票 #338 Quick Look）。
//!
//! 路径只在 `commands::preview` 用可见登记表反解后传进来（§7）；本模块只做
//! 两件事：**魔数判型**（不信任扩展名）与**有界读取**。判型是纯函数、可单测；
//! 读取遵守两条上限：总字节 `MAX_PREVIEW_BYTES`（超限不读内容，回 `tooLarge`
//! 结构化状态）、文本 `MAX_PREVIEW_TEXT_BYTES`（截断并置 `truncated`）。
//!
//! base64 内联：不想为一次预览新增依赖（ADR-0001 红线 1），用一张静态表手写
//! 编码；`Vec<u8>` 直接过 serde 会把每个字节变成 JSON 数字，体积翻数倍。

use std::fs::File;
use std::io::Read;
use std::path::Path;

use crate::contract::{
    EntryPreview, MAX_PREVIEW_BYTES, MAX_PREVIEW_TEXT_BYTES, PREVIEW_SNIFF_BYTES, PreviewKind,
};

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = chunk.get(1).copied().unwrap_or(0);
        let b2 = chunk.get(2).copied().unwrap_or(0);
        out.push(BASE64[(b0 >> 2) as usize] as char);
        out.push(BASE64[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 {
            BASE64[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            BASE64[(b2 & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// 魔数判型（票 #338：不信任扩展名，只看前 `PREVIEW_SNIFF_BYTES` 字节）。
///
/// 顺序：有符号魔数先于文本兜底——一段以 `BM` 开头的纯文本也按 BMP 渲染，
/// 这是刻意取舍（魔数判型的定义如此，且 intercepted 预览无副作用）。
/// 文本兜底要求全为合法 UTF-8 且不含 NUL（二进制常见特征）。
pub(crate) fn sniff_kind(head: &[u8]) -> (PreviewKind, &'static str) {
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
    const GIF87: &[u8] = b"GIF87a";
    const GIF89: &[u8] = b"GIF89a";
    const JPEG: &[u8] = &[0xff, 0xd8, 0xff];
    const BMP: &[u8] = b"BM";
    const RIFF: &[u8] = b"RIFF";
    const WEBP: &[u8] = b"WEBP";
    const WAVE: &[u8] = b"WAVE";
    const OGG: &[u8] = b"OggS";
    const FLAC: &[u8] = b"fLaC";
    const MP3_ID3: &[u8] = b"ID3";
    const EBML: &[u8] = &[0x1a, 0x45, 0xdf, 0xa3];

    if head.starts_with(PNG) {
        return (PreviewKind::Image, "image/png");
    }
    if head.starts_with(JPEG) {
        return (PreviewKind::Image, "image/jpeg");
    }
    if head.starts_with(GIF87) || head.starts_with(GIF89) {
        return (PreviewKind::Image, "image/gif");
    }
    if head.starts_with(BMP) {
        return (PreviewKind::Image, "image/bmp");
    }
    // RIFF 容器：偏移 8 处是四字符格式码（WEBP / WAVE）。
    if head.starts_with(RIFF) && head.len() >= 12 {
        if &head[8..12] == WEBP {
            return (PreviewKind::Image, "image/webp");
        }
        if &head[8..12] == WAVE {
            return (PreviewKind::Audio, "audio/wav");
        }
    }
    if head.starts_with(OGG) {
        return (PreviewKind::Audio, "audio/ogg");
    }
    if head.starts_with(FLAC) {
        return (PreviewKind::Audio, "audio/flac");
    }
    // MP3：ID3 标签，或 MPEG 帧同步（0xFF Ex，无 CRC 的常用形态）。
    if head.starts_with(MP3_ID3) || (head.len() >= 2 && head[0] == 0xff && (head[1] & 0xe0) == 0xe0)
    {
        return (PreviewKind::Audio, "audio/mpeg");
    }
    // MP4 家族：偏移 4 处 `ftyp`。brand 在偏移 8：M4A / isom 等；音频-only
    // 的 M4A 用 audio/mp4，其余按 video/mp4（原生 <video> 都能播）。
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        let brand = &head[8..12];
        if brand == b"M4A " || brand == b"mp4a" {
            return (PreviewKind::Audio, "audio/mp4");
        }
        return (PreviewKind::Video, "video/mp4");
    }
    // Matroska / WebM：EBML 头。无法只靠魔数区分，按 video/webm 交给原生播放器。
    if head.starts_with(EBML) {
        return (PreviewKind::Video, "video/webm");
    }

    if is_text_head(head) {
        return (PreviewKind::Text, "text/plain; charset=utf-8");
    }
    (PreviewKind::Unsupported, "")
}

/// 嗅探窗口只有 `PREVIEW_SNIFF_BYTES`（16）字节，末尾可能正好切断一个多字节
/// UTF-8 字符（如 CJK 的 3 字节序列）：`from_utf8` 会报 `error_len() == None`
/// （不完整序列），但前面全是合法文本。这种情况仍判 Text。
///
/// 只有「完整非法序列」（`error_len() == Some(_)`，如二进制字节 0xFF）才拒。
/// 例外：窗口第一字节就处于多字节字符中间不可能——文件总是从字符边界开始。
fn is_text_head(head: &[u8]) -> bool {
    if head.contains(&0) {
        return false;
    }
    match std::str::from_utf8(head) {
        Ok(_) => true,
        Err(error) => error.error_len().is_none() && error.valid_up_to() > 0,
    }
}

/// 读取预览载荷：判型 → 按判型有界读取 → base64 内联。
///
/// 返回 `Ok` 表示有结构化结果（含 `tooLarge` / `unsupported` 状态），只有
/// 真正的 IO 失败才是 `Err`。`name` 由调用方从真实路径 `file_name` 取。
pub(crate) fn load_preview(
    entry_id: &str,
    name: String,
    path: &Path,
) -> std::io::Result<EntryPreview> {
    let mut file = File::open(path)?;
    let mut head = [0u8; PREVIEW_SNIFF_BYTES];
    let head_len = file.read(&mut head)?;
    let size_bytes = file.metadata()?.len();

    // 超限不读内容：结构化状态，前端据 kind 显示文案，不走 toast。
    if size_bytes > MAX_PREVIEW_BYTES {
        return Ok(EntryPreview {
            entry_id: entry_id.to_owned(),
            name,
            kind: PreviewKind::TooLarge,
            mime: String::new(),
            payload_base64: String::new(),
            size_bytes,
            truncated: false,
        });
    }

    let (kind, mime) = sniff_kind(&head[..head_len]);
    if kind == PreviewKind::Unsupported {
        return Ok(EntryPreview {
            entry_id: entry_id.to_owned(),
            name,
            kind,
            mime: String::new(),
            payload_base64: String::new(),
            size_bytes,
            truncated: false,
        });
    }

    let mut truncated = false;
    let mut bytes = Vec::with_capacity(size_bytes.min(MAX_PREVIEW_TEXT_BYTES as u64) as usize);
    if kind == PreviewKind::Text {
        // 文本按字符上限截断；截断处可能落在 UTF-8 多字节中间，回退到合法边界。
        let limit = size_bytes.min(MAX_PREVIEW_TEXT_BYTES as u64) as usize;
        bytes.resize(limit, 0);
        let mut read = 0usize;
        while read < limit {
            let n = file.read(&mut bytes[read..limit])?;
            if n == 0 {
                bytes.truncate(read);
                break;
            }
            read += n;
        }
        truncated = size_bytes > MAX_PREVIEW_TEXT_BYTES as u64;
        while std::str::from_utf8(&bytes).is_err() && !bytes.is_empty() {
            bytes.pop();
        }
    } else {
        file.read_to_end(&mut bytes)?;
    }

    Ok(EntryPreview {
        entry_id: entry_id.to_owned(),
        name,
        kind,
        mime: mime.to_owned(),
        payload_base64: base64_encode(&bytes),
        size_bytes,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_binary_images_without_extension() {
        assert_eq!(
            sniff_kind(b"\x89PNG\r\n\x1a\n...."),
            (PreviewKind::Image, "image/png")
        );
        assert_eq!(
            sniff_kind(b"\xff\xd8\xff\xe0...."),
            (PreviewKind::Image, "image/jpeg")
        );
        assert_eq!(sniff_kind(b"GIF89a...."), (PreviewKind::Image, "image/gif"));
        assert_eq!(
            sniff_kind(b"BM\x00\x00...."),
            (PreviewKind::Image, "image/bmp")
        );
        // WEBP 的 RIFF/WEBP 在偏移 8。
        assert_eq!(
            sniff_kind(b"RIFF\x00\x00\x00\x00WEBPVP8 "),
            (PreviewKind::Image, "image/webp")
        );
    }

    #[test]
    fn sniffs_audio_video_and_text() {
        assert_eq!(
            sniff_kind(b"RIFF\x00\x00\x00\x00WAVEfmt "),
            (PreviewKind::Audio, "audio/wav")
        );
        assert_eq!(
            sniff_kind(b"OggS\x00\x02...."),
            (PreviewKind::Audio, "audio/ogg")
        );
        assert_eq!(sniff_kind(b"fLaC...."), (PreviewKind::Audio, "audio/flac"));
        assert_eq!(
            sniff_kind(b"ID3\x04\x00...."),
            (PreviewKind::Audio, "audio/mpeg")
        );
        assert_eq!(
            sniff_kind(b"\xff\xfb\x90\x00...."),
            (PreviewKind::Audio, "audio/mpeg")
        );
        assert_eq!(
            sniff_kind(b"\x00\x00\x00\x18ftypM4A aaaa"),
            (PreviewKind::Audio, "audio/mp4")
        );
        assert_eq!(
            sniff_kind(b"\x00\x00\x00\x18ftypisomaaaa"),
            (PreviewKind::Video, "video/mp4")
        );
        assert_eq!(
            sniff_kind(b"\x1a\x45\xdf\xa3...."),
            (PreviewKind::Video, "video/webm")
        );
        assert_eq!(
            sniff_kind(b"# hello\n"),
            (PreviewKind::Text, "text/plain; charset=utf-8")
        );
        assert_eq!(
            sniff_kind("中文文本".as_bytes()),
            (PreviewKind::Text, "text/plain; charset=utf-8")
        );
        assert_eq!(
            sniff_kind(&[0x00, 0x01, 0x02, 0xff]),
            (PreviewKind::Unsupported, "")
        );
    }

    #[test]
    fn cjk_text_split_by_sniff_window_is_still_text() {
        // 票 #338 真机 E2E：a.txt 内容 `# 预览A\n\n正文A` 的前 16 字节正好切断
        // `文` 的 3 字节 UTF-8 序列——旧实现 from_utf8 失败被判 Unsupported，
        // Markdown 正文渲染不出。末尾不完整序列必须仍判 Text。
        let content = "# 预览A\n\n正文A\n".as_bytes();
        let head = &content[..PREVIEW_SNIFF_BYTES.min(content.len())];
        // 断言窗口确实切断了多字节字符，否则本测试失去意义。
        assert!(std::str::from_utf8(head).is_err());
        assert_eq!(
            sniff_kind(head),
            (PreviewKind::Text, "text/plain; charset=utf-8")
        );
    }

    #[test]
    fn base64_encodes_boundaries() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }
}
