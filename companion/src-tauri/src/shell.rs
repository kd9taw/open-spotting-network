//! The Tauri shell: a window, five commands, and the two background threads.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use tauri::{Manager, State};

use crate::core::{self, Core, StationSaved, View};
use crate::http::Ureq;
use crate::listener::{bind, listen, now};
use crate::settings::Settings;

const TICK_EVERY: Duration = Duration::from_secs(5);

struct Shared {
    core: Arc<Mutex<Core>>,
    http: Arc<Ureq>,
    listener: Mutex<Option<(Arc<AtomicBool>, JoinHandle<()>)>>,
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
        .setup(|app| {
            let core = Core::open(&app.path().app_config_dir()?, &app.path().app_data_dir()?)?;
            let shared = Shared { core: Arc::new(Mutex::new(core)), http: Arc::new(Ureq::default()), listener: Mutex::new(None) };
            shared.start_listener();
            let (core, http) = (shared.core.clone(), shared.http.clone());
            std::thread::spawn(move || loop {
                core::network_pass(&core, &*http, now());
                std::thread::sleep(Duration::from_secs(1));
            });
            app.manage(shared);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![state, save_settings, delete_unsent, answer_first_run, save_station])
        .run(tauri::generate_context!())
        .expect("the window could not be opened");
}
