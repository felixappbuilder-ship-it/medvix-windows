use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::process::Command;
use tauri::{AppHandle, Manager};

const ALLOWED_OAUTH_PORTS: [u16; 3] = [49215, 3001, 3000];

#[derive(Serialize)]
struct HardwareInfo {
    os_name: String,
    os_version: String,
    cpu_brand: String,
    cpu_cores: usize,
    total_memory_mb: u64,
}

/// 1. Native PC specs using Rust std + Windows PowerShell/CIM (replaces heavy `sysinfo` crate)
#[tauri::command]
fn get_hardware_info() -> HardwareInfo {
    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    let ps_cmd = "Get-CimInstance Win32_ComputerSystem | Select-Object -ExpandProperty TotalPhysicalMemory; \
                  (Get-CimInstance Win32_Processor | Select-Object -First 1).Name; \
                  (Get-CimInstance Win32_OperatingSystem).Version";

    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", ps_cmd])
        .output()
        .ok();

    let mut total_memory_mb = 0;
    let mut cpu_brand = "Unknown CPU".to_string();
    let mut os_version = "Unknown".to_string();

    if let Some(out) = output {
        let text = String::from_utf8_lossy(&out.stdout);
        let lines: Vec<&str> = text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        if let Some(mem_str) = lines.first() {
            if let Ok(bytes) = mem_str.parse::<u64>() {
                total_memory_mb = bytes / 1024 / 1024;
            }
        }
        if let Some(cpu) = lines.get(1) {
            cpu_brand = (*cpu).to_string();
        }
        if let Some(ver) = lines.get(2) {
            os_version = (*ver).to_string();
        }
    }

    HardwareInfo {
        os_name: "Windows".to_string(),
        os_version,
        cpu_brand,
        cpu_cores,
        total_memory_mb,
    }
}

/// 2. Open any URL in Windows default browser (replaces `tauri-plugin-opener`)
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", &url])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn bind_allowed_oauth_port() -> Result<(TcpListener, u16), String> {
    for port in ALLOWED_OAUTH_PORTS {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            return Ok((listener, port));
        }
    }
    Err("All allowed OAuth ports (49215, 3001, 3000) are currently in use.".into())
}

/// 3. Google OAuth loopback server bound strictly to your authorized Web Client ports
#[tauri::command]
async fn start_google_oauth(auth_url_template: String) -> Result<String, String> {
    let (listener, port) = bind_allowed_oauth_port()?;
    let redirect_uri = format!("http://127.0.0.1:{}", port);

    let encoded_redirect = redirect_uri.replace(':', "%3A").replace('/', "%2F");
    let full_url = auth_url_template.replace("{{REDIRECT_URI}}", &encoded_redirect);
    open_external_url(full_url)?;

    tauri::async_runtime::spawn_blocking(move || {
        loop {
            let (mut stream, _) = listener.accept().map_err(|e| e.to_string())?;
            let mut reader = BufReader::new(&stream);
            let mut request_line = String::new();
            reader.read_line(&mut request_line).map_err(|e| e.to_string())?;

            let path_and_query = request_line
                .split_whitespace()
                .nth(1)
                .unwrap_or("/");

            // Ignore browser preconnects or /favicon.ico requests before the OAuth redirect arrives
            if !path_and_query.starts_with("/?") {
                let _ = stream.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
                let _ = stream.flush();
                continue;
            }

            let callback_url = format!("http://127.0.0.1:{}{}", port, path_and_query);

            let html = "<html><body style='font-family:sans-serif;text-align:center;padding-top:60px'>\
                        <h2>MedVix Login Complete</h2><p>You can close this tab and return to MedVix.</p>\
                        <script>window.close()</script></body></html>";
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                html.len(),
                html
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();

            return Ok(callback_url);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 4. Check Convex for update, download installer, verify SHA-256 via certutil.exe, run silently, and exit
#[tauri::command]
async fn check_and_apply_convex_update(app: AppHandle, convex_site_url: String) -> Result<bool, String> {
    let current_version = app.package_info().version.to_string();
    let endpoint = format!(
        "{}/updates/windows/x86_64/{}",
        convex_site_url.trim_end_matches('/'),
        current_version
    );

    tauri::async_runtime::spawn_blocking(move || {
        // 1. Query Convex HTTP endpoint for update metadata
        let output = Command::new("curl.exe")
            .args(["-s", "-f", "-L", &endpoint])
            .output()
            .map_err(|e| e.to_string())?;

        // HTTP 204 or offline -> empty stdout -> no update available
        let body = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if body.is_empty() {
            return Ok(false);
        }

        let download_url = extract_json_string(&body, "url")
            .ok_or("Missing download url in Convex update response")?;
        let expected_sha256 = extract_json_string(&body, "sha256")
            .ok_or("Missing sha256 checksum in Convex update response")?;

        let installer_path = std::env::temp_dir().join("MedVix-update-setup.exe");
        let installer_str = installer_path.to_string_lossy().to_string();

        // Remove any leftover installer from a previous aborted attempt
        let _ = fs::remove_file(&installer_path);

        // 2. Download the new setup.exe to %TEMP%
        let dl_status = Command::new("curl.exe")
            .args(["-s", "-f", "-L", "-o", &installer_str, &download_url])
            .status()
            .map_err(|e| e.to_string())?;

        if !dl_status.success() {
            let _ = fs::remove_file(&installer_path);
            return Err("Failed to download update installer".into());
        }

        // 3. Verify SHA-256 checksum using Windows built-in certutil.exe before executing
        if let Err(err) = verify_file_sha256(&installer_str, &expected_sha256) {
            let _ = fs::remove_file(&installer_path);
            return Err(err);
        }

        // 4. Launch verified NSIS installer silently (/S) and exit current app
        Command::new(&installer_path)
            .arg("/S")
            .spawn()
            .map_err(|e| e.to_string())?;

        std::process::exit(0);
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Computes SHA-256 via Windows built-in certutil.exe and compares case-insensitively
fn verify_file_sha256(file_path: &str, expected_hash: &str) -> Result<(), String> {
    let expected = expected_hash.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid SHA-256 format received from update server".into());
    }

    let output = Command::new("certutil.exe")
        .args(["-hashfile", file_path, "SHA256"])
        .output()
        .map_err(|e| format!("Failed to run certutil.exe: {}", e))?;

    if !output.status.success() {
        return Err("certutil.exe failed to compute installer checksum".into());
    }

    // certutil output format:
    // Line 0: "SHA256 hash of <file>:"
    // Line 1: "<64-char hex hash>" (occasionally space-separated on older Windows builds)
    // Line 2: "CertUtil: -hashfile command completed successfully."
    let stdout = String::from_utf8_lossy(&output.stdout);
    let actual_hash = stdout
        .lines()
        .nth(1)
        .map(|line| line.trim().replace(' ', "").to_ascii_lowercase())
        .ok_or("Unexpected certutil.exe output")?;

    if actual_hash != expected {
        return Err(format!(
            "Update checksum mismatch! Expected {}, got {}",
            expected, actual_hash
        ));
    }

    Ok(())
}

/// 5. Wipe all stale WebView2 disk cache & cached pages (uses Tauri core directly)
#[tauri::command]
fn wipe_all_cache(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.clear_all_browsing_data().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 6. Restart app (replaces `tauri-plugin-process`)
#[tauri::command]
fn restart_app(app: AppHandle) {
    app.restart();
}

/// 7. Native Windows notification via PowerShell WinRT Toast (replaces `tauri-plugin-notification`)
#[tauri::command]
fn show_native_notification(title: String, body: String) -> Result<(), String> {
    let safe_title = title.replace('\'', "''");
    let safe_body = body.replace('\'', "''");
    let script = format!(
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; \
         $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); \
         $textNodes = $template.GetElementsByTagName('text'); \
         $textNodes.Item(0).AppendChild($template.CreateTextNode('{}')) > $null; \
         $textNodes.Item(1).AppendChild($template.CreateTextNode('{}')) > $null; \
         $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('MedVix'); \
         $notifier.Show([Windows.UI.Notifications.ToastNotification]::new($template))",
        safe_title, safe_body
    );

    Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 8. Native session/data file persistence in %LocalAppData%\MedVix (survives WebView cache wipes)
#[tauri::command]
fn save_local_store(app: AppHandle, key: String, value: String) -> Result<(), String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("store");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(dir.join(format!("{}.dat", key)), value).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_local_store(app: AppHandle, key: String) -> Result<Option<String>, String> {
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("store")
        .join(format!("{}.dat", key));
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(_) => Ok(None),
    }
}

fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let pattern = format!("\"{}\"", key);
    let idx = json.find(&pattern)?;
    let rest = &json[idx + pattern.len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    if !after_colon.starts_with('"') {
        return None;
    }
    let content = &after_colon[1..];
    let end_quote = content.find('"')?;
    Some(content[..end_quote].to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            // On version upgrade, wipe all stale WebView2 cached HTML/JS/CSS before rendering
            let current_ver = app.package_info().version.to_string();
            if let Ok(data_dir) = app.path().app_local_data_dir() {
                let _ = fs::create_dir_all(&data_dir);
                let ver_file = data_dir.join("installed_version.txt");
                let prev_ver = fs::read_to_string(&ver_file).unwrap_or_default();

                if !prev_ver.is_empty() && prev_ver.trim() != current_ver {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.clear_all_browsing_data();
                    }
                }
                let _ = fs::write(&ver_file, &current_ver);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_hardware_info,
            open_external_url,
            start_google_oauth,
            check_and_apply_convex_update,
            wipe_all_cache,
            restart_app,
            show_native_notification,
            save_local_store,
            read_local_store
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
