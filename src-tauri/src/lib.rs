pub mod ai;
pub mod auth;
pub mod chat;
pub mod commands;
pub mod config;
pub mod db;
pub mod filing;
pub mod folders;
pub mod gmail;
pub mod icloud;
mod keychain;
pub mod mail;
pub mod model;
pub mod subjects;
pub mod sync;
pub mod triage;
pub mod trust;
pub mod usage;

use tauri::Manager;

/// Opens the window tauri.conf.json describes. It's made here and not by Tauri
/// so that a link pressed in an email, which asks for a window of its own, goes
/// to the browser instead.
fn open_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    let config = app.config().app.windows.first().expect("tauri.conf.json has a window").clone();
    let handle = app.clone();
    tauri::WebviewWindowBuilder::from_config(app, &config)?
        .on_new_window(move |url, _| {
            if leaves_the_app(url.scheme()) {
                if let Err(e) = commands::open_url(&handle, url.as_str()) {
                    tracing::warn!("could not open a link: {e:#}");
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

/// The links an email may open. A sender writes these, so nothing that could
/// reach a file or start some other app.
fn leaves_the_app(scheme: &str) -> bool {
    matches!(scheme, "http" | "https" | "mailto")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "who_dis_lib=info".into()),
        )
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // The database lives in the OS app-data directory rather than
            // beside the binary, so it survives updates and stays inside the
            // user's own profile.
            let dir = app.path().app_data_dir()?;
            let db = db::Db::open(&dir.join("who-dis.sqlite"))?;
            chat::ensure_table(&db)?;
            usage::ensure_table(&db)?;
            let auth = auth::AuthClient::new()?;
            app.manage(commands::AppState::new(db, auth));
            open_window(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::connect_account,
            commands::connect_icloud,
            commands::cancel_connect,
            commands::set_account_picture,
            commands::disconnect_account,
            commands::list_accounts,
            commands::switch_account,
            commands::current_account,
            commands::sync_now,
            commands::list_messages,
            commands::count_messages,
            commands::counts,
            commands::list_gatekeeper_senders,
            commands::get_message_body,
            commands::open_attachment,
            commands::list_blocked,
            commands::list_allowed,
            commands::list_inbox_senders,
            commands::list_messages_from,
            commands::unblock,
            commands::preview_block,
            commands::clear_rule,
            commands::undo_decision,
            commands::list_folders,
            commands::list_folder_senders,
            commands::create_folder,
            commands::delete_folder,
            commands::allow_sender,
            commands::block_sender,
            commands::allow_domain,
            commands::block_domain,
            commands::archive_message,
            commands::trash_message,
            commands::mark_spam,
            commands::set_read,
            commands::set_starred,
            commands::change_messages,
            commands::reply,
            commands::clean_spam,
            commands::get_gatekeeper_mode,
            commands::set_gatekeeper_mode,
            commands::ai_status,
            commands::ai_save_key,
            commands::ai_forget_key,
            commands::ai_test,
            commands::set_ai_model,
            commands::triage_recent,
            usage::ai_usage,
            commands::logo_key,
            commands::set_logo_key,
            commands::set_category,
            commands::set_priority,
            commands::set_sender_category,
            chat::chat_ask,
            chat::chat_stop,
            chat::chat_list,
            chat::chat_load,
            chat::chat_save,
            chat::chat_delete,
            chat::chat_rename,
            chat::list_smart_rules,
            chat::delete_smart_rule,
            chat::list_folder_emails,
            chat::chat_email,
            folders::folder_rename,
            folders::folder_add,
            folders::folder_describe,
            folders::folder_mark_read,
            folders::folder_remove,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    #[test]
    fn emails_open_only_web_and_mail_links() {
        for ok in ["http", "https", "mailto"] {
            assert!(super::leaves_the_app(ok), "{ok}");
        }
        for no in ["file", "javascript", "data", "about", "tauri", "facetime", "x-apple.systempreferences"] {
            assert!(!super::leaves_the_app(no), "{no}");
        }
    }
}
