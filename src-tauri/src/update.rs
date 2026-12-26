//! In-app updates. The updater plugin finds, downloads and verifies the
//! release; `.deb` and `.rpm` packages are then installed through the system
//! package manager, so dependencies added by a release are installed too.

use parking_lot::Mutex;
use serde::Serialize;
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::commands::AppState;

/// A downloaded and verified release, waiting for the user to restart.
#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<(Update, Vec<u8>)>>);

#[derive(Clone, Serialize)]
pub struct DownloadProgress {
    downloaded: u64,
    total: Option<u64>,
}

/// Close SSH sessions properly before the process ends. Bounded, so quitting
/// never hangs on dead sockets. Must not run on an async runtime thread.
pub fn disconnect_sessions(app: &AppHandle) {
    let ssh = app.state::<AppState>().ssh.clone();
    tauri::async_runtime::block_on(async move {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ssh.disconnect_all()).await;
    });
}

/// Whether this copy of the app can replace itself. False for development
/// builds, builds repackaged by others, and a macOS app that runs from the
/// disk image or from the read-only location macOS moves quarantined apps to.
#[tauri::command]
#[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
pub fn update_supported(app: AppHandle) -> bool {
    match bundle_type() {
        // `Env::appimage` only exists on Linux.
        #[cfg(target_os = "linux")]
        Some(BundleType::AppImage) => app.env().appimage.is_some(),
        Some(BundleType::App) => std::env::current_exe()
            .is_ok_and(|exe| is_replaceable_mac_app(&exe.to_string_lossy())),
        Some(_) => true,
        None => false,
    }
}

fn is_replaceable_mac_app(exe: &str) -> bool {
    exe.contains(".app/Contents/MacOS/")
        && !exe.starts_with("/Volumes/")
        && !exe.contains("/AppTranslocation/")
}

/// Download the latest release and verify its signature. Returns its version.
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
    on_progress: Channel<DownloadProgress>,
) -> Result<String, String> {
    // Windows only: the plugin ends the process as soon as the installer starts.
    let handle = app.clone();
    let update = app
        .updater_builder()
        .on_before_exit(move || disconnect_sessions(&handle))
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("No update is available.")?;

    let mut downloaded = 0;
    let mut reported = 0;
    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                // About 100 events per download instead of one per chunk.
                let step = total.map_or(1 << 20, |t| t / 100);
                if downloaded - reported >= step || Some(downloaded) == total {
                    reported = downloaded;
                    let _ = on_progress.send(DownloadProgress { downloaded, total });
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;

    let version = update.version.clone();
    *pending.0.lock() = Some((update, bytes));
    Ok(version)
}

/// Install the downloaded release and restart. Returns `false` when the user
/// dismissed the system password prompt; the download is kept for a retry.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<bool, String> {
    // Off the async runtime: this waits for the password prompt and the
    // package manager.
    tauri::async_runtime::spawn_blocking(move || {
        let pending = app.state::<PendingUpdate>();
        let mut pending = pending.0.lock();
        let (update, bytes) = pending.as_ref().ok_or("No update has been downloaded.")?;

        let installed = match bundle_type() {
            #[cfg(target_os = "linux")]
            Some(BundleType::Deb) => linux::install_package(bytes, "deb")?,
            #[cfg(target_os = "linux")]
            Some(BundleType::Rpm) => linux::install_package(bytes, "rpm")?,
            _ => {
                update.install(bytes).map_err(|e| e.to_string())?;
                true
            }
        };
        if installed {
            *pending = None;
            app.request_restart();
        }
        Ok(installed)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "linux")]
mod linux {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::path::Path;
    use std::process::Command;

    /// Package manager command, without the package path.
    fn install_command(extension: &str, exists: impl Fn(&str) -> bool) -> Option<Vec<&'static str>> {
        let candidates: &[(&str, &[&str])] = match extension {
            "deb" => &[(
                "/usr/bin/apt-get",
                &["/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install", "-y"],
            )],
            _ => &[
                ("/usr/bin/dnf", &["/usr/bin/dnf", "install", "-y"]),
                (
                    "/usr/bin/zypper",
                    &["/usr/bin/zypper", "--non-interactive", "install", "--allow-unsigned-rpm"],
                ),
            ],
        };
        candidates
            .iter()
            .find(|(program, _)| exists(program))
            .map(|(_, command)| command.to_vec())
    }

    /// `Ok(false)` means the user dismissed the password prompt.
    pub fn install_package(bytes: &[u8], extension: &str) -> Result<bool, String> {
        let command = install_command(extension, |program| Path::new(program).exists())
            .ok_or("No supported package manager was found.")?;

        // Private to this user, so the verified package cannot be swapped by
        // another account before the package manager reads it.
        let dir = std::env::temp_dir().join(format!("termimus-update-{}", uuid::Uuid::new_v4()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| e.to_string())?;
        let package = dir.join(format!("termimus.{extension}"));
        let result = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&package)
            .and_then(|mut file| file.write_all(bytes))
            .and_then(|()| Command::new("pkexec").args(command).arg(&package).output());
        let _ = std::fs::remove_dir_all(&dir);

        let output = result.map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => "pkexec was not found.".to_string(),
            _ => e.to_string(),
        })?;
        match output.status.code() {
            Some(0) => Ok(true),
            Some(126) => Ok(false),
            _ => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                let reason = stderr.lines().rfind(|line| !line.trim().is_empty());
                Err(reason.unwrap_or("The package manager failed.").trim().to_string())
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::install_command;

        #[test]
        fn picks_the_package_manager_for_the_package() {
            let fedora = install_command("rpm", |p| p == "/usr/bin/dnf").unwrap();
            assert_eq!(fedora[0], "/usr/bin/dnf");
            let suse = install_command("rpm", |p| p == "/usr/bin/zypper").unwrap();
            assert!(suse.contains(&"--allow-unsigned-rpm"));
            let debian = install_command("deb", |p| p == "/usr/bin/apt-get").unwrap();
            assert!(debian.contains(&"/usr/bin/apt-get"));
            assert!(install_command("deb", |p| p == "/usr/bin/dnf").is_none());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_replaceable_mac_app;

    #[test]
    fn mac_app_must_run_from_a_writable_location() {
        assert!(is_replaceable_mac_app("/Applications/Termimus.app/Contents/MacOS/termimus"));
        assert!(!is_replaceable_mac_app("/Volumes/Termimus/Termimus.app/Contents/MacOS/termimus"));
        assert!(!is_replaceable_mac_app(
            "/private/var/folders/x/AppTranslocation/1/d/Termimus.app/Contents/MacOS/termimus"
        ));
        assert!(!is_replaceable_mac_app("/src/termimus/src-tauri/target/debug/termimus"));
    }
}
