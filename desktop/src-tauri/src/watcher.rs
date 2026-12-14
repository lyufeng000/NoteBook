use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notebook_core::NotebookStore;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// Event emitted to the frontend whenever an external process (e.g. `nb` CLI) commits changes to `notebook.nb`.
pub const DB_CHANGED_EVENT: &str = "nb://db-changed";

const SLEEP_SLICE: Duration = Duration::from_millis(150);
const POLL_INTERVAL: Duration = Duration::from_millis(750);
const MIN_EMIT_INTERVAL: Duration = Duration::from_millis(300);

#[derive(Debug, Clone, Serialize)]
pub struct DbChangedPayload {
    pub page_ids: Vec<String>,
}

/// Snapshot of active page versions `(version, updated_at)` used to identify which specific
/// pages were modified by an external CLI write.
type PageVersionMap = HashMap<String, (i64, i64)>;

fn snapshot_page_versions(store: &NotebookStore) -> PageVersionMap {
    match store.list_pages(false) {
        Ok(pages) => pages
            .into_iter()
            .map(|p| (p.id, (p.version, p.updated_at)))
            .collect(),
        Err(_) => HashMap::new(),
    }
}

fn diff_page_versions(prev: &PageVersionMap, next: &PageVersionMap) -> Vec<String> {
    let mut changed = Vec::new();
    for (id, sig) in next {
        if prev.get(id) != Some(sig) {
            changed.push(id.clone());
        }
    }
    for id in prev.keys() {
        if !next.contains_key(id) {
            changed.push(id.clone());
        }
    }
    changed.sort();
    changed
}

/// Background watcher monitoring SQLite `PRAGMA data_version` on the shared store connection.
///
/// SQLite only increments `PRAGMA data_version` when *another* connection (such as `nb.exe` CLI)
/// modifies the database; writes made on the desktop connection itself do not bump `data_version`,
/// eliminating spurious self-refresh loops.
pub struct DbWatcher {
    stop: Arc<AtomicBool>,
    enabled: Arc<AtomicBool>,
    page_versions: Arc<Mutex<PageVersionMap>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl DbWatcher {
    pub fn start(
        app: AppHandle,
        store: Arc<Mutex<Option<NotebookStore>>>,
        hot_reload_enabled: bool,
    ) -> Self {
        Self::start_with_emitter(store, hot_reload_enabled, move |event, payload| {
            let _ = app.emit(event, payload);
        })
    }

    /// Testable constructor with an injectable event sink instead of a concrete Tauri handle.
    pub fn start_with_emitter<F>(
        store: Arc<Mutex<Option<NotebookStore>>>,
        hot_reload_enabled: bool,
        emit: F,
    ) -> Self
    where
        F: Fn(&str, DbChangedPayload) + Send + 'static,
    {
        let stop = Arc::new(AtomicBool::new(false));
        let enabled = Arc::new(AtomicBool::new(hot_reload_enabled));

        let (initial_version, initial_pages) = {
            if let Ok(guard) = store.lock() {
                if let Some(ref s) = *guard {
                    (s.data_version().unwrap_or(0), snapshot_page_versions(s))
                } else {
                    (0, HashMap::new())
                }
            } else {
                (0, HashMap::new())
            }
        };

        let page_versions = Arc::new(Mutex::new(initial_pages));

        let stop_bg = Arc::clone(&stop);
        let enabled_bg = Arc::clone(&enabled);
        let pages_bg = Arc::clone(&page_versions);
        let store_bg = Arc::clone(&store);

        let handle = thread::Builder::new()
            .name("nb-db-watcher".to_string())
            .spawn(move || {
                let mut last_data_version = initial_version;
                let mut last_poll = Instant::now();
                let mut last_emit = Instant::now() - MIN_EMIT_INTERVAL;

                while !stop_bg.load(Ordering::Acquire) {
                    thread::sleep(SLEEP_SLICE);
                    if stop_bg.load(Ordering::Acquire) {
                        break;
                    }
                    if last_poll.elapsed() < POLL_INTERVAL {
                        continue;
                    }
                    last_poll = Instant::now();

                    if !enabled_bg.load(Ordering::Relaxed) {
                        continue;
                    }

                    let poll_result = {
                        let Ok(guard) = store_bg.lock() else {
                            break;
                        };
                        let Some(ref s) = *guard else {
                            break;
                        };
                        match s.data_version() {
                            Ok(ver) if ver != last_data_version => {
                                let next_pages = snapshot_page_versions(s);
                                Some((ver, next_pages))
                            }
                            _ => None,
                        }
                    };

                    if let Some((new_ver, next_pages)) = poll_result {
                        last_data_version = new_ver;
                        let changed_ids = {
                            if let Ok(mut prev_guard) = pages_bg.lock() {
                                let diff = diff_page_versions(&prev_guard, &next_pages);
                                *prev_guard = next_pages;
                                diff
                            } else {
                                Vec::new()
                            }
                        };

                        if last_emit.elapsed() >= MIN_EMIT_INTERVAL {
                            last_emit = Instant::now();
                            emit(
                                DB_CHANGED_EVENT,
                                DbChangedPayload {
                                    page_ids: changed_ids,
                                },
                            );
                        }
                    }
                }
            })
            .ok();

        Self {
            stop,
            enabled,
            page_versions,
            handle: Mutex::new(handle),
        }
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Relaxed);
    }

    /// Update the local baseline after desktop's own mutations so subsequent external CLI writes
    /// report only the pages actually modified externally.
    pub fn record_page_state(&self, page_id: &str, version: i64, updated_at: i64) {
        if let Ok(mut map) = self.page_versions.lock() {
            map.insert(page_id.to_string(), (version, updated_at));
        }
    }

    /// Remove a deleted page from the baseline.
    pub fn remove_page_state(&self, page_id: &str) {
        if let Ok(mut map) = self.page_versions.lock() {
            map.remove(page_id);
        }
    }

    /// Synchronize the entire page baseline after bulk mutations (e.g. trash restore / delete group).
    pub fn sync_baseline(&self, store: &NotebookStore) {
        let next = snapshot_page_versions(store);
        if let Ok(mut map) = self.page_versions.lock() {
            *map = next;
        }
    }

    /// Gracefully stop and join the background watcher thread before closing SQLite.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        if let Ok(mut handle_guard) = self.handle.lock() {
            if let Some(handle) = handle_guard.take() {
                let _ = handle.join();
            }
        }
    }
}

impl Drop for DbWatcher {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notebook_core::{CreateGroupInput, CreatePageInput, PortablePaths};

    #[test]
    fn pragma_data_version_detects_external_writer_and_ignores_self_writes() {
        let dir = std::env::temp_dir().join(format!(
            "nb_watcher_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let paths = PortablePaths::from_base_dir(&dir);

        let mut desktop_store = NotebookStore::open_portable(paths.clone()).unwrap();
        let v0 = desktop_store.data_version().unwrap();

        // Self-write on desktop connection must NOT bump data_version
        let grp = desktop_store
            .create_group(CreateGroupInput {
                name: "Self".to_string(),
                sort_order: None,
            })
            .unwrap();
        let v1 = desktop_store.data_version().unwrap();
        assert_eq!(v0, v1, "same-connection write must not bump data_version");

        // External connection (simulating `nb` CLI) commits a write
        let mut cli_store = NotebookStore::open_portable(paths.clone()).unwrap();
        let _page = cli_store
            .create_page(CreatePageInput {
                name: "From CLI".to_string(),
                group_id: grp.id.clone(),
                parent_id: None,
                sort_order: None,
                icon: None,
                full_width: None,
            })
            .unwrap();
        drop(cli_store);

        let v2 = desktop_store.data_version().unwrap();
        assert_ne!(
            v1, v2,
            "external CLI write must increment PRAGMA data_version"
        );

        drop(desktop_store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
