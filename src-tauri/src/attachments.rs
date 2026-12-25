//! Images pasted into the chat: saved to a temp folder of our own, so they can be attached like
//! dropped files.
use base64::Engine as _;
use std::hash::{BuildHasher, RandomState};
use std::io::Write;
use std::path::PathBuf;

const MAX_BYTES: usize = 10 * 1024 * 1024;

fn dir() -> PathBuf {
    std::env::temp_dir().join("clawd-companion-pasted")
}

/// The file extension for the data's real format.
fn image_type(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if b.starts_with(b"\xff\xd8\xff") {
        Some("jpg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("gif")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else {
        None
    }
}

fn decode(data_base64: &str, ext: &str) -> Result<(Vec<u8>, &'static str), String> {
    if data_base64.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err("That image is too big (10 MB at most).".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64).map_err(|_| "That image is damaged.")?;
    let ext = ext.to_ascii_lowercase();
    let claimed = if ext == "jpeg" { "jpg" } else { ext.as_str() };
    match image_type(&bytes) {
        Some(t) if t == claimed => Ok((bytes, t)),
        _ => Err("Only PNG, JPG, GIF and WebP images can be pasted.".into()),
    }
}

pub fn save_pasted_image(data_base64: &str, ext: &str) -> Result<PathBuf, String> {
    let (bytes, ext) = decode(data_base64, ext)?;
    let dir = dir();
    let failed = |e: std::io::Error| format!("Couldn't save the image: {e}");
    std::fs::create_dir_all(&dir).map_err(failed)?;
    // each RandomState has random keys of its own
    let random = || RandomState::new().hash_one(std::time::SystemTime::now());
    let path = dir.join(format!("{:016x}{:016x}.{ext}", random(), random()));
    let mut file = std::fs::File::create_new(&path).map_err(failed)?;
    file.write_all(&bytes).map_err(failed)?;
    Ok(path)
}

/// Deletes the images of earlier runs.
pub fn clean_up() {
    for file in std::fs::read_dir(dir()).into_iter().flatten().flatten() {
        if file.file_type().is_ok_and(|t| t.is_file()) {
            let _ = std::fs::remove_file(file.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_real_images() {
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let png = b64(b"\x89PNG\r\n\x1a\nrest");
        assert_eq!(decode(&png, "PNG").unwrap().1, "png");
        assert_eq!(decode(&b64(b"\xff\xd8\xff\xe0"), "jpeg").unwrap().1, "jpg");
        assert_eq!(decode(&b64(b"RIFF\0\0\0\0WEBPVP8 "), "webp").unwrap().1, "webp");
        assert!(decode(&png, "gif").is_err());
        assert!(decode(&png, "exe").is_err());
        assert!(decode(&b64(b"MZ\x90\0"), "png").is_err());
        assert!(decode("not base64!", "png").is_err());
        assert!(decode(&"A".repeat(MAX_BYTES * 2), "png").is_err());
    }

    #[test]
    fn saves_under_its_own_name() {
        let png = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\nrest");
        let (a, b) = (save_pasted_image(&png, "png").unwrap(), save_pasted_image(&png, "png").unwrap());
        assert!(a != b && a.starts_with(dir()) && std::fs::read(&a).unwrap().ends_with(b"rest"));
        for f in [a, b] {
            std::fs::remove_file(f).unwrap();
        }
    }
}
