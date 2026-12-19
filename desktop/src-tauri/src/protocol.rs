use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use notebook_core::{CoreError, NotebookStore};
use tauri::http::{
    header, HeaderName, HeaderValue, Method, Request, Response, StatusCode, Uri,
};

/// Custom URI scheme registered with Tauri 2 for serving binary assets directly from SQLite `asset_blobs`.
pub const ASSET_PROTOCOL: &str = "nb-asset";

/// Custom URI scheme registered with Tauri 2 for serving isolated HTML embed previews
/// with their own HTTP Content-Security-Policy header (independent of the main window's strict CSP).
pub const EMBED_PROTOCOL: &str = "nb-embed";

/// Maximum number of in-memory HTML embed preview documents retained simultaneously (LRU evicted).
const MAX_EMBED_PREVIEW_ENTRIES: usize = 128;

/// Independent HTTP CSP header for offline HTML embed previews (`allow_external_cdn == false`).
pub const EMBED_CSP_OFFLINE: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:1420 http://127.0.0.1:1420;";

/// Independent HTTP CSP header for HTML embed previews with external CDN access enabled (`allow_external_cdn == true`).
pub const EMBED_CSP_EXTERNAL_CDN: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: https:; style-src 'unsafe-inline' https:; img-src data: blob: https: http:; font-src data: https:; media-src data: blob: https:; connect-src https:; form-action 'none'; base-uri 'none'; frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:1420 http://127.0.0.1:1420;";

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

const ALLOWED_CORS_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
    "nb-asset://localhost",
    "http://nb-asset.localhost",
];

fn allowed_cors_origin(request: &Request<Vec<u8>>) -> Option<HeaderValue> {
    let raw = request.headers().get(header::ORIGIN)?.to_str().ok()?.trim();
    if ALLOWED_CORS_ORIGINS.iter().any(|o| raw.eq_ignore_ascii_case(o)) {
        HeaderValue::from_str(raw).ok()
    } else {
        None
    }
}

fn if_none_match_hits(request: &Request<Vec<u8>>, etag_hash: &str) -> bool {
    let Some(raw) = request
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    raw.split(',').any(|token| {
        let trimmed = token.trim();
        let trimmed = trimmed.strip_prefix("W/").unwrap_or(trimmed).trim();
        let unquoted = trimmed.trim_matches('"');
        unquoted == "*" || unquoted.eq_ignore_ascii_case(etag_hash)
    })
}

/// Build a plain-text error response without fallible builder chains (never returns an accidental
/// empty 200).
fn plain_response(
    status: StatusCode,
    body: &[u8],
    origin: Option<&HeaderValue>,
) -> Response<Vec<u8>> {
    let mut resp = Response::new(body.to_vec());
    *resp.status_mut() = status;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    if let Some(orig) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, orig.clone());
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    }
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
    origin: Option<&HeaderValue>,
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
    if let Some(orig) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, orig.clone());
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    }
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
    let origin = allowed_cors_origin(&request);

    if method == Method::OPTIONS {
        let mut resp = Response::new(Vec::new());
        *resp.status_mut() = StatusCode::NO_CONTENT;
        let headers = resp.headers_mut();
        if let Some(ref orig) = origin {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, orig.clone());
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        }
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD, OPTIONS"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("If-None-Match, Content-Type"),
        );
        headers.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("86400"),
        );
        return resp;
    }

    if method != Method::GET && method != Method::HEAD {
        return plain_response(
            StatusCode::METHOD_NOT_ALLOWED,
            b"Method Not Allowed",
            origin.as_ref(),
        );
    }

    let Some(hash) = extract_asset_hash(request.uri()) else {
        return plain_response(StatusCode::BAD_REQUEST, b"Invalid asset hash", origin.as_ref());
    };

    enum FetchOutcome {
        NotModified { etag: String },
        Head { mime: String, size_bytes: usize, etag: String },
        Blob { mime: String, etag: String, data: Vec<u8> },
    }

    let outcome = {
        let Ok(guard) = store.lock() else {
            return plain_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                b"Store lock poisoned",
                origin.as_ref(),
            );
        };
        let Some(ref store) = *guard else {
            return plain_response(
                StatusCode::SERVICE_UNAVAILABLE,
                b"Store closed",
                origin.as_ref(),
            );
        };
        store.get_asset_meta(&hash).and_then(|meta| {
            if if_none_match_hits(&request, &meta.hash) {
                return Ok(FetchOutcome::NotModified { etag: meta.hash });
            }
            if method == Method::HEAD {
                return Ok(FetchOutcome::Head {
                    mime: meta.mime,
                    size_bytes: meta.size_bytes.max(0) as usize,
                    etag: meta.hash,
                });
            }
            let blob = store.get_asset(&hash)?;
            Ok(FetchOutcome::Blob {
                mime: blob.meta.mime,
                etag: blob.meta.hash,
                data: blob.data,
            })
        })
    };

    match outcome {
        Ok(FetchOutcome::NotModified { etag }) => {
            let mut resp = Response::new(Vec::new());
            *resp.status_mut() = StatusCode::NOT_MODIFIED;
            let headers = resp.headers_mut();
            if let Ok(value) = HeaderValue::from_str(&format!("\"{etag}\"")) {
                headers.insert(header::ETAG, value);
            }
            headers.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
            if let Some(ref orig) = origin {
                headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, orig.clone());
                headers.insert(header::VARY, HeaderValue::from_static("Origin"));
            }
            resp
        }
        Ok(FetchOutcome::Head {
            mime,
            size_bytes,
            etag,
        }) => {
            let resolved = resolve_asset_mime(&mime);
            asset_response(
                resolved.content_type,
                resolved.inline,
                size_bytes,
                Some(etag.as_str()),
                origin.as_ref(),
                Vec::new(),
            )
        }
        Ok(FetchOutcome::Blob { mime, etag, data }) => {
            let resolved = resolve_asset_mime(&mime);
            let content_len = data.len();
            asset_response(
                resolved.content_type,
                resolved.inline,
                content_len,
                Some(etag.as_str()),
                origin.as_ref(),
                data,
            )
        }
        Err(CoreError::AssetNotFound { .. }) => {
            plain_response(StatusCode::NOT_FOUND, b"Asset not found", origin.as_ref())
        }
        Err(err) => plain_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            err.to_string().as_bytes(),
            origin.as_ref(),
        ),
    }
}

/// Build a platform-appropriate isolated preview URL pointing to our `nb-embed` custom protocol.
pub fn embed_url(token: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://{EMBED_PROTOCOL}.localhost/{token}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{EMBED_PROTOCOL}://localhost/{token}")
    }
}

/// Extract a valid 16..=64 ASCII hex token from `nb-embed://localhost/<token>`,
/// `http://nb-embed.localhost/<token>`, or `nb-embed://<token>`.
pub fn extract_embed_token(uri: &Uri) -> Option<String> {
    let raw_path = uri.path().trim_matches('/');
    let candidate = if !raw_path.is_empty() {
        if raw_path.contains('/') {
            return None;
        }
        raw_path
    } else {
        match uri.host() {
            Some(h)
                if !h.eq_ignore_ascii_case("localhost")
                    && !h.eq_ignore_ascii_case("nb-embed.localhost") =>
            {
                h
            }
            _ => return None,
        }
    };
    let token = candidate.trim();
    if !(16..=64).contains(&token.len()) {
        return None;
    }
    if !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(token.to_ascii_lowercase())
}

#[derive(Debug, Clone)]
pub struct HtmlEmbedPreviewEntry {
    pub html: String,
    pub allow_external_cdn: bool,
    last_access_seq: u64,
}

/// Thread-safe in-memory registry backing the `nb-embed` isolated HTML preview protocol.
/// Caps retained documents at 128 entries using LRU eviction.
#[derive(Debug, Default)]
pub struct HtmlEmbedPreviewStore {
    entries: Mutex<HashMap<String, HtmlEmbedPreviewEntry>>,
    seq: AtomicU64,
}

impl HtmlEmbedPreviewStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn generate_token(&self) -> String {
        let seq = self.next_seq();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seed = format!(
            "{}-{}-{}-{}-{seq}-{now}-{}",
            notebook_core::id::new_short_id("e1"),
            notebook_core::id::new_short_id("e2"),
            notebook_core::id::new_short_id("e3"),
            notebook_core::id::new_short_id("e4"),
            std::process::id(),
        );
        let digest = notebook_core::sha256_hex(seed.as_bytes());
        digest[..32].to_string()
    }

    /// Register an HTML preview document and return `(token, platform_embed_url)`.
    pub fn register(&self, html: String, allow_external_cdn: bool) -> (String, String) {
        let mut token = self.generate_token();
        let access_seq = self.next_seq();
        if let Ok(mut map) = self.entries.lock() {
            while map.contains_key(&token) {
                token = self.generate_token();
            }
            while map.len() >= MAX_EMBED_PREVIEW_ENTRIES {
                let oldest_key = map
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_access_seq)
                    .map(|(k, _)| k.clone());
                if let Some(key) = oldest_key {
                    map.remove(&key);
                } else {
                    break;
                }
            }
            map.insert(
                token.clone(),
                HtmlEmbedPreviewEntry {
                    html,
                    allow_external_cdn,
                    last_access_seq: access_seq,
                },
            );
        }
        let url = embed_url(&token);
        (token, url)
    }

    /// Remove a previously registered HTML preview document by token.
    pub fn unregister(&self, token: &str) {
        let normalized = token.trim().to_ascii_lowercase();
        if normalized.is_empty() {
            return;
        }
        if let Ok(mut map) = self.entries.lock() {
            map.remove(&normalized);
        }
    }

    /// Read a registered HTML preview document by token and refresh its LRU recency.
    pub fn get(&self, token: &str) -> Option<HtmlEmbedPreviewEntry> {
        let normalized = token.trim().to_ascii_lowercase();
        if normalized.is_empty() {
            return None;
        }
        let access_seq = self.next_seq();
        let mut map = self.entries.lock().ok()?;
        let entry = map.get_mut(&normalized)?;
        entry.last_access_seq = access_seq;
        Some(entry.clone())
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.lock().map(|m| m.len()).unwrap_or(0)
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Handle `nb-embed` custom protocol requests, serving each registered HTML document with its
/// own independent HTTP `Content-Security-Policy` header so iframe scripts and ResizeObserver
/// auto-height work in production bundles while the main window keeps strict `script-src 'self'`.
pub fn handle_embed_request(
    store: &HtmlEmbedPreviewStore,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    if *request.method() != Method::GET {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, b"Method Not Allowed", None);
    }

    let Some(token) = extract_embed_token(request.uri()) else {
        return plain_response(StatusCode::NOT_FOUND, b"Preview not found", None);
    };

    let Some(entry) = store.get(&token) else {
        return plain_response(StatusCode::NOT_FOUND, b"Preview not found", None);
    };

    let csp = if entry.allow_external_cdn {
        EMBED_CSP_EXTERNAL_CDN
    } else {
        EMBED_CSP_OFFLINE
    };

    let mut resp = Response::new(entry.html.into_bytes());
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(csp),
    );
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    fn serve_with_mime(payload: &[u8], mime: &str, method: Method) -> Response<Vec<u8>> {
        let store = NotebookStore::open_in_memory().unwrap();
        let hash = notebook_core::sha256_hex(payload);
        store
            .db()
            .conn()
            .execute(
                "INSERT INTO asset_blobs (hash, mime, filename, size_bytes, data, created_at)
                 VALUES (?1, ?2, 'asset.bin', ?3, ?4, 0)",
                (&hash, mime, payload.len() as i64, payload),
            )
            .unwrap();
        let shared = Arc::new(Mutex::new(Some(store)));
        let req = Request::builder()
            .method(method)
            .uri(format!("nb-asset://localhost/{hash}"))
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

    #[test]
    fn etag_if_none_match_returns_304_and_cors_only_allows_known_origins() {
        let mut store = NotebookStore::open_in_memory().unwrap();
        let payload = b"png-data-cache-check";
        let meta = store.put_asset(payload, "image/png", Some("c.png")).unwrap();
        let shared = Arc::new(Mutex::new(Some(store)));

        let req_allowed = Request::builder()
            .method(Method::GET)
            .uri(format!("nb-asset://localhost/{}", meta.hash))
            .header(header::ORIGIN, "http://tauri.localhost")
            .header(header::IF_NONE_MATCH, format!("\"{}\"", meta.hash))
            .body(Vec::new())
            .unwrap();
        let resp_allowed = handle_asset_request(&shared, req_allowed);
        assert_eq!(resp_allowed.status(), StatusCode::NOT_MODIFIED);
        assert!(resp_allowed.body().is_empty());
        assert_eq!(
            resp_allowed.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
            "http://tauri.localhost"
        );

        let req_evil = Request::builder()
            .method(Method::GET)
            .uri(format!("nb-asset://localhost/{}", meta.hash))
            .header(header::ORIGIN, "https://evil.example")
            .body(Vec::new())
            .unwrap();
        let resp_evil = handle_asset_request(&shared, req_evil);
        assert_eq!(resp_evil.status(), StatusCode::OK);
        assert!(
            resp_evil
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "disallowed Origin must not receive ACAO"
        );
    }

    #[test]
    fn embed_protocol_serves_independent_csp_and_enforces_method_and_token_validation() {
        let store = HtmlEmbedPreviewStore::new();
        let offline_html = "<!doctype html><script>parent.postMessage('hi','*')</script>";
        let (offline_tok, offline_url) = store.register(offline_html.to_string(), false);
        assert_eq!(offline_tok.len(), 32);
        assert!(offline_tok.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(offline_url.contains(&offline_tok));

        // Offline preview response headers + strict offline CSP (no external https: in script/connect)
        let req_offline = Request::builder()
            .method(Method::GET)
            .uri(format!("http://nb-embed.localhost/{offline_tok}"))
            .body(Vec::new())
            .unwrap();
        let resp_offline = handle_embed_request(&store, req_offline);
        assert_eq!(resp_offline.status(), StatusCode::OK);
        assert_eq!(
            resp_offline.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            resp_offline.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert_eq!(
            resp_offline.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert_eq!(
            resp_offline.headers().get("referrer-policy").unwrap(),
            "no-referrer"
        );
        let offline_csp = resp_offline
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(offline_csp, EMBED_CSP_OFFLINE);
        assert!(offline_csp.contains("script-src 'unsafe-inline' 'unsafe-eval' blob:;"));
        assert!(offline_csp.contains("connect-src 'none';"));
        assert_eq!(resp_offline.body().as_slice(), offline_html.as_bytes());

        // External CDN preview permits https: scripts/styles/connect
        let cdn_html = "<!doctype html><script src=\"https://cdn.example/lib.js\"></script>";
        let (cdn_tok, _) = store.register(cdn_html.to_string(), true);
        let req_cdn = Request::builder()
            .method(Method::GET)
            .uri(format!("nb-embed://localhost/{cdn_tok}"))
            .body(Vec::new())
            .unwrap();
        let resp_cdn = handle_embed_request(&store, req_cdn);
        assert_eq!(resp_cdn.status(), StatusCode::OK);
        let cdn_csp = resp_cdn
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(cdn_csp, EMBED_CSP_EXTERNAL_CDN);
        assert!(cdn_csp.contains("script-src 'unsafe-inline' 'unsafe-eval' blob: https:;"));
        assert!(cdn_csp.contains("connect-src https:;"));
        assert_eq!(resp_cdn.body().as_slice(), cdn_html.as_bytes());

        // Non-GET methods are rejected with 405
        for method in [Method::POST, Method::HEAD, Method::PUT, Method::OPTIONS] {
            let req = Request::builder()
                .method(method.clone())
                .uri(format!("http://nb-embed.localhost/{offline_tok}"))
                .body(Vec::new())
                .unwrap();
            let resp = handle_embed_request(&store, req);
            assert_eq!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "method {method} must be rejected"
            );
        }

        // Unregistered, missing, or malformed tokens return 404 plain text
        store.unregister(&offline_tok);
        for bad_uri in [
            format!("http://nb-embed.localhost/{offline_tok}"),
            "http://nb-embed.localhost/0123456789abcdef0123456789abcdef".to_string(),
            "http://nb-embed.localhost/short".to_string(),
            "http://nb-embed.localhost/not-valid-hex-token-1234".to_string(),
            format!("http://nb-embed.localhost/{cdn_tok}/extra"),
        ] {
            let req = Request::builder()
                .method(Method::GET)
                .uri(bad_uri.as_str())
                .body(Vec::new())
                .unwrap();
            let resp = handle_embed_request(&store, req);
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "uri {bad_uri}");
            assert_eq!(
                resp.headers().get(header::CONTENT_TYPE).unwrap(),
                "text/plain; charset=utf-8"
            );
        }
    }

    #[test]
    fn embed_preview_store_caps_entries_at_128_with_lru_eviction() {
        let store = HtmlEmbedPreviewStore::new();
        let (first_tok, _) = store.register("<p>0</p>".to_string(), false);
        let (second_tok, _) = store.register("<p>1</p>".to_string(), false);
        for i in 2..MAX_EMBED_PREVIEW_ENTRIES {
            let _ = store.register(format!("<p>{i}</p>"), false);
        }
        assert_eq!(store.len(), MAX_EMBED_PREVIEW_ENTRIES);

        // Touch `first_tok` so `second_tok` becomes the least recently used entry.
        assert!(store.get(&first_tok).is_some());

        let (newest_tok, _) = store.register("<p>overflow</p>".to_string(), false);
        assert_eq!(store.len(), MAX_EMBED_PREVIEW_ENTRIES);
        assert!(store.get(&first_tok).is_some(), "recently read entry must survive LRU eviction");
        assert!(store.get(&second_tok).is_none(), "least recently used entry must be evicted");
        assert!(store.get(&newest_tok).is_some());
    }
}
