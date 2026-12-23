pub mod ai;
pub mod biometric;
pub mod commands;
pub mod db;
#[cfg(target_os = "linux")]
mod fido;
pub mod fonts;
pub mod hostimport;
pub mod pty;
pub mod sftp;
pub mod ssh;
pub mod sshkey;
pub mod tunnel;
pub mod vault;

use commands::AppState;
use db::Database;
use pty::PtyManager;
use sftp::SftpManager;
use ssh::SessionManager;
use std::sync::Arc;
use tauri::Manager;
use tunnel::TunnelManager;
use vault::VaultManager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let db = Arc::new(Database::new().expect("Failed to initialize SQLite database"));
    let vault = Arc::new(VaultManager::new());
    let ssh = Arc::new(SessionManager::new());
    let sftp = Arc::new(SftpManager::new());
    let tunnel = Arc::new(TunnelManager::new());
    let pty = Arc::new(PtyManager::new());
    let ai = Arc::new(ai::AiClient::new());

    let state = AppState { db, vault, ssh, sftp, tunnel, pty, ai };

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            commands::vault_status,
            commands::vault_setup,
            commands::vault_unlock,
            commands::vault_lock,
            commands::vault_keyring_save,
            commands::vault_keyring_unlock,
            commands::vault_keyring_clear,
            commands::vault_keyring_has_key,
            commands::vault_biometric_supported,
            commands::vault_biometric_unlock,
            commands::vault_change_password,
            commands::vault_reset,
            commands::host_list,
            commands::host_save,
            commands::host_delete,
            commands::folder_list,
            commands::folder_save,
            commands::folder_delete,
            commands::ssh_connect,
            commands::ssh_connect_adhoc,
            commands::ssh_write,
            commands::ssh_resize,
            commands::ssh_disconnect,
            commands::local_pty_default_shell,
            commands::local_pty_spawn,
            commands::local_pty_write,
            commands::local_pty_resize,
            commands::local_pty_kill,
            commands::key_generate,
            commands::key_derive_public,
            commands::keychain_list,
            commands::keychain_save_key,
            commands::keychain_save_identity,
            commands::keychain_delete,
            commands::keychain_get_public_key,
            commands::keychain_get_private_key,
            commands::host_get_password,
            commands::credential_get_secret,
            commands::ssh_auth_prompt_respond,
            commands::sftp_connect,
            commands::sftp_list,
            commands::sftp_mkdir,
            commands::sftp_delete,
            commands::sftp_rename,
            commands::sftp_upload,
            commands::sftp_download,
            commands::sftp_transfer_remote,
            commands::sftp_disconnect,
            commands::sftp_read_file,
            commands::sftp_write_file,
            commands::sftp_stat_many,
            commands::local_home_dir,
            commands::local_drives,
            commands::list_monospace_fonts,
            commands::local_list,
            commands::local_mkdir,
            commands::local_delete,
            commands::local_read_file,
            commands::local_write_file,
            commands::local_stat_many,
            commands::tunnel_rule_list,
            commands::tunnel_rule_save,
            commands::tunnel_rule_delete,
            commands::tunnel_start,
            commands::tunnel_stop,
            commands::tunnel_active_list,
            commands::snippet_list,
            commands::snippet_save,
            commands::snippet_delete,
            commands::workspace_preset_list,
            commands::workspace_preset_save,
            commands::workspace_preset_delete,
            commands::ping_host,
            commands::ping_hosts,
            commands::known_host_list,
            commands::known_host_delete,
            commands::host_import_preview,
            commands::host_import_commit,
            commands::host_import_read_ssh_config,
            commands::known_host_trust_new_key,
            commands::backup_export,
            commands::backup_import,
            commands::sync_test_connection,
            commands::sync_push,
            commands::sync_pull,
            commands::sync_get_devices,
            commands::sync_secrets_save,
            commands::sync_secrets_load,
            commands::ai_provider_list,
            commands::ai_provider_get_active,
            commands::ai_provider_save,
            commands::ai_provider_set_active,
            commands::ai_provider_delete,
            commands::ai_provider_test,
            commands::ai_provider_list_models,
            commands::ai_generate_terminal_command,
            commands::ai_explain_terminal_error,
            commands::ai_detect_environment,
            commands::ai_cancel,
            commands::ai_classify_command,
        ])
        .build(tauri::generate_context!())
        .expect("error while building termimus application")
        .run(|app_handle, event| {
            // Best-effort graceful shutdown: send a proper SSH disconnect for
            // every live session before the process exits. Bounded by a timeout
            // so quitting never hangs on dead sockets.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let ssh = app_handle.state::<AppState>().ssh.clone();
                tauri::async_runtime::block_on(async move {
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        ssh.disconnect_all(),
                    )
                    .await;
                });
            }
        });
}
