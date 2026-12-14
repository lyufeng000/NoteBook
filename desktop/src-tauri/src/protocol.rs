use std::sync::{Arc, Mutex};

use notebook_core::{CoreError, NotebookStore};
use tauri::http::{
    header, HeaderName, HeaderValue, Method, Request, Response, StatusCode, Uri,
};

/// Custom URI scheme registered with Tauri 2 for serving binary assets directly from SQLite `asset_blobs`.
pub const ASSET_PROTOCOL: &str = "nb-asset";

/// Non-executable fallback used for every non-image, active, unknown, or malformed MIME type.
const DOWNLOAD_CONTENT_TYPE: &str = "application/octet-stream";

/// Raster image formats that are safe to render inline in the webview. Everything else —
/// including active documents such as `text/html`, `image/svg+xml`, `application/xhtml+xml`,
/// scripts, XML, unknown types, and malformed MIME values — is served as a non-executable
/// attachment instead.
const SAFE_INLINE_IMAGE_MIMES: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
    "image/avif",
    "image/apng",
    "image/x-icon",
    "image/vnd.microsoft.icon",
];

/// Build a platform-appropriate asset URL pointing to our `nb-asset` custom protocol.
///
/// On Windows WebView2, custom URI schemes are routed through `http://<scheme>.localhost/<path>`
/// and converted back to `<scheme>://localhost/<path>` by `wry` before invoking our handler.
pub fn asset_url(hash: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://{ASSET_PROTOCOL}.localhost/{hash}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{ASSET_PROTOCOL}://localhost/{hash}")
    }
}

/// Extract the content hash (`<sha256>`) from requests targeting `nb-asset://localhost/<sha256>`,
/// `http://nb-asset.localhost/<sha256>`, or `nb-asset://<sha256>`.
pub fn extract_asset_hash(uri: &Uri) -> Option<String> {
    let raw_path = uri.path().trim_matches('/');
    let candidate = if !raw_path.is_empty() {
        raw_path.split('/').next().unwrap_or("")
    } else {
        match uri.host() {
            Some(h)
                if !h.eq_ignore_ascii_case("localhost")
                    && !h.eq_ignore_ascii_case("nb-asset.localhost") =>
            {
                h
            }
            _ => "",
        }
    };

    // Strip optional filename extension (e.g. `<sha256>.png` -> `<sha256>`)
    let hash = candidate.split('.').next().unwrap_or("").trim();
    if hash.is_empty() || hash.len() > 128 {
        return None;
    }
    if !hash
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    Some(hash.to_string())
}

/// Result of validating an asset's stored MIME type for protocol serving.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedAssetMime {
    /// Always one of the static allowlisted image types or `application/octet-stream`.
    pub content_type: &'static str,
    /// Whether the asset may be rendered inline as a safe raster image.
    pub inline: bool,
}

/// True when `essence` is a syntactically valid `type/subtype` pair made only of conservative
/// RFC token characters. Rejects CR/LF, spaces, quotes, parameters, and anything a
/// `HeaderValue` would refuse.
fn is_valid_mime_essence(essence: &str) -> bool {
    if essence.is_empty() || essence.len() > 127 {
        return false;
    }
    let mut parts = essence.split('/');
    let (Some(ty), Some(sub), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if ty.is_empty() || sub.is_empty() {
        return false;
    }
    let is_token_char = |b: u8| -> bool {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
            )
    };
    essence.bytes().all(|b| b == b'/' || is_token_char(b))
}

/// Resolve the response MIME policy for a stored asset MIME string.
///
/// Only allowlisted raster image types keep their MIME and render inline. Active document/script
/// types (`text/html`, `image/svg+xml`, `application/xhtml+xml`, XML, JS, ...), other unknown
/// types, and malformed values (control characters, spaces, header injection attempts) are
/// downgraded to `application/octet-stream` with an `attachment` disposition.
fn is_token(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
                )
        })
}

/// Validate and normalize a stored MIME value (`essence[; param=value]*`) using a strict
/// printable-ASCII grammar. Returns the lowercase essence only when the whole value is
/// well-formed; malformed values (controls, header injection, broken quoting, stray tokens) are
/// rejected so callers can fall back to a non-executable download.
fn validate_mime_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim_matches(|c| c == ' ' || c == '\t');
    if trimmed.is_empty() || trimmed.len() > 255 {
        return None;
    }
    if !trimmed
        .bytes()
        .all(|b| b == b' ' || b.is_ascii_graphic())
    {
        return None;
    }

    let mut parts = trimmed.split(';');
    let raw_essence = parts.next()?.trim();
    let essence = raw_essence.to_ascii_lowercase();
    if !is_valid_mime_essence(&essence) {
        return None;
    }

    for param in parts {
        let param = param.trim();
        if param.is_empty() {
            return None;
        }
        let (name, value) = param.split_once('=')?;
        let name = name.trim_end();
        let value = value.trim_start();
        if !is_token(name) || value.is_empty() {
            return None;
        }
        let valid_value = if let Some(inner) = value.strip_prefix('"') {
            // Simple quoted-string: must be properly terminated with no escapes/controls/quotes.
            !inner.is_empty()
                && inner.ends_with('"')
                && inner[..inner.len() - 1]
                    .bytes()
                    .all(|b| b.is_ascii_graphic() && b != b'"' && b != b'\\')
        } else {
            is_token(value)
        };
        if !valid_value {
            return None;
        }
    }

    Some(essence)
}

pub fn resolve_asset_mime(raw: &str) -> ResolvedAssetMime {
    // Never reflect raw stored text into headers: only static allowlisted values are returned.
    let Some(essence) = validate_mime_value(raw) else {
        return ResolvedAssetMime {
            content_type: DOWNLOAD_CONTENT_TYPE,
            inline: false,
        };
    };

    if let Some(safe) = SAFE_INLINE_IMAGE_MIMES
        .iter()
        .find(|mime| **mime == essence.as_str())
    {
        let safe: &'static str = safe;
        if HeaderValue::from_str(safe).is_ok() {
            return ResolvedAssetMime {
                content_type: safe,
                inline: true,
            };
        }
    }

    ResolvedAssetMime {
        content_type: DOWNLOAD_CONTENT_TYPE,
        inline: false,
    }
}

/// Build a plain-text error response without fallible builder chains (never returns an accidental
/// empty 200).
fn plain_response(status: StatusCode, body: &[u8]) -> Response<Vec<u8>> {
    let mut resp = Response::new(body.to_vec());
    *resp.status_mut() = status;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn asset_response(
    content_type: &'static str,
    inline: bool,
    content_len: usize,
    etag: Option<&str>,
    body: Vec<u8>,
) -> Response<Vec<u8>> {
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    // `content_type` is either a static allowlisted MIME or the static octet-stream fallback.
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    if let Ok(value) = HeaderValue::from_str(&content_len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, value);
    }
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    if let Some(etag) = etag {
        if let Ok(value) = HeaderValue::from_str(&format!("\"{etag}\"")) {
            headers.insert(header::ETAG, value);
        }
    }
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static(if inline { "inline" } else { "attachment" }),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    resp
}

/// Handle `nb-asset://localhost/<sha256>` custom protocol requests by reading directly from SQLite `asset_blobs`.
pub fn handle_asset_request(
    store: &Arc<Mutex<Option<NotebookStore>>>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let method = request.method().clone();

    if method == Method::OPTIONS {
        let mut resp = Response::new(Vec::new());
        *resp.status_mut() = StatusCode::NO_CONTENT;
        let headers = resp.headers_mut();
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("*"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD, OPTIONS"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("*"),
        );
        headers.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("86400"),
        );
        return resp;
    }

    if method != Method::GET && method != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, b"Method Not Allowed");
    }

    let Some(hash) = extract_asset_hash(request.uri()) else {
        return plain_response(StatusCode::BAD_REQUEST, b"Invalid asset hash");
    };

    let blob_res = {
        let Ok(guard) = store.lock() else {
            return plain_response(StatusCode::INTERNAL_SERVER_ERROR, b"Store lock poisoned");
        };
        let Some(ref store) = *guard else {
            return plain_response(StatusCode::SERVICE_UNAVAILABLE, b"Store closed");
        };
        store.get_asset(&hash)
    };

    match blob_res {
        Ok(blob) => {
            let resolved = resolve_asset_mime(&blob.meta.mime);
            let content_len = blob.data.len();
            let etag = blob.meta.hash;
            let body = if method == Method::HEAD {
                Vec::new()
            } else {
                blob.data
            };
            asset_response(
                resolved.content_type,
                resolved.inline,
                content_len,
                Some(etag.as_str()),
                body,
            )
        }
        Err(CoreError::AssetNotFound { .. }) => {
            plain_response(StatusCode::NOT_FOUND, b"Asset not found")
        }
        Err(err) => plain_response(StatusCode::INTERNAL_SERVER_ERROR, err.to_string().as_bytes()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn serve_with_mime(payload: &[u8], mime: &str, method: Method) -> Response<Vec<u8>> {
        let mut store = NotebookStore::open_in_memory().unwrap();
        let meta = store.put_asset(payload, mime, Some("asset.bin")).unwrap();
        let shared = Arc::new(Mutex::new(Some(store)));
        let req = Request::builder()
            .method(method)
            .uri(format!("nb-asset://localhost/{}", meta.hash))
            .body(Vec::new())
            .unwrap();
        handle_asset_request(&shared, req)
    }

    #[test]
    fn extracts_hash_from_supported_uri_forms() {
        let u1: Uri = "nb-asset://localhost/abc123def456".parse().unwrap();
        assert_eq!(extract_asset_hash(&u1).as_deref(), Some("abc123def456"));

        let u2: Uri = "http://nb-asset.localhost/deadbeef01.png?v=1".parse().unwrap();
        assert_eq!(extract_asset_hash(&u2).as_deref(), Some("deadbeef01"));

        let u3: Uri = "nb-asset://cafebabe99".parse().unwrap();
        assert_eq!(extract_asset_hash(&u3).as_deref(), Some("cafebabe99"));

        let bad: Uri = "nb-asset://localhost/".parse().unwrap();
        assert_eq!(extract_asset_hash(&bad), None);
    }

    #[test]
    fn serves_blob_from_sqlite_with_mime_and_cache_headers() {
        let mut store = NotebookStore::open_in_memory().unwrap();
        let payload = b"\x89PNG\r\n\x1a\nfake-png-bytes";
        let meta = store
            .put_asset(payload, "image/png", Some("shot.png"))
            .unwrap();
        let shared = Arc::new(Mutex::new(Some(store)));

        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("nb-asset://localhost/{}", meta.hash))
            .body(Vec::new())
            .unwrap();
        let resp = handle_asset_request(&shared, req);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );
        assert_eq!(
            resp.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "inline"
        );
        assert_eq!(
            resp.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert!(resp
            .headers()
            .get(header::CACHE_CONTROL)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("immutable"));
        assert_eq!(resp.body().as_slice(), payload);

        let missing = Request::builder()
            .method(Method::GET)
            .uri("nb-asset://localhost/0000000000000000")
            .body(Vec::new())
            .unwrap();
        let missing_resp = handle_asset_request(&shared, missing);
        assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);
        assert!(!missing_resp.body().is_empty());
        assert_eq!(
            missing_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/plain; charset=utf-8"
        );
    }

    #[test]
    fn safe_raster_images_render_inline_with_normalized_mime() {
        let cases: &[(&str, &str, &[u8])] = &[
            ("image/png", "image/png", b"png-bytes-1"),
            ("IMAGE/JPEG; charset=binary", "image/jpeg", b"jpeg-bytes-2"),
            ("image/gif", "image/gif", b"gif-bytes-3"),
            ("image/webp", "image/webp", b"webp-bytes-4"),
            ("image/avif", "image/avif", b"avif-bytes-5"),
            ("image/bmp", "image/bmp", b"bmp-bytes-6"),
            ("image/x-icon", "image/x-icon", b"ico-bytes-7"),
        ];
        for (stored_mime, expected_mime, payload) in cases {
            let resp = serve_with_mime(payload, stored_mime, Method::GET);
            assert_eq!(resp.status(), StatusCode::OK, "mime {stored_mime}");
            assert_eq!(
                resp.headers().get(header::CONTENT_TYPE).unwrap(),
                *expected_mime,
                "mime {stored_mime}"
            );
            assert_eq!(
                resp.headers().get(header::CONTENT_DISPOSITION).unwrap(),
                "inline",
                "mime {stored_mime}"
            );
            assert_eq!(
                resp.headers().get("x-content-type-options").unwrap(),
                "nosniff"
            );
            assert_eq!(resp.body().as_slice(), *payload, "mime {stored_mime}");
            assert_eq!(
                resp.headers().get(header::CONTENT_LENGTH).unwrap(),
                payload.len().to_string().as_str()
            );
        }
    }

    #[test]
    fn active_mime_types_are_never_served_inline() {
        let payload = b"<script>alert('xss')</script><svg onload=alert(1)>";
        let active_mimes = [
            "text/html",
            "TEXT/HTML; charset=utf-8",
            "image/svg+xml",
            "image/svg+xml; charset=utf-8",
            "application/xhtml+xml",
            "application/xml",
            "text/xml",
            "application/javascript",
            "text/javascript",
            "application/pdf",
            "application/octet-stream; x=<script>",
        ];
        for mime in active_mimes {
            let resp = serve_with_mime(payload, mime, Method::GET);
            assert_eq!(resp.status(), StatusCode::OK, "mime {mime}");
            assert_eq!(
                resp.headers().get(header::CONTENT_TYPE).unwrap(),
                "application/octet-stream",
                "mime {mime} must be downgraded"
            );
            assert_eq!(
                resp.headers().get(header::CONTENT_DISPOSITION).unwrap(),
                "attachment",
                "mime {mime} must download as attachment"
            );
            assert_eq!(
                resp.headers().get("x-content-type-options").unwrap(),
                "nosniff"
            );
            assert_eq!(resp.body().as_slice(), payload, "mime {mime}");
        }
    }

    #[test]
    fn malformed_mime_falls_back_without_header_injection_or_empty_200() {
        let payload = b"raw-bytes-must-survive";
        let malformed_mimes = [
            "not a mime",
            "image/png\r\nX-Injected: yes",
            "text/html\r\n\r\n<script>alert(1)</script>",
            "image/png; charset=\"bad\r\n",
            "image/png/extra",
            "/",
            "image/",
            "/png",
            "image/png;\u{7f}",
            "image/png; charset=utf-8",
        ];
        for mime in malformed_mimes {
            let resp = serve_with_mime(payload, mime, Method::GET);
            // Last item with a harmless parameter normalizes to image/png; all others downgrade.
            if mime == "image/png; charset=utf-8" {
                assert_eq!(resp.status(), StatusCode::OK);
                assert_eq!(resp.headers().get(header::CONTENT_TYPE).unwrap(), "image/png");
                assert_eq!(resp.headers().get(header::CONTENT_DISPOSITION).unwrap(), "inline");
                assert_eq!(resp.body().as_slice(), payload);
                continue;
            }
            assert_eq!(resp.status(), StatusCode::OK, "mime {mime:?}");
            assert_eq!(
                resp.headers().get(header::CONTENT_TYPE).unwrap(),
                "application/octet-stream",
                "mime {mime:?} must fall back"
            );
            assert_eq!(
                resp.headers().get(header::CONTENT_DISPOSITION).unwrap(),
                "attachment",
                "mime {mime:?}"
            );
            assert!(resp.headers().get("x-injected").is_none(), "mime {mime:?}");
            assert_eq!(resp.body().as_slice(), payload, "mime {mime:?} must not be an empty 200");
        }

        // Empty/missing/active values resolve to the non-executable fallback as well.
        assert_eq!(
            resolve_asset_mime(""),
            ResolvedAssetMime {
                content_type: "application/octet-stream",
                inline: false
            }
        );
        assert_eq!(
            resolve_asset_mime("   "),
            ResolvedAssetMime {
                content_type: "application/octet-stream",
                inline: false
            }
        );
        for mime in ["text/html", "image/svg+xml", "application/xhtml+xml", "image/png\r\nX: y"] {
            let resolved = resolve_asset_mime(mime);
            assert_eq!(resolved.content_type, "application/octet-stream", "mime {mime:?}");
            assert!(!resolved.inline, "mime {mime:?}");
        }
    }

    #[test]
    fn head_requests_keep_headers_and_omit_body_for_downgraded_assets() {
        let payload = b"<html>not executable</html>";
        let resp = serve_with_mime(payload, "text/html", Method::HEAD);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/octet-stream"
        );
        assert_eq!(
            resp.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "attachment"
        );
        assert_eq!(
            resp.headers().get(header::CONTENT_LENGTH).unwrap(),
            payload.len().to_string().as_str()
        );
        assert!(resp.body().is_empty());
    }
}
