fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../desktop/src-tauri/icons/icon.ico");

    #[cfg(windows)]
    embed_windows_resources();
}

#[cfg(windows)]
fn embed_windows_resources() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        return;
    }

    let icon_rel = "../../desktop/src-tauri/icons/icon.ico";
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR")
        .expect("CARGO_MANIFEST_DIR must be set by Cargo");
    let icon_path = std::path::Path::new(&manifest_dir).join(icon_rel);
    assert!(
        icon_path.is_file(),
        "Windows icon file not found at {}",
        icon_path.display()
    );

    let mut res = tauri_winres::WindowsResource::new();
    res.set_icon(
        icon_path
            .to_str()
            .expect("Windows icon path must be valid UTF-8"),
    )
    .set("ProductName", "NoteBook")
    .set("FileDescription", "NoteBook CLI (nb)")
    .set("OriginalFilename", "nb.exe")
    .set("InternalName", "nb");

    res.compile()
        .expect("failed to compile Windows icon/version resources for nb.exe");
}
