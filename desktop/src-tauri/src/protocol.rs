use std::sync::{Arc, Mutex};

use notebook_core::{CoreError, NotebookStore};
use tauri::http::{header, Method, Request, Response, StatusCode, Uri};

/// Custom URI scheme registered with Tauri 2 for serving binary assets directly from SQLite `asset_blobs`.
pub const ASSET_PROTOCOL: &str = "nb-asset";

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

fn plain_response(status: StatusCode, body: &[u8]) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body.to_vec())
        .unwrap_or_else(|_| Response::new(body.to_vec()))
}

/// Handle `nb-asset://localhost/<sha256>` custom protocol requests by reading directly from SQLite `asset_blobs`.
pub fn handle_asset_request(
    store: &Arc<Mutex<Option<NotebookStore>>>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let method = request.method().clone();

    if method == Method::OPTIONS {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "*")
            .header(header::ACCESS_CONTROL_MAX_AGE, "86400")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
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
            let mime = if blob.meta.mime.trim().is_empty() {
                "application/octet-stream"
            } else {
                blob.meta.mime.as_str()
            };
            let content_len = blob.data.len();
            let etag = format!("\"{}\"", blob.meta.hash);
            let body = if method == Method::HEAD {
                Vec::new()
            } else {
                blob.data
            };

            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                .header(header::CONTENT_LENGTH, content_len.to_string())
                .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
                .header(header::ETAG, etag)
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header("X-Content-Type-Options", "nosniff")
                .body(body)
                .unwrap_or_else(|_| Response::new(Vec::new()))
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
        assert_eq!(
            handle_asset_request(&shared, missing).status(),
            StatusCode::NOT_FOUND
        );
    }
}
