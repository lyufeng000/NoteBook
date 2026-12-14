pub mod commands;
pub mod fonts;
pub mod protocol;
pub mod watcher;

#[cfg(any(debug_assertions, test))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use notebook_core::{NotebookStore, PortablePaths, ThemeMode};
use tauri::{AppHandle, Manager, RunEvent, Theme, WebviewUrl, WebviewWindowBuilder, WindowEvent};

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

/// Shared desktop host state owned by Tauri.
pub struct AppState {
    pub paths: PortablePaths,
    pub store: Arc<Mutex<Option<NotebookStore>>>,
    watcher: Mutex<Option<DbWatcher>>,
    #[cfg(target_os = "windows")]
    window_icons: Mutex<Option<WindowsWindowIcons>>,
}

impl AppState {
    fn new(paths: PortablePaths, store: NotebookStore) -> Self {
        Self {
            paths,
            store: Arc::new(Mutex::new(Some(store))),
            watcher: Mutex::new(None),
            #[cfg(target_os = "windows")]
            window_icons: Mutex::new(None),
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let paths = resolve_runtime_paths();
    if let Err(err) = paths.ensure_dirs() {
        eprintln!("[NoteBook] Failed to initialize portable directories: {err}");
    }

    // Belt-and-suspenders WebView2 redirect BEFORE Tauri initializes any WebView2 runtime,
    // ensuring zero writes to `C:\Users\<user>\AppData\Local`.
    let webview_cache_dir = paths.webview_cache_dir();
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &webview_cache_dir);

    let mut store = NotebookStore::open_portable(paths.clone())
        .expect("Failed to open portable NoteBook database");

    // Seed initial welcome workspace on first run and purge expired 30-day trash silently.
    let _ = store.ensure_default_workspace();
    let _ = store.purge_expired_trash(None);

    let hot_reload_enabled = store.config().advanced.hot_reload_enabled;
    let initial_theme = store.config().appearance.theme;
    let app_state = AppState::new(paths.clone(), store);
    let protocol_store = Arc::clone(&app_state.store);
    let watcher_store = Arc::clone(&app_state.store);
    let window_data_dir = webview_cache_dir.clone();

    let app = tauri::Builder::default()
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
        .register_uri_scheme_protocol(protocol::ASSET_PROTOCOL, move |_ctx, request| {
            protocol::handle_asset_request(&protocol_store, request)
        })
        .setup(move |app| {
            // Create the main window programmatically so `data_directory(...)` is explicitly
            // pinned to `<base>/cache/webview/` and initial native title bar theme matches config
            // from frame 1 without dark-bar flash (tauri.conf.json keeps `app.windows: []`).
            let window_builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("index.html".into()),
            )
            .title("NoteBook")
            .inner_size(1360.0, 860.0)
            .min_inner_size(920.0, 620.0)
            .resizable(true)
            .center()
            .theme(to_tauri_theme(initial_theme))
            .data_directory(window_data_dir.clone());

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
            main_window.on_window_event(move |event| {
                if matches!(
                    event,
                    WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                ) {
                    if let Some(state) = handle_for_close.try_state::<AppState>() {
                        state.checkpoint_now();
                    }
                }
            });

            // Start PRAGMA data_version watcher for external `nb` CLI hot reload.
            let watcher = DbWatcher::start(
                app.handle().clone(),
                watcher_store.clone(),
                hot_reload_enabled,
            );
            if let Some(state) = app.try_state::<AppState>() {
                state.set_watcher(watcher);
            }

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
            commands::update_config,
            commands::reset_config,
            commands::set_window_theme,
            commands::list_system_fonts,
            commands::generate_html_template,
            commands::pick_file,
            commands::pick_directory,
            commands::pick_save_path,
            commands::export_notebook,
            commands::import_notebook,
            commands::get_runtime_paths,
            commands::get_app_info,
            commands::check_for_updates,
            commands::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building NoteBook Tauri application");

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
}
