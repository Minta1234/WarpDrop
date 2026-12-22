fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_version",
                "get_mode",
                "get_public_status",
                "switch_mode",
                "retry_tunnel",
                "open_external",
                "check_for_updates",
                "download_and_install_update",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
