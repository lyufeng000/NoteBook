pub mod commands;
pub mod fonts;
pub mod protocol;
pub mod watcher;

use std::collections::{HashMap, HashSet};
#[cfg(any(debug_assertions, test))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notebook_core::{NotebookStore, PortablePaths, ThemeMode};
use tauri::webview::NewWindowResponse;
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, Theme, Url, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

use crate::watcher::DbWatcher;

/// Map NoteBook's persisted `ThemeMode` into Tauri's native window `Option<Theme>`:
/// - `Light`  -> `Some(Theme::Light)` (forces light native Windows title bar)
/// - `Dark`   -> `Some(Theme::Dark)` (forces dark native Windows title bar)
/// - `System` -> `None` (follows live OS dark/light mode)
pub fn to_tauri_theme(mode: ThemeMode) -> Option<Theme> {
    match mode {
        ThemeMode::Light => Some(Theme::Light),
        ThemeMode::Dark => Some(Theme::Dark),
        ThemeMode::System => None,
    }
}

/// Synchronize the main native window's title bar theme immediately at runtime.
pub fn apply_window_theme(app: &AppHandle, mode: ThemeMode) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_theme(to_tauri_theme(mode))
            .map_err(|err| format!("[WINDOW_THEME_ERROR] {err}"))?;

        #[cfg(target_os = "windows")]
        {
            let win_for_dwm = window.clone();
            let _ = window.run_on_main_thread(move || {
                sync_windows_titlebar_theme(&win_for_dwm, mode);
            });
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn windows_system_uses_dark_mode() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .and_then(|key| key.get_value::<u32, _>("AppsUseLightTheme"))
        .map(|val| val == 0)
        .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn sync_windows_titlebar_theme(window: &tauri::WebviewWindow, mode: ThemeMode) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let is_dark = match mode {
        ThemeMode::Light => false,
        ThemeMode::Dark => true,
        ThemeMode::System => windows_system_uses_dark_mode(),
    };
    let dark_flag: i32 = i32::from(is_dark);
    let raw_hwnd = hwnd.0;

    unsafe {
        // Primary Windows 10 20H1+ / Windows 11 attribute (20), fallback to Win10 1809–1909 (19).
        let hr = DwmSetWindowAttribute(
            raw_hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
            (&dark_flag as *const i32).cast(),
            core::mem::size_of::<i32>() as u32,
        );
        if hr < 0 {
            const DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1: u32 = 19;
            let _ = DwmSetWindowAttribute(
                raw_hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1,
                (&dark_flag as *const i32).cast(),
                core::mem::size_of::<i32>() as u32,
            );
        }
        let _ = SetWindowPos(
            raw_hwnd,
            core::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}

#[cfg(target_os = "windows")]
const EXE_ICON_RESOURCE_ID: u16 = 32512;

/// Owned Win32 `HICON` pair loaded from the multi-layer `icon.ico` embedded at resource `32512`,
/// kept alive while the main window and window class exist, and destroyed cleanly via `DestroyIcon`
/// only after all windows are destroyed (`RunEvent::Exit` / `AppState` drop).
#[cfg(target_os = "windows")]
struct WindowsWindowIcons {
    small: isize,
    big: isize,
}

#[cfg(target_os = "windows")]
impl Drop for WindowsWindowIcons {
    fn drop(&mut self) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, HICON};

        unsafe {
            if self.small != 0 {
                let _ = DestroyIcon(self.small as HICON);
            }
            if self.big != 0 {
                let _ = DestroyIcon(self.big as HICON);
            }
        }
    }
}

#[cfg(target_os = "windows")]
unsafe fn set_window_class_icon(
    hwnd: windows_sys::Win32::Foundation::HWND,
    index: windows_sys::Win32::UI::WindowsAndMessaging::GET_CLASS_LONG_INDEX,
    hicon: isize,
) {
    #[cfg(target_pointer_width = "64")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::SetClassLongPtrW;
        let _ = SetClassLongPtrW(hwnd, index, hicon);
    }
    #[cfg(target_pointer_width = "32")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::SetClassLongW;
        let _ = SetClassLongW(hwnd, index, hicon as i32);
    }
}

#[cfg(target_os = "windows")]
fn load_windows_exe_icon(resource_id: u16, cx: i32, cy: i32) -> Option<isize> {
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        LoadImageW, IMAGE_ICON, LR_DEFAULTCOLOR,
    };

    unsafe {
        let hinst = GetModuleHandleW(core::ptr::null());
        if hinst.is_null() {
            return None;
        }
        let handle = LoadImageW(
            hinst,
            resource_id as usize as *const u16,
            IMAGE_ICON,
            cx,
            cy,
            LR_DEFAULTCOLOR,
        );
        if handle.is_null() {
            None
        } else {
            Some(handle as isize)
        }
    }
}

/// Bind the main window's small (title bar) and big (taskbar / Alt+Tab) icons directly from the
/// multi-layer `icon.ico` embedded in `.exe` resource `32512` by `tauri-build`, updating both the
/// window (`WM_SETICON`) and window class (`GCLP_HICON` / `GCLP_HICONSM`) before the window is
/// first shown so Windows Shell never falls back to a stale Explorer icon cache.
///
/// This avoids Tauri's single-bitmap `default_window_icon()` downsampling so Windows picks the
/// dedicated 16/24/32px wide-gap small layers for `ICON_SMALL` and 32/48/64px layers for
/// `ICON_BIG`. Falls back to `fallback_icon` if `LoadImageW` returns null.
#[cfg(target_os = "windows")]
fn sync_windows_window_icons(
    window: &tauri::WebviewWindow,
    fallback_icon: Option<&tauri::image::Image<'_>>,
) -> Option<WindowsWindowIcons> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SendMessageW, GCLP_HICON, GCLP_HICONSM, ICON_BIG, ICON_SMALL, SM_CXICON,
        SM_CXSMICON, SM_CYICON, SM_CYSMICON, WM_SETICON,
    };

    let Ok(hwnd) = window.hwnd() else {
        if let Some(icon) = fallback_icon {
            let _ = window.set_icon(icon.clone());
        }
        return None;
    };
    let raw_hwnd = hwnd.0;

    let (small_icon, big_icon) = unsafe {
        let sm_cx = GetSystemMetrics(SM_CXSMICON);
        let sm_cy = GetSystemMetrics(SM_CYSMICON);
        let lg_cx = GetSystemMetrics(SM_CXICON);
        let lg_cy = GetSystemMetrics(SM_CYICON);

        (
            load_windows_exe_icon(EXE_ICON_RESOURCE_ID, sm_cx, sm_cy),
            load_windows_exe_icon(EXE_ICON_RESOURCE_ID, lg_cx, lg_cy),
        )
    };

    unsafe {
        if let Some(small) = small_icon {
            let _ = SendMessageW(raw_hwnd, WM_SETICON, ICON_SMALL as usize, small);
            set_window_class_icon(raw_hwnd, GCLP_HICONSM, small);
        }
        if let Some(big) = big_icon {
            let _ = SendMessageW(raw_hwnd, WM_SETICON, ICON_BIG as usize, big);
            set_window_class_icon(raw_hwnd, GCLP_HICON, big);
        }
    }

    // `window.set_icon` maps to `WM_SETICON(ICON_SMALL)` via tao; only fall back if `LoadImageW`
    // could not load the small icon from `.exe` resource `32512`, so we never clobber a crisp
    // multi-layer small icon.
    if small_icon.is_none() {
        if let Some(icon) = fallback_icon {
            let _ = window.set_icon(icon.clone());
        }
    }

    if small_icon.is_some() || big_icon.is_some() {
        Some(WindowsWindowIcons {
            small: small_icon.unwrap_or(0),
            big: big_icon.unwrap_or(0),
        })
    } else {
        None
    }
}

/// Event emitted to the renderer when the user or OS asks to close the main window. The close is
/// intercepted; the renderer flushes pending edits and then invokes the `confirm_close` command.
pub const CLOSE_REQUESTED_EVENT: &str = "nb://close-requested";
/// Coalesce rapid duplicate close requests / re-emits within this window.
const CLOSE_DEBOUNCE: Duration = Duration::from_millis(400);
/// If the renderer never acknowledges (crash/hang), a repeated user close attempt after this grace
/// period forces the window down after a final checkpoint instead of leaving an unclosable window.
const CLOSE_FORCE_AFTER: Duration = Duration::from_secs(5);
/// Handshakes older than this threshold are considered stale (e.g. a missed cancel/focus change)
/// and restart cleanly instead of permanently arming force-close.
const CLOSE_STALE_AFTER: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseAction {
    /// Emit `nb://close-requested` to let the renderer flush and call `confirm_close`.
    Emit,
    /// Coalesced duplicate within the debounce window: keep waiting, do not re-prompt.
    Ignore,
    /// A second explicit close attempt after the grace period: checkpoint and destroy directly.
    ForceClose,
}

#[derive(Debug, Default)]
struct CloseState {
    pending_since: Option<Instant>,
    last_emit: Option<Instant>,
}

impl CloseState {
    fn request(&mut self, now: Instant, debounce: Duration, force_after: Duration) -> CloseAction {
        match self.pending_since {
            None => {
                self.pending_since = Some(now);
                self.last_emit = Some(now);
                CloseAction::Emit
            }
            Some(since) => {
                let elapsed = now.saturating_duration_since(since);
                if elapsed >= CLOSE_STALE_AFTER {
                    self.pending_since = Some(now);
                    self.last_emit = Some(now);
                    CloseAction::Emit
                } else if elapsed >= force_after {
                    CloseAction::ForceClose
                } else {
                    let since_last_emit = self
                        .last_emit
                        .map(|t| now.saturating_duration_since(t))
                        .unwrap_or(force_after);
                    if since_last_emit < debounce {
                        CloseAction::Ignore
                    } else {
                        self.last_emit = Some(now);
                        CloseAction::Emit
                    }
                }
            }
        }
    }

    fn clear(&mut self) {
        self.pending_since = None;
        self.last_emit = None;
    }
}

/// Maximum age of an uncommitted uploaded asset hash protected from concurrent trash GC.
const PENDING_ASSET_TTL: Duration = Duration::from_secs(10 * 60);

/// Downloaded and signature-verified update package held between `download_update`
/// and `apply_downloaded_update` while the renderer flushes final edits.
pub struct PendingUpdate {
    pub update: tauri_plugin_updater::Update,
    pub bytes: Vec<u8>,
}

/// Shared desktop host state owned by Tauri.
#[derive(Clone)]
pub struct AppState {
    pub paths: PortablePaths,
    pub store: Arc<Mutex<Option<NotebookStore>>>,
    watcher: Arc<Mutex<Option<DbWatcher>>>,
    close: Arc<Mutex<CloseState>>,
    pub update_installing: Arc<AtomicBool>,
    pub pending_assets: Arc<Mutex<HashMap<String, Instant>>>,
    pub embed_previews: Arc<protocol::HtmlEmbedPreviewStore>,
    pub pending_update: Arc<Mutex<Option<PendingUpdate>>>,
    #[cfg(target_os = "windows")]
    window_icons: Arc<Mutex<Option<WindowsWindowIcons>>>,
}

impl AppState {
    fn new_pending(paths: PortablePaths) -> Self {
        Self {
            paths,
            store: Arc::new(Mutex::new(None)),
            watcher: Arc::new(Mutex::new(None)),
            close: Arc::new(Mutex::new(CloseState::default())),
            update_installing: Arc::new(AtomicBool::new(false)),
            pending_assets: Arc::new(Mutex::new(HashMap::new())),
            embed_previews: Arc::new(protocol::HtmlEmbedPreviewStore::new()),
            pending_update: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "windows")]
            window_icons: Arc::new(Mutex::new(None)),
        }
    }

    #[cfg(test)]
    pub(crate) fn new(paths: PortablePaths, store: NotebookStore) -> Self {
        Self {
            paths,
            store: Arc::new(Mutex::new(Some(store))),
            watcher: Arc::new(Mutex::new(None)),
            close: Arc::new(Mutex::new(CloseState::default())),
            update_installing: Arc::new(AtomicBool::new(false)),
            pending_assets: Arc::new(Mutex::new(HashMap::new())),
            embed_previews: Arc::new(protocol::HtmlEmbedPreviewStore::new()),
            pending_update: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "windows")]
            window_icons: Arc::new(Mutex::new(None)),
        }
    }

    fn record_pending_asset_at(&self, hash: &str, now: Instant) {
        let normalized = hash.trim().to_ascii_lowercase();
        if normalized.is_empty() {
            return;
        }
        if let Ok(mut map) = self.pending_assets.lock() {
            map.retain(|_, ts| now.saturating_duration_since(*ts) < PENDING_ASSET_TTL);
            map.insert(normalized, now);
        }
    }

    /// Protect an uploaded asset hash from concurrent trash GC until blocks referencing it are
    /// flushed (or for up to 10 minutes).
    pub fn record_pending_asset(&self, hash: &str) {
        self.record_pending_asset_at(hash, Instant::now());
    }

    /// Remove hashes that have been durably persisted into page blocks.
    pub fn clear_pending_assets_in(&self, hashes: &[String]) {
        if hashes.is_empty() {
            return;
        }
        let now = Instant::now();
        if let Ok(mut map) = self.pending_assets.lock() {
            map.retain(|_, ts| now.saturating_duration_since(*ts) < PENDING_ASSET_TTL);
            for hash in hashes {
                let normalized = hash.trim().to_ascii_lowercase();
                if !normalized.is_empty() {
                    map.remove(&normalized);
                }
            }
        }
    }

    fn active_pending_assets_at(&self, now: Instant) -> HashSet<String> {
        if let Ok(mut map) = self.pending_assets.lock() {
            map.retain(|_, ts| now.saturating_duration_since(*ts) < PENDING_ASSET_TTL);
            map.keys().cloned().collect()
        } else {
            HashSet::new()
        }
    }

    /// Return all non-expired pending uploaded asset hashes, purging entries older than 10 minutes.
    pub fn active_pending_assets(&self) -> HashSet<String> {
        self.active_pending_assets_at(Instant::now())
    }

    /// Record a native close request and decide whether to notify the renderer, coalesce it, or
    /// force-close after the renderer failed to acknowledge for too long.
    fn request_close(&self, now: Instant) -> CloseAction {
        match self.close.lock() {
            Ok(mut guard) => guard.request(now, CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            Err(_) => CloseAction::ForceClose,
        }
    }

    /// Clear a pending close handshake (called by `confirm_close` and `cancel_close`).
    pub fn clear_close_request(&self) {
        if let Ok(mut guard) = self.close.lock() {
            guard.clear();
        }
    }

    #[cfg(target_os = "windows")]
    fn set_window_icons(&self, icons: WindowsWindowIcons) {
        if let Ok(mut guard) = self.window_icons.lock() {
            *guard = Some(icons);
        }
    }

    /// Release owned Win32 `HICON` handles only after all windows have been destroyed
    /// (`RunEvent::Exit`), never while a window or window class could still reference them.
    #[cfg(target_os = "windows")]
    fn release_window_icons(&self) {
        if let Ok(mut guard) = self.window_icons.lock() {
            drop(guard.take());
        }
    }

    fn set_watcher(&self, watcher: DbWatcher) {
        if let Ok(mut guard) = self.watcher.lock() {
            *guard = Some(watcher);
        }
    }

    pub fn set_hot_reload_enabled(&self, enabled: bool) {
        if let Ok(guard) = self.watcher.lock() {
            if let Some(ref w) = *guard {
                w.set_enabled(enabled);
            }
        }
    }

    pub fn record_page_state(&self, page_id: &str, version: i64, updated_at: i64) {
        if let Ok(guard) = self.watcher.lock() {
            if let Some(ref w) = *guard {
                w.record_page_state(page_id, version, updated_at);
            }
        }
    }

    pub fn remove_page_state(&self, page_id: &str) {
        if let Ok(guard) = self.watcher.lock() {
            if let Some(ref w) = *guard {
                w.remove_page_state(page_id);
            }
        }
    }

    pub fn sync_watcher_baseline(&self, store: &NotebookStore) {
        if let Ok(guard) = self.watcher.lock() {
            if let Some(ref w) = *guard {
                w.sync_baseline(store);
            }
        }
    }

    /// Run `PRAGMA wal_checkpoint(TRUNCATE)` while keeping the store open (e.g. on window close request).
    pub fn checkpoint_now(&self) {
        if let Ok(guard) = self.store.lock() {
            if let Some(ref store) = *guard {
                let _ = store.checkpoint_truncate();
            }
        }
    }

    /// Recover from a pre-install shutdown that was followed by an installer failure: reopen the
    /// portable store at the saved paths and restart the watcher with the persisted hot-reload
    /// setting so the running process keeps serving IPC calls.
    ///
    /// `start_watcher` receives the shared store slot and the persisted enabled flag, and returns
    /// a running watcher (in production: `DbWatcher::start(app, store, enabled)`).
    pub fn recover_after_failed_shutdown<F>(&self, start_watcher: F) -> Result<(), String>
    where
        F: FnOnce(Arc<Mutex<Option<NotebookStore>>>, bool) -> DbWatcher,
    {
        // Stop any stale watcher before swapping the connection underneath the shared slot.
        if let Ok(mut w_guard) = self.watcher.lock() {
            if let Some(w) = w_guard.take() {
                w.stop();
            }
        }
        let store = NotebookStore::open_portable(self.paths.clone())
            .map_err(|err| format!("[RECOVERY_ERROR] {err}"))?;
        let hot_reload_enabled = store.config().advanced.hot_reload_enabled;
        {
            let mut s_guard = self
                .store
                .lock()
                .map_err(|_| "[RECOVERY_ERROR] Store mutex poisoned".to_string())?;
            *s_guard = Some(store);
        }
        let watcher = start_watcher(Arc::clone(&self.store), hot_reload_enabled);
        watcher.set_enabled(hot_reload_enabled);
        self.set_watcher(watcher);
        Ok(())
    }

    /// Stop background watcher, execute `PRAGMA wal_checkpoint(TRUNCATE)`, and drop the SQLite
    /// connection so `-wal` and `-shm` sidecar files are cleanly removed before process exit.
    pub fn shutdown(&self) {
        if let Ok(mut w_guard) = self.watcher.lock() {
            if let Some(w) = w_guard.take() {
                w.stop();
            }
        }
        if let Ok(mut s_guard) = self.store.lock() {
            if let Some(store) = s_guard.take() {
                let _ = store.checkpoint_truncate();
                drop(store);
            }
        }
    }
}

/// Detect whether the executable is running inside a Cargo workspace `target/` build directory.
#[cfg(debug_assertions)]
fn detect_cargo_workspace_root(exe_dir: &Path) -> Option<PathBuf> {
    for ancestor in exe_dir.ancestors() {
        if ancestor
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("target"))
        {
            if let Some(parent) = ancestor.parent() {
                if parent.join("Cargo.toml").is_file() {
                    return Some(parent.to_path_buf());
                }
            }
        }
    }
    None
}

/// Resolve the self-contained runtime base directory (NEVER falls back to OS AppData):
/// 1. Explicit `NOTEBOOK_BASE_DIR` environment variable if set (useful for isolated tests).
/// 2. In debug builds running from Cargo's `<repo>/target/...`, uses `<repo>/.dev-runtime`
///    to keep repository sources clean while preserving full portable layout.
/// 3. In release / installed / standalone portable executables, uses the executable's own directory.
pub fn resolve_runtime_paths() -> PortablePaths {
    if let Ok(custom) = std::env::var("NOTEBOOK_BASE_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PortablePaths::from_base_dir(PathBuf::from(trimmed));
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            #[cfg(debug_assertions)]
            {
                if let Some(workspace_root) = detect_cargo_workspace_root(exe_dir) {
                    return PortablePaths::from_base_dir(workspace_root.join(".dev-runtime"));
                }
            }
            return PortablePaths::from_base_dir(exe_dir.to_path_buf());
        }
    }

    // Last-resort fallback in debug builds using compile-time manifest dir
    #[cfg(debug_assertions)]
    {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        if let Some(repo_root) = manifest_dir.parent().and_then(|p| p.parent()) {
            return PortablePaths::from_base_dir(repo_root.join(".dev-runtime"));
        }
    }

    PortablePaths::from_base_dir(PathBuf::from("."))
}

/// Force-close fallback used only when the renderer cannot receive or acknowledge the close
/// handshake. Checkpoints the WAL, clears the pending flag, destroys the main window, and as a
/// final resort exits the process directly.
fn force_close_main_window(handle: &AppHandle) {
    if let Some(state) = handle.try_state::<AppState>() {
        state.clear_close_request();
        state.checkpoint_now();
    }
    if let Some(window) = handle.get_webview_window("main") {
        if window.destroy().is_ok() {
            return;
        }
    }
    handle.exit(0);
}

fn show_fatal_error(title: &str, message: &str) {
    eprintln!("[NoteBook] {title}: {message}");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let wide_title: Vec<u16> = std::ffi::OsStr::new(title)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let wide_msg: Vec<u16> = std::ffi::OsStr::new(message)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            let _ = MessageBoxW(
                core::ptr::null_mut(),
                wide_msg.as_ptr(),
                wide_title.as_ptr(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn is_embed_preview_url(url: &Url) -> bool {
    if url.scheme().eq_ignore_ascii_case(protocol::EMBED_PROTOCOL) {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") {
        if let Some(host) = url.host_str() {
            if host.eq_ignore_ascii_case("nb-embed.localhost") {
                return true;
            }
        }
    }
    false
}

fn is_internal_app_url(url: &Url) -> bool {
    let scheme = url.scheme();
    if matches!(scheme, "tauri" | "nb-asset" | "ipc" | "about" | "blob" | "data") {
        return true;
    }
    if matches!(scheme, "http" | "https") {
        if let Some(host) = url.host_str() {
            if host.eq_ignore_ascii_case("tauri.localhost")
                || host.eq_ignore_ascii_case("nb-asset.localhost")
                || host.eq_ignore_ascii_case("ipc.localhost")
            {
                return true;
            }
            if cfg!(debug_assertions)
                && (host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1")
                && url.port() == Some(1420)
            {
                return true;
            }
        }
    }
    false
}

fn open_external_url_safely(url: &Url) {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    let raw = url.as_str();
    if raw.chars().any(char::is_control) {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", raw])
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(raw).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(raw).spawn();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let paths = resolve_runtime_paths();
    if let Err(err) = paths.ensure_dirs() {
        show_fatal_error(
            "NoteBook 启动失败",
            &format!("无法初始化便携运行目录：{} ({err})", paths.base_dir().display()),
        );
        std::process::exit(1);
    }

    // Belt-and-suspenders WebView2 redirect BEFORE Tauri initializes any WebView2 runtime,
    // ensuring zero writes to `C:\Users\<user>\AppData\Local`.
    let webview_cache_dir = paths.webview_cache_dir();
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &webview_cache_dir);

    let app_state = AppState::new_pending(paths.clone());
    let protocol_store = Arc::clone(&app_state.store);
    let embed_previews = Arc::clone(&app_state.embed_previews);
    let setup_state = app_state.clone();
    let window_data_dir = webview_cache_dir.clone();

    let builder_res = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(app_state)
        .register_asynchronous_uri_scheme_protocol(
            protocol::ASSET_PROTOCOL,
            move |_ctx, request, responder| {
                let store = Arc::clone(&protocol_store);
                tauri::async_runtime::spawn_blocking(move || {
                    let resp = protocol::handle_asset_request(&store, request);
                    responder.respond(resp);
                });
            },
        )
        .register_uri_scheme_protocol(protocol::EMBED_PROTOCOL, move |_ctx, request| {
            protocol::handle_embed_request(&embed_previews, request)
        })
        .setup(move |app| {
            // Open SQLite AFTER single_instance lock succeeds so a second instance exits cleanly
            // without racing on `.nb` / WAL sidecars.
            let mut store = match NotebookStore::open_portable(setup_state.paths.clone()) {
                Ok(s) => s,
                Err(err) => {
                    show_fatal_error(
                        "NoteBook 数据库初始化失败",
                        &format!("无法打开便携数据库：{} ({err})", setup_state.paths.db_file().display()),
                    );
                    return Err(Box::new(err));
                }
            };

            let _ = store.ensure_default_workspace();
            let _ = store.purge_expired_trash(None);

            let hot_reload_enabled = store.config().advanced.hot_reload_enabled;
            let initial_theme = store.config().appearance.theme;
            {
                let mut guard = setup_state
                    .store
                    .lock()
                    .map_err(|_| "Store mutex poisoned during setup".to_string())?;
                *guard = Some(store);
            }

            // Clamp initial logical window size to primary monitor work area so scaled 1080p screens
            // never launch with offscreen edges.
            let (init_w, init_h, min_w, min_h) = match app.primary_monitor() {
                Ok(Some(monitor)) => {
                    let logical: tauri::LogicalSize<f64> =
                        monitor.work_area().size.to_logical(monitor.scale_factor());
                    let max_w = (logical.width - 32.0).max(640.0);
                    let max_h = (logical.height - 32.0).max(480.0);
                    let w = 1360.0_f64.min(max_w);
                    let h = 860.0_f64.min(max_h);
                    (w, h, 920.0_f64.min(w), 620.0_f64.min(h))
                }
                _ => (1360.0, 860.0, 920.0, 620.0),
            };

            // Create the main window programmatically so `data_directory(...)` is explicitly
            // pinned to `<base>/cache/webview/` and initial native title bar theme matches config
            // from frame 1 without dark-bar flash (tauri.conf.json keeps `app.windows: []`).
            //
            // Explicitly disable Tauri's native OS drag-and-drop handler: on Windows WebView2,
            // Tauri's default handler replaces `IDropTarget` and intercepts frontend HTML5
            // drag-and-drop (breaking sidebar page drag-reordering and editor image drop uploads).
            let window_builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("index.html".into()),
            )
            .title("NoteBook")
            .inner_size(init_w, init_h)
            .min_inner_size(min_w, min_h)
            .resizable(true)
            .center()
            .theme(to_tauri_theme(initial_theme))
            .data_directory(window_data_dir.clone())
            .disable_drag_drop_handler()
            .on_navigation(|url| {
                if is_embed_preview_url(url) {
                    // Never allow top-level navigation to an untrusted `nb-embed` document,
                    // and never send internal `nb-embed` URLs to the external browser.
                    false
                } else if is_internal_app_url(url) {
                    true
                } else {
                    open_external_url_safely(url);
                    false
                }
            })
            .on_new_window(|url, _features| {
                if !is_internal_app_url(&url) && !is_embed_preview_url(&url) {
                    open_external_url_safely(&url);
                }
                NewWindowResponse::Deny
            });

            #[cfg(target_os = "windows")]
            let window_builder = window_builder.visible(false);

            #[cfg(not(target_os = "windows"))]
            let window_builder = if let Some(icon) = app.default_window_icon() {
                window_builder.icon(icon.clone())?
            } else {
                window_builder
            };

            let main_window = window_builder.build()?;

            #[cfg(target_os = "windows")]
            {
                sync_windows_titlebar_theme(&main_window, initial_theme);
                if let Some(icons) =
                    sync_windows_window_icons(&main_window, app.default_window_icon())
                {
                    if let Some(state) = app.try_state::<AppState>() {
                        state.set_window_icons(icons);
                    }
                }
                let _ = main_window.show();
                let _ = main_window.set_focus();
            }

            let handle_for_close = app.handle().clone();
            main_window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    // Always intercept the native close first: the renderer flushes pending edits
                    // to SQLite and then invokes `confirm_close`, which destroys the window.
                    api.prevent_close();
                    let action = match handle_for_close.try_state::<AppState>() {
                        Some(state) => state.request_close(Instant::now()),
                        None => CloseAction::ForceClose,
                    };
                    match action {
                        CloseAction::Ignore => {}
                        CloseAction::Emit => {
                            if handle_for_close.emit(CLOSE_REQUESTED_EVENT, ()).is_err() {
                                // Renderer unavailable: do not strand the user in an unclosable window.
                                force_close_main_window(&handle_for_close);
                            }
                        }
                        CloseAction::ForceClose => {
                            // The renderer never acknowledged within the grace period and the user
                            // asked to close again: checkpoint and force the window down.
                            force_close_main_window(&handle_for_close);
                        }
                    }
                }
                WindowEvent::Destroyed => {
                    if let Some(state) = handle_for_close.try_state::<AppState>() {
                        state.checkpoint_now();
                    }
                }
                _ => {}
            });

            // Start PRAGMA data_version watcher for external `nb` CLI hot reload.
            let watcher = DbWatcher::start(
                app.handle().clone(),
                Arc::clone(&setup_state.store),
                hot_reload_enabled,
            );
            setup_state.set_watcher(watcher);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_workspace_tree,
            commands::create_group,
            commands::update_group,
            commands::delete_group,
            commands::create_page,
            commands::get_page,
            commands::update_page,
            commands::move_page,
            commands::delete_page,
            commands::get_child_blocks,
            commands::save_page_blocks,
            commands::search_global,
            commands::search_in_page,
            commands::upload_asset,
            commands::list_snapshots,
            commands::create_snapshot,
            commands::restore_snapshot,
            commands::list_trash,
            commands::restore_trash_item,
            commands::purge_trash_item,
            commands::empty_trash,
            commands::get_config,
            commands::reload_config,
            commands::update_config,
            commands::patch_config,
            commands::reset_config,
            commands::set_window_theme,
            commands::list_system_fonts,
            commands::generate_html_template,
            commands::register_html_embed_preview,
            commands::unregister_html_embed_preview,
            commands::pick_file,
            commands::pick_directory,
            commands::pick_save_path,
            commands::check_markdown_export_conflicts,
            commands::export_notebook,
            commands::import_notebook,
            commands::get_runtime_paths,
            commands::get_app_info,
            commands::check_for_updates,
            commands::download_update,
            commands::apply_downloaded_update,
            commands::cancel_downloaded_update,
            commands::install_update,
            commands::confirm_close,
            commands::cancel_close,
        ])
        .build(tauri::generate_context!());

    let app = match builder_res {
        Ok(app) => app,
        Err(err) => {
            show_fatal_error(
                "NoteBook 启动失败",
                &format!("初始化桌面宿主窗口失败：{err}"),
            );
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.checkpoint_now();
            }
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.shutdown();
                #[cfg(target_os = "windows")]
                state.release_window_icons();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_theme_mode_to_tauri_native_theme() {
        assert_eq!(to_tauri_theme(ThemeMode::Light), Some(Theme::Light));
        assert_eq!(to_tauri_theme(ThemeMode::Dark), Some(Theme::Dark));
        assert_eq!(to_tauri_theme(ThemeMode::System), None);
    }

    #[test]
    fn resolves_portable_paths_without_appdata() {
        let paths = resolve_runtime_paths();
        let lower_base = paths.base_dir().to_string_lossy().to_ascii_lowercase();
        let lower_wv = paths
            .webview_cache_dir()
            .to_string_lossy()
            .to_ascii_lowercase();
        assert!(
            !lower_base.contains("appdata"),
            "base dir must not reside in AppData: {lower_base}"
        );
        assert!(
            !lower_wv.contains("appdata"),
            "webview cache must not reside in AppData: {lower_wv}"
        );
        assert!(paths.db_file().ends_with(Path::new("data").join("notebook.nb")));
        assert!(paths
            .config_file()
            .ends_with(Path::new("data").join("config.json")));
        assert!(paths
            .webview_cache_dir()
            .ends_with(Path::new("cache").join("webview")));
    }

    #[test]
    fn shutdown_checkpoints_and_removes_wal_sidecar_files() {
        let dir = std::env::temp_dir().join(format!(
            "nb_shutdown_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let paths = PortablePaths::from_base_dir(&dir);
        let mut store = NotebookStore::open_portable(paths.clone()).unwrap();
        let _ = store.ensure_default_workspace().unwrap();
        let state = AppState::new(paths.clone(), store);

        state.shutdown();

        let db = paths.db_file();
        let wal = PathBuf::from(format!("{}-wal", db.display()));
        let shm = PathBuf::from(format!("{}-shm", db.display()));
        assert!(db.is_file(), "main notebook.nb must exist");
        assert!(
            !wal.exists() || std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0) == 0,
            "WAL sidecar must be removed or truncated to 0 bytes after shutdown"
        );
        assert!(
            !shm.exists(),
            "SHM sidecar must be cleaned up once connection is closed"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nsis_brand_images_match_tauri_config_and_dimensions() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let conf_raw = std::fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("tauri.conf.json must be readable");
        let conf: serde_json::Value =
            serde_json::from_str(&conf_raw).expect("tauri.conf.json must be valid JSON");
        let nsis = &conf["bundle"]["windows"]["nsis"];

        let header = nsis["headerImage"]
            .as_str()
            .expect("nsis.headerImage must be set");
        let uninstaller_header = nsis["uninstallerHeaderImage"]
            .as_str()
            .expect("nsis.uninstallerHeaderImage must be set");
        let sidebar = nsis["sidebarImage"]
            .as_str()
            .expect("nsis.sidebarImage must be set");

        assert_eq!(header, "icons/nsis-header.bmp");
        assert_eq!(uninstaller_header, "icons/nsis-header.bmp");
        assert_eq!(sidebar, "icons/nsis-sidebar.bmp");

        let read_bmp_dims = |rel: &str| -> (i32, i32) {
            let bytes = std::fs::read(manifest_dir.join(rel))
                .unwrap_or_else(|e| panic!("failed to read {rel}: {e}"));
            assert!(bytes.len() >= 26, "{rel} is too short to be a BMP");
            assert_eq!(&bytes[0..2], b"BM", "{rel} must have BMP magic header");
            let width = i32::from_le_bytes(bytes[18..22].try_into().unwrap());
            let height = i32::from_le_bytes(bytes[22..26].try_into().unwrap()).abs();
            (width, height)
        };

        assert_eq!(read_bmp_dims(header), (150, 57));
        assert_eq!(read_bmp_dims(sidebar), (164, 314));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn load_windows_exe_icon_returns_none_for_missing_resource() {
        assert_eq!(load_windows_exe_icon(65534, 16, 16), None);
        let empty = WindowsWindowIcons { small: 0, big: 0 };
        drop(empty);
    }

    #[test]
    fn nsis_hooks_refresh_windows_shell_icon_cache() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let raw = std::fs::read(manifest_dir.join("nsis").join("hooks.nsh"))
            .expect("nsis/hooks.nsh must be readable");
        assert!(
            raw.starts_with(&[0xEF, 0xBB, 0xBF]),
            "nsis/hooks.nsh must keep UTF-8 BOM for NSIS Unicode Simplified Chinese rendering"
        );
        let content = std::str::from_utf8(&raw[3..]).expect("nsis/hooks.nsh must be valid UTF-8");

        assert!(
            content.contains(
                r#"System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$INSTDIR\${MAINBINARYNAME}.exe", p 0)'"#
            ),
            "POSTINSTALL hook must notify Shell on upgraded main executable"
        );
        assert!(
            content.contains(
                r#"System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$SMPROGRAMS\${PRODUCTNAME}.lnk", p 0)'"#
            ),
            "POSTINSTALL hook must notify Shell on Start Menu shortcut"
        );
        assert!(
            content.contains(
                r#"System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$DESKTOP\${PRODUCTNAME}.lnk", p 0)'"#
            ),
            "POSTINSTALL hook must notify Shell on Desktop shortcut"
        );
        assert!(
            content.contains(
                "System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x0000, p 0, p 0)'"
            ),
            "POSTINSTALL hook must broadcast SHCNE_ASSOCCHANGED to flush Shell icon cache"
        );
        assert!(
            content.contains(r#""$WINDIR\Sysnative\ie4uinit.exe" -show"#)
                && content.contains(r#""$SYSDIR\ie4uinit.exe" -show"#),
            "POSTINSTALL hook must invoke WOW64-safe ie4uinit.exe -show"
        );
    }

    #[test]
    fn close_request_state_machine_debounces_and_forces_stalled_renderer() {
        assert_eq!(CLOSE_REQUESTED_EVENT, "nb://close-requested");
        let base = Instant::now();
        let mut state = CloseState::default();

        // First native close request: intercept and ask the renderer to flush.
        assert_eq!(
            state.request(base, CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Emit
        );
        // Rapid duplicate (double click) is coalesced into the pending handshake.
        assert_eq!(
            state.request(base + Duration::from_millis(100), CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Ignore
        );
        // A later deliberate click while the renderer is still flushing re-emits once after the
        // debounce, then suppresses another immediate duplicate.
        assert_eq!(
            state.request(base + Duration::from_millis(500), CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Emit
        );
        assert_eq!(
            state.request(base + Duration::from_millis(600), CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Ignore
        );
        // Renderer hung past the grace period and user insists: force close after checkpoint.
        assert_eq!(
            state.request(base + CLOSE_FORCE_AFTER, CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::ForceClose
        );
    }

    #[test]
    fn confirm_or_cancel_close_resets_pending_handshake() {
        let base = Instant::now();
        let mut state = CloseState::default();
        assert_eq!(
            state.request(base, CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Emit
        );

        // `confirm_close` / `cancel_close` clear the pending flag; a fresh close right away must
        // emit again instead of being swallowed by the debounce.
        state.clear();
        assert_eq!(
            state.request(base + Duration::from_millis(10), CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Emit
        );
        state.clear();
        assert_eq!(
            state.request(base + Duration::from_millis(20), CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Emit
        );
        // Stale handshake past 30s restarts cleanly as Emit rather than force-closing.
        assert_eq!(
            state.request(base + CLOSE_STALE_AFTER + Duration::from_secs(1), CLOSE_DEBOUNCE, CLOSE_FORCE_AFTER),
            CloseAction::Emit
        );
    }

    #[test]
    fn recover_after_failed_update_restores_store_and_watcher() {
        use notebook_core::{CreateGroupInput, CreatePageInput};
        use std::sync::mpsc;

        let dir = std::env::temp_dir().join(format!(
            "nb_recover_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let paths = PortablePaths::from_base_dir(&dir);
        let mut store = NotebookStore::open_portable(paths.clone()).unwrap();
        let group = store
            .create_group(CreateGroupInput {
                name: "Recovery".into(),
                sort_order: None,
            })
            .unwrap();
        let page = store
            .create_page(CreatePageInput {
                name: "Persisted".into(),
                group_id: group.id.clone(),
                parent_id: None,
                sort_order: None,
                icon: None,
                full_width: None,
            })
            .unwrap();
        let state = AppState::new(paths.clone(), store);

        // Simulate the pre-install shutdown before `update.install` fails.
        state.shutdown();
        assert!(state.store.lock().unwrap().is_none());

        let (tx, rx) = mpsc::channel::<(String, Vec<String>)>();
        let tx = Mutex::new(tx);
        let result = state.recover_after_failed_shutdown(move |store, enabled| {
            DbWatcher::start_with_emitter(store, enabled, move |event, payload| {
                let _ = tx.lock().unwrap().send((event.to_string(), payload.page_ids));
            })
        });
        assert!(result.is_ok(), "recovery failed: {result:?}");
        assert!(
            state.watcher.lock().unwrap().is_some(),
            "watcher must be reinstalled after recovery"
        );

        // The reopened store still exposes persisted data and accepts mutations (IPC path).
        let created = {
            let mut guard = state.store.lock().unwrap();
            let reopened = guard.as_mut().expect("store must be reopened");
            assert_eq!(reopened.get_page(&page.id).unwrap().name, "Persisted");
            assert!(reopened.config().advanced.hot_reload_enabled);
            reopened
                .create_page(CreatePageInput {
                    name: "After recovery".into(),
                    group_id: group.id.clone(),
                    parent_id: None,
                    sort_order: None,
                    icon: None,
                    full_width: None,
                })
                .unwrap()
        };
        assert_eq!(created.name, "After recovery");

        // An external CLI write must trigger the restarted watcher (proves enabled flag is live).
        let mut cli = NotebookStore::open_portable(paths.clone()).unwrap();
        let external = cli
            .create_page(CreatePageInput {
                name: "From CLI".into(),
                group_id: group.id.clone(),
                parent_id: None,
                sort_order: None,
                icon: None,
                full_width: None,
            })
            .unwrap();
        drop(cli);

        let mut saw_external = false;
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(remaining.min(Duration::from_millis(500))) {
                Ok((event, page_ids)) => {
                    assert_eq!(event, watcher::DB_CHANGED_EVENT);
                    if page_ids.iter().any(|id| id == &external.id) {
                        saw_external = true;
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert!(
            saw_external,
            "restarted watcher must emit external CLI changes after recovery"
        );

        state.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_assets_record_clear_and_expire_after_ttl() {
        let store = NotebookStore::open_in_memory().unwrap();
        let state = AppState::new(PortablePaths::from_base_dir("."), store);
        let t0 = Instant::now();
        let h1 = "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789";
        let h2 = "1111111111111111111111111111111111111111111111111111111111111111";

        state.record_pending_asset_at(h1, t0);
        state.record_pending_asset_at(h2, t0 + Duration::from_secs(60));

        let active = state.active_pending_assets_at(t0 + Duration::from_secs(120));
        assert!(active.contains(&h1.to_ascii_lowercase()));
        assert!(active.contains(h2));

        state.clear_pending_assets_in(&[h1.to_string()]);
        let after_clear = state.active_pending_assets_at(t0 + Duration::from_secs(120));
        assert!(!after_clear.contains(&h1.to_ascii_lowercase()));
        assert!(after_clear.contains(h2));

        // After 10 minutes past h2's timestamp, h2 expires automatically.
        let after_ttl = state.active_pending_assets_at(t0 + Duration::from_secs(60) + PENDING_ASSET_TTL);
        assert!(after_ttl.is_empty());
    }

    #[test]
    fn embed_preview_urls_are_isolated_from_internal_and_external_navigation() {
        let win_embed = Url::parse("http://nb-embed.localhost/0123456789abcdef0123456789abcdef").unwrap();
        let unix_embed = Url::parse("nb-embed://localhost/0123456789abcdef0123456789abcdef").unwrap();
        let external = Url::parse("https://example.com").unwrap();
        let internal = Url::parse("http://tauri.localhost/index.html").unwrap();

        assert!(is_embed_preview_url(&win_embed));
        assert!(is_embed_preview_url(&unix_embed));
        assert!(!is_internal_app_url(&win_embed));
        assert!(!is_internal_app_url(&unix_embed));
        assert!(!is_embed_preview_url(&external));
        assert!(!is_embed_preview_url(&internal));
        assert!(is_internal_app_url(&internal));
    }

    #[test]
    fn tauri_conf_keeps_strict_script_src_and_allows_nb_embed_frames() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let conf_raw = std::fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("tauri.conf.json must be readable");
        let conf: serde_json::Value =
            serde_json::from_str(&conf_raw).expect("tauri.conf.json must be valid JSON");
        let csp = conf["app"]["security"]["csp"]
            .as_str()
            .expect("app.security.csp must be configured");
        assert!(
            csp.contains("script-src 'self';"),
            "main window CSP must keep strict script-src 'self': {csp}"
        );
        assert!(
            csp.contains("frame-src 'self' nb-embed: http://nb-embed.localhost data: blob:;"),
            "main window CSP must permit nb-embed iframe origins: {csp}"
        );
    }
}
