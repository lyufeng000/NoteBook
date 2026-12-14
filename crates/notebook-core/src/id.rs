use chrono::Utc;
use rand::Rng;

const ALPHABET: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
const SHORT_ID_LEN: usize = 8;

/// Generate a URL-safe, lowercase, unambiguous short ID with prefix (e.g. `pg_k9x2m4q1`).
pub fn new_short_id(prefix: &str) -> String {
    let mut rng = rand::thread_rng();
    let mut out = String::with_capacity(prefix.len() + 1 + SHORT_ID_LEN);
    out.push_str(prefix);
    out.push('_');
    for _ in 0..SHORT_ID_LEN {
        let idx = rng.gen_range(0..ALPHABET.len());
        out.push(ALPHABET[idx] as char);
    }
    out
}

pub fn new_group_id() -> String {
    new_short_id("gp")
}

pub fn new_page_id() -> String {
    new_short_id("pg")
}

pub fn new_block_id() -> String {
    new_short_id("bk")
}

pub fn new_snapshot_id() -> String {
    new_short_id("sn")
}

/// Current UTC Unix timestamp in milliseconds.
pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// Compute a fractional sort order between two optional neighbors without overflow.
pub fn midpoint_sort_order(prev: Option<f64>, next: Option<f64>) -> f64 {
    let prev = prev.filter(|v| v.is_finite());
    let next = next.filter(|v| v.is_finite());
    match (prev, next) {
        (None, None) => 1000.0,
        (Some(p), None) => p + 1000.0,
        (None, Some(n)) => n - 1000.0,
        (Some(p), Some(n)) => p + (n - p) * 0.5,
    }
}
