//! The Tauri shell: a window, six commands, and the three background threads.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::core::{self, Core, StationSaved, View};
use crate::http::Ureq;
use crate::listener::{bind, listen, now};
use crate::settings::Settings;

const TICK_EVERY: Duration = Duration::from_secs(5);

struct Shared {
    core: Arc<Mutex<Core>>,
    http: Arc<Ureq>,
    listener: Mutex<Option<(Arc<AtomicBool>, JoinHandle<()>)>>,
    /// The newer version the last check found, kept for Install.
    update: Arc<Mutex<Option<Update>>>,
}

impl Shared {
    /// Starts the listener on the address in the settings, stopping the one before it.
    fn start_listener(&self) {
        let mut slot = self.listener.lock().unwrap();
        if let Some((stop, thread)) = slot.take() {
            stop.store(true, Ordering::Relaxed);
            let _ = thread.join();
        }
        let stop = Arc::new(AtomicBool::new(false));
        let (core, flag) = (self.core.clone(), stop.clone());
        let thread = std::thread::spawn(move || {
            let (addr, port) = {
                let core = core.lock().unwrap();
                (core.settings().udp_addr.clone(), core.settings().udp_port)
            };
            let socket = bind(&addr, port);
            core.lock().unwrap().listening(now(), socket.as_ref().map(|_| ()).map_err(|e| e.to_string()));
            if let Ok(socket) = socket {
                listen(&core, &socket, TICK_EVERY, &flag);
            }
        });
        *slot = Some((stop, thread));
    }
}

#[tauri::command]
fn state(shared: State<Shared>) -> View {
    shared.core.lock().unwrap().view(now())
}

#[tauri::command]
fn save_settings(shared: State<Shared>, settings: Settings) -> Result<View, String> {
    let moved = shared.core.lock().unwrap().save_settings(settings)?;
    if moved {
        shared.start_listener();
    }
    Ok(shared.core.lock().unwrap().view(now()))
}

#[tauri::command]
fn delete_unsent(shared: State<Shared>) -> Result<View, String> {
    let mut core = shared.core.lock().unwrap();
    core.delete_unsent()?;
    Ok(core.view(now()))
}

#[tauri::command]
fn answer_first_run(shared: State<Shared>, stop: bool) -> Result<View, String> {
    let moved = shared.core.lock().unwrap().answer_first_run(stop)?;
    if moved {
        shared.start_listener();
    }
    Ok(shared.core.lock().unwrap().view(now()))
}

/// Downloads the offered version, checks its signature against the key built into this
/// program, installs it and starts the new version. On Windows the installer ends this
/// program itself; on Linux `install` only replaces the AppImage and returns, so the restart
/// is ours.
#[tauri::command]
async fn install_update(app: AppHandle, shared: State<'_, Shared>) -> Result<View, String> {
    let update = shared.update.lock().unwrap().clone();
    let Some(update) = update.filter(|_| shared.core.lock().unwrap().install_started().is_some()) else {
        return Ok(shared.core.lock().unwrap().view(now()));
    };
    let core = shared.core.clone();
    tauri::async_runtime::spawn(async move {
        match update.download_and_install(|_, _| {}, || {}).await {
            Ok(()) => app.restart(),
            Err(e) => core.lock().unwrap().install_failed(&e.to_string()),
        }
    });
    Ok(shared.core.lock().unwrap().view(now()))
}

/// Asks the update address whether a newer version exists, when one is due.
fn check_for_update(app: &AppHandle, core: &Mutex<Core>, slot: &Mutex<Option<Update>>) {
    if !core.lock().unwrap().update_check_due(now()) {
        return;
    }
    let found = app.updater().map_err(|e| e.to_string()).and_then(|u| tauri::async_runtime::block_on(u.check()).map_err(|e| e.to_string()));
    let version = found.as_ref().map(|u| u.as_ref().map(|u| u.version.clone())).map_err(Clone::clone);
    *slot.lock().unwrap() = found.ok().flatten();
    core.lock().unwrap().update_checked(version);
}

#[tauri::command]
async fn save_station(shared: State<'_, Shared>, settings: Settings) -> Result<(View, StationSaved), String> {
    let (core, http) = (shared.core.clone(), shared.http.clone());
    let (moved, saved) = tauri::async_runtime::spawn_blocking(move || core::save_station(&core, &*http, settings, now())).await.map_err(|e| e.to_string())??;
    if moved {
        shared.start_listener();
    }
    Ok((shared.core.lock().unwrap().view(now()), saved))
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let core = Core::open(&app.path().app_config_dir()?, &app.path().app_data_dir()?)?;
            let update = Arc::new(Mutex::new(None));
            let shared = Shared { core: Arc::new(Mutex::new(core)), http: Arc::new(Ureq::default()), listener: Mutex::new(None), update: update.clone() };
            shared.start_listener();
            let (core, http) = (shared.core.clone(), shared.http.clone());
            std::thread::spawn(move || loop {
                core::network_pass(&core, &*http, now());
                std::thread::sleep(Duration::from_secs(1));
            });
            let (core, handle) = (shared.core.clone(), app.handle().clone());
            std::thread::spawn(move || loop {
                check_for_update(&handle, &core, &update);
                std::thread::sleep(Duration::from_secs(60));
            });
            app.manage(shared);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![state, save_settings, delete_unsent, answer_first_run, save_station, install_update])
        .run(tauri::generate_context!())
        .expect("the window could not be opened");
}
