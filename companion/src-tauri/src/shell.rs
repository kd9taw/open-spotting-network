//! The Tauri shell: a window, thirteen commands, and the seven background threads.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use tauri::{AppHandle, Builder, Manager, Runtime, State};
use tauri_plugin_updater::Update;

use crate::core::{self, Core, StationSaved, View};
use crate::files::{self, Reader};
use crate::http::Ureq;
use crate::listener::{bind, idle, listen, now};
use crate::settings::Settings;
use crate::update;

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
            // Read each time the listener starts; `watch_wsjtx` starts it again when a
            // settings file changes.
            let consented = core.lock().unwrap().settings().first_run_seen;
            let senders = crate::wsjtx_ini::senders(consented);
            let target = {
                let mut core = core.lock().unwrap();
                core.senders(senders);
                core.listen_on()
            };
            let socket = target.map(|(addr, port)| bind(&addr, port));
            core.lock().unwrap().listening(now(), socket.as_ref().map_or(Ok(()), |s| s.as_ref().map(|_| ()).map_err(Clone::clone)));
            match socket {
                Some(Ok(socket)) => listen(&core, &socket, TICK_EVERY, &flag),
                // Records still settle with no socket.
                _ => idle(&core, TICK_EVERY, &flag),
            }
        });
        *slot = Some((stop, thread));
    }
}

/// Starts the listener again when a WSJT-X or JTDX UDP Server setting changes, so that,
/// for example, WSJT-X switched to a multicast group is joined, and a group is left as soon
/// as a program is set to send unicast to its port. The files' modified times are checked
/// every second.
fn watch_wsjtx(app: &AppHandle) {
    let mut stamps = None;
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let shared = app.state::<Shared>();
        // Passing the first screen changes which files are looked at, and so the stamps.
        let consented = shared.core.lock().unwrap().settings().first_run_seen;
        let now_stamps = Some(crate::wsjtx_ini::stamps(consented));
        if now_stamps == stamps {
            continue;
        }
        stamps = now_stamps;
        let senders = crate::wsjtx_ini::senders(consented);
        if shared.core.lock().unwrap().sending() != senders.as_slice() {
            shared.start_listener();
        }
    }
}

/// Reads WSJT-X's and JTDX's files about once a second, and their settings files every 15
/// seconds, once the first screen is passed: before that nothing of theirs is read. The
/// files are read on this thread, and the core is held only to hand it what was read.
fn follow_files(core: &Mutex<Core>) {
    let mut reader = Reader::new(core.lock().unwrap().data_dir());
    let mut settings_read_at: Option<u64> = None;
    loop {
        let t = now();
        let consented = core.lock().unwrap().settings().first_run_seen;
        // Before the first screen is passed, not even their folders are listed.
        let found = if consented { files::found() } else { Vec::new() };
        if consented && settings_read_at.is_none_or(|at| t >= at + 15) {
            settings_read_at = Some(t);
            for (_, dir) in &found {
                let name = files::instance(dir);
                let s = files::settings_for(&name);
                core.lock().unwrap().program_settings(&name, s);
            }
        }
        core::follow_files(core, &mut reader, t, &found);
        std::thread::sleep(Duration::from_secs(1));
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
fn answer_first_run(shared: State<Shared>, stop: bool, heard: bool) -> Result<View, String> {
    let moved = shared.core.lock().unwrap().answer_first_run_heard(stop, heard)?;
    if moved {
        shared.start_listener();
    }
    Ok(shared.core.lock().unwrap().view(now()))
}

/// "Send history": starts the history upload, or goes on with it (decision 165).
#[tauri::command]
fn history_send(shared: State<Shared>) -> Result<View, String> {
    let mut core = shared.core.lock().unwrap();
    core.history_press()?;
    Ok(core.view(now()))
}

#[tauri::command]
fn history_pause(shared: State<Shared>) -> View {
    let mut core = shared.core.lock().unwrap();
    core.history_pause();
    core.view(now())
}

/// A box beside an earlier callsign's days (decision 167 e).
#[tauri::command]
fn history_tick(shared: State<Shared>, group: String, on: bool) -> Result<View, String> {
    let mut core = shared.core.lock().unwrap();
    core.history_tick(&group, on)?;
    Ok(core.view(now()))
}

/// The locator confirmed or typed for days that show none (decision 270).
#[tauri::command]
fn history_locate(shared: State<Shared>, call: String, given: String, from: String, to: String, typed: String) -> Result<View, String> {
    let mut core = shared.core.lock().unwrap();
    core.history_locate(&call, &given, &from, &to, &typed)?;
    Ok(core.view(now()))
}

/// A folder of ALL.TXT files to read beside the usual ones, or none (decision 270). Looked at off
/// the window's thread, without the core: a network path that is gone can take long to say so.
#[tauri::command]
async fn history_folder(shared: State<'_, Shared>, typed: String, first: String, last: String) -> Result<View, String> {
    let core = shared.core.clone();
    tauri::async_runtime::spawn_blocking(move || core::history_folder(&core, &typed, &first, &last)).await.map_err(|e| e.to_string())??;
    Ok(shared.core.lock().unwrap().view(now()))
}

#[tauri::command]
fn upgrade_notice_seen(shared: State<Shared>) -> Result<View, String> {
    let mut core = shared.core.lock().unwrap();
    core.upgrade_notice_seen()?;
    Ok(core.view(now()))
}

#[tauri::command]
fn heard_notice_seen(shared: State<Shared>) -> Result<View, String> {
    let mut core = shared.core.lock().unwrap();
    core.heard_notice_seen()?;
    Ok(core.view(now()))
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
    let found = update::updater(app, update::RELEASES, update::LIMITS).map_err(|e| e.to_string()).and_then(|u| tauri::async_runtime::block_on(u.check()).map_err(|e| e.to_string()));
    let version = found.as_ref().map(|u| u.as_ref().map(|u| u.version.clone())).map_err(Clone::clone);
    *slot.lock().unwrap() = found.ok().flatten().map(|u| update::bounded(u, update::LIMITS));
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

/// Only one copy of a program built on `builder` runs at a time. A second start runs
/// `second_start` in the copy already running, and exits while its plugins are being set up:
/// before the program's own setup, so it opens no settings and starts no thread. Where the
/// system offers no way to tell (Linux without a D-Bus session), the program starts unguarded.
pub fn one_copy<R: Runtime>(builder: Builder<R>, mut second_start: impl FnMut(&AppHandle<R>) + Send + Sync + 'static) -> Builder<R> {
    builder.plugin(tauri_plugin_single_instance::init(move |app, _, _| second_start(app)))
}

/// Brings the window to the front, hidden or minimised. With no window yet there is nothing to
/// do: it is about to open. A step that fails does not stop the next.
fn bring_forward(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn run() {
    // First, before anything that opens a file or a socket: plugins are set up in this order.
    one_copy(tauri::Builder::default(), bring_forward)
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
            // What the radio decodes goes on its own thread: scores and outcomes never wait on it.
            let (core, http) = (shared.core.clone(), shared.http.clone());
            std::thread::spawn(move || loop {
                core::heard_pass(&core, &*http, now());
                std::thread::sleep(Duration::from_secs(1));
            });
            let core = shared.core.clone();
            std::thread::spawn(move || follow_files(&core));
            // The history upload: idle until "Send history" is pressed; the files are looked for
            // and read only then.
            let (core, http) = (shared.core.clone(), shared.http.clone());
            let mut copies_seen_at = 0;
            std::thread::spawn(move || loop {
                if now() >= copies_seen_at + 3600 {
                    copies_seen_at = now();
                    core::forget_old_copies(&core, copies_seen_at);
                }
                core::history_pass(&core, &*http, now(), &files::found, &mut |s| std::thread::sleep(Duration::from_secs(s)));
                std::thread::sleep(Duration::from_secs(1));
            });
            let (core, handle) = (shared.core.clone(), app.handle().clone());
            std::thread::spawn(move || loop {
                check_for_update(&handle, &core, &update);
                std::thread::sleep(Duration::from_secs(60));
            });
            app.manage(shared);
            let handle = app.handle().clone();
            std::thread::spawn(move || watch_wsjtx(&handle));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![state, save_settings, delete_unsent, answer_first_run, save_station, install_update, upgrade_notice_seen, heard_notice_seen, history_send, history_pause, history_tick, history_locate, history_folder])
        .run(tauri::generate_context!())
        .expect("the window could not be opened");
}
