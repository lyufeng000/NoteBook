use std::collections::BTreeSet;
use std::sync::OnceLock;

static FONT_CACHE: OnceLock<Vec<String>> = OnceLock::new();

/// Enumerate installed system font family names, deduplicated and sorted case-insensitively.
/// Results are cached for the lifetime of the process so repeated Settings opens are instant.
pub fn list_installed_fonts() -> Vec<String> {
    FONT_CACHE
        .get_or_init(|| {
            #[cfg(target_os = "windows")]
            {
                let mut fonts = enumerate_fonts_gdi();
                // Merge Registry names as well so family names exceeding GDI's 31-char lfFaceName
                // limit are still preserved cleanly.
                for name in enumerate_fonts_registry() {
                    fonts.insert(name);
                }
                let mut sorted: Vec<String> = fonts.into_iter().collect();
                sorted.sort_by(|a, b| {
                    a.to_ascii_lowercase()
                        .cmp(&b.to_ascii_lowercase())
                        .then_with(|| a.cmp(b))
                });
                sorted
            }

            #[cfg(not(target_os = "windows"))]
            {
                vec![
                    "Inter".to_string(),
                    "JetBrains Mono".to_string(),
                    "Noto Sans CJK SC".to_string(),
                    "SF Mono".to_string(),
                    "SF Pro Text".to_string(),
                    "system-ui".to_string(),
                ]
            }
        })
        .clone()
}

#[cfg(target_os = "windows")]
fn enumerate_fonts_gdi() -> BTreeSet<String> {
    use windows_sys::Win32::Foundation::LPARAM;
    use windows_sys::Win32::Graphics::Gdi::{
        DEFAULT_CHARSET, ENUMLOGFONTEXW, EnumFontFamiliesExW, GetDC, LOGFONTW, ReleaseDC,
        TEXTMETRICW,
    };

    unsafe extern "system" fn enum_callback(
        lpelfe: *const LOGFONTW,
        _lpntme: *const TEXTMETRICW,
        _font_type: u32,
        lparam: LPARAM,
    ) -> i32 {
        if lpelfe.is_null() || lparam == 0 {
            return 1;
        }
        let set = unsafe { &mut *(lparam as *mut BTreeSet<String>) };
        let ex = unsafe { &*(lpelfe as *const ENUMLOGFONTEXW) };
        let full_len = ex
            .elfFullName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(ex.elfFullName.len());
        let raw_slice = if full_len > 0 && full_len < ex.elfFullName.len() {
            &ex.elfFullName[..full_len]
        } else {
            let face_slice = &ex.elfLogFont.lfFaceName;
            let face_len = face_slice
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(face_slice.len());
            &face_slice[..face_len]
        };
        if raw_slice.is_empty() {
            return 1;
        }
        let name = String::from_utf16_lossy(raw_slice);
        let trimmed = name.trim();
        // Exclude vertical CJK font aliases prefixed with '@'
        if !trimmed.is_empty() && !trimmed.starts_with('@') {
            set.insert(trimmed.to_string());
        }
        1
    }

    let mut set = BTreeSet::new();
    unsafe {
        let hdc = GetDC(core::ptr::null_mut());
        if hdc.is_null() {
            return set;
        }
        let mut lf: LOGFONTW = core::mem::zeroed();
        lf.lfCharSet = DEFAULT_CHARSET;
        let lparam = (&mut set as *mut BTreeSet<String>) as LPARAM;
        EnumFontFamiliesExW(hdc, &lf, Some(enum_callback), lparam, 0);
        ReleaseDC(core::ptr::null_mut(), hdc);
    }
    set
}

#[cfg(target_os = "windows")]
fn enumerate_fonts_registry() -> BTreeSet<String> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

    const SUBKEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts";
    let mut set = BTreeSet::new();

    for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        if let Ok(key) = RegKey::predef(root).open_subkey(SUBKEY) {
            for (value_name, _) in key.enum_values().flatten() {
                for family in parse_registry_font_families(&value_name) {
                    set.insert(family);
                }
            }
        }
    }

    set
}

/// Parse Windows registry font display names like
/// `"Cambria & Cambria Math (TrueType)"` or `"Arial Bold Italic (TrueType)"`
/// into cleaned family name candidates.
pub(crate) fn parse_registry_font_families(raw: &str) -> Vec<String> {
    // Strip trailing parenthetical format markers like `(TrueType)`, `(OpenType)`, `(All res)`
    let base = match raw.rfind('(') {
        Some(idx) if raw.ends_with(')') => raw[..idx].trim(),
        _ => raw.trim(),
    };

    const STYLE_SUFFIXES: &[&str] = &[
        " Bold Italic",
        " Bold Oblique",
        " SemiBold Italic",
        " Semibold Italic",
        " Light Italic",
        " ExtraLight Italic",
        " ExtraBold Italic",
        " Medium Italic",
        " Thin Italic",
        " Black Italic",
        " Bold",
        " Italic",
        " Oblique",
        " Regular",
        " Medium",
        " SemiBold",
        " Semibold",
        " DemiBold",
        " ExtraBold",
        " ExtraLight",
        " Light",
        " Thin",
        " Black",
        " Heavy",
    ];

    base.split('&')
        .filter_map(|part| {
            let mut s = part.trim();
            loop {
                let mut stripped = false;
                for suffix in STYLE_SUFFIXES {
                    if let Some(prefix) = s.strip_suffix(suffix) {
                        s = prefix.trim();
                        stripped = true;
                        break;
                    }
                }
                if !stripped {
                    break;
                }
            }
            if s.is_empty() || s.starts_with('@') {
                None
            } else {
                Some(s.to_string())
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_registry_font_names_cleanly() {
        assert_eq!(
            parse_registry_font_families("Cambria & Cambria Math (TrueType)"),
            vec!["Cambria", "Cambria Math"]
        );
        assert_eq!(
            parse_registry_font_families("Arial Bold Italic (TrueType)"),
            vec!["Arial"]
        );
        assert_eq!(
            parse_registry_font_families("Microsoft YaHei UI Light (TrueType)"),
            vec!["Microsoft YaHei UI"]
        );
    }

    #[test]
    fn enumerates_non_empty_deduped_system_fonts() {
        let fonts = list_installed_fonts();
        assert!(!fonts.is_empty(), "expected at least one installed font");
        // Verify no vertical '@' font aliases and no duplicates
        let mut seen = BTreeSet::new();
        for f in &fonts {
            assert!(!f.starts_with('@'), "unexpected vertical font: {f}");
            assert!(seen.insert(f.as_str()), "duplicate font: {f}");
        }
    }
}
