//! One copy at a time (the owner approved it): a second start brings the open window forward
//! and exits, having bound, sent and written nothing.
//!
//! What a window system does when asked to show a window cannot be tested here: Tauri's mock
//! runtime takes every such request and does nothing. So the copies below prove that the second
//! start is told to the first copy and goes no further, and the source checks prove what the
//! program does when told, and that nothing comes before the guard.

const SHELL: &str = include_str!("../src/shell.rs");
const MAIN: &str = include_str!("../src/main.rs");

/// The source from `from` up to the next `to`, white space collapsed.
fn between(source: &str, from: &str, to: &str) -> String {
    let at = source.find(from).unwrap_or_else(|| panic!("no {from:?}"));
    let rest = &source[at + from.len()..];
    let end = rest.find(to).unwrap_or_else(|| panic!("no {to:?} after {from:?}"));
    rest[..end].split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn nothing_comes_before_the_guard() {
    assert_eq!(between(MAIN, "fn main() {", "}"), "osn_companion::shell::run()");
    let code: String = SHELL.lines().filter(|l| !l.trim_start().starts_with("//")).flat_map(|l| [l, "\n"]).collect();
    let run = between(&code, "pub fn run() {", "\n}");
    assert!(run.starts_with("one_copy(tauri::Builder::default(), bring_forward) .plugin("), "{run}");
}

#[test]
fn a_second_start_shows_unminimises_and_focuses_the_window() {
    let body = between(SHELL, "fn bring_forward(app: &AppHandle) {", "\n}");
    let steps = ["get_webview_window(\"main\")", ".show()", ".unminimize()", ".set_focus()"].map(|s| body.find(s));
    assert!(steps.iter().all(Option::is_some) && steps.is_sorted(), "{body}");
}

/// Copies of a program guarded as the Companion is, each a process of its own, on a D-Bus of
/// their own: they never meet a Companion that is running. They open no window, and log what
/// they do instead of doing it.
#[cfg(target_os = "linux")]
mod copies {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, ExitStatus, Stdio};
    use std::time::{Duration, Instant};

    use osn_companion::shell::one_copy;
    use tauri::test::{mock_builder, mock_context, noop_assets};

    const DIR: &str = "OSN_TEST_COPY_DIR";
    const RESTART: &str = "OSN_TEST_COPY_RESTART";
    const LIMIT: Duration = Duration::from_secs(30);

    fn log(dir: &Path, text: &str) {
        OpenOptions::new().create(true).append(true).open(dir.join("log")).unwrap().write_all(format!("{text}\n").as_bytes()).unwrap();
    }

    fn logged(dir: &Path) -> Vec<String> {
        fs::read_to_string(dir.join("log")).unwrap_or_default().lines().map(str::to_string).collect()
    }

    /// One copy. "started" is logged where the program opens its settings and starts its threads.
    #[test]
    #[ignore = "a copy, started by the tests below"]
    fn copy() {
        let Some(dir) = std::env::var_os(DIR).map(PathBuf::from) else { return };
        let over = dir.join("over");
        std::thread::spawn(move || {
            let since = Instant::now();
            while !over.exists() && since.elapsed() < LIMIT * 2 {
                std::thread::sleep(Duration::from_millis(20));
            }
            std::process::exit(3);
        });
        let mut context = mock_context(noop_assets());
        context.config_mut().identifier = "org.openspotting.companion.test".into();
        let told = dir.clone();
        one_copy(mock_builder(), move |_| log(&told, "told of a second start"))
            .setup(move |app| {
                log(&dir, "started");
                if std::env::var_os(RESTART).is_some() && logged(&dir).len() == 1 {
                    app.handle().restart();
                }
                Ok(())
            })
            .run(context)
            .unwrap();
    }

    struct Copies {
        dir: PathBuf,
        bus: Option<Child>,
        started: Vec<Child>,
    }

    impl Copies {
        fn new(name: &str, with_bus: bool) -> Copies {
            let dir = std::env::temp_dir().join(format!("osn-copies-{}-{name}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            let mut copies = Copies { bus: None, started: Vec::new(), dir };
            if with_bus {
                let bus = Command::new("dbus-daemon").args(["--session", "--nofork", "--nopidfile"]).arg(format!("--address={}", copies.address())).spawn();
                copies.bus = Some(bus.expect("dbus-daemon is needed: install the package dbus"));
                let bus = copies.dir.join("bus");
                // The daemon makes the socket file before it listens on it.
                wait("the bus", || std::os::unix::net::UnixStream::connect(&bus).ok());
            }
            copies
        }

        fn address(&self) -> String {
            format!("unix:path={}", self.dir.join("bus").display())
        }

        /// Starts one more copy.
        fn start(&mut self, restart: bool) -> &mut Child {
            let mut c = Command::new(std::env::current_exe().unwrap());
            c.args(["--ignored", "--exact", "copies::copy"]).env(DIR, &self.dir).env("DBUS_SESSION_BUS_ADDRESS", self.address());
            if restart {
                c.env(RESTART, "1");
            }
            self.started.push(c.stdout(Stdio::null()).spawn().unwrap());
            self.started.last_mut().unwrap()
        }

        fn wait_for(&self, lines: &[&str]) {
            wait(&format!("{lines:?} in {:?}", self.dir), || (logged(&self.dir) == lines).then_some(()));
        }
    }

    impl Drop for Copies {
        fn drop(&mut self) {
            // Ends every copy, one that restarted itself included.
            let _ = fs::write(self.dir.join("over"), "");
            for c in &mut self.started {
                let _ = c.wait();
            }
            std::thread::sleep(Duration::from_millis(100));
            if let Some(bus) = &mut self.bus {
                let _ = bus.kill();
                let _ = bus.wait();
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn wait<T>(what: &str, mut got: impl FnMut() -> Option<T>) -> T {
        let since = Instant::now();
        loop {
            if let Some(t) = got() {
                return t;
            }
            assert!(since.elapsed() < LIMIT, "never came: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn exit(c: &mut Child) -> ExitStatus {
        wait("the copy's exit", || c.try_wait().unwrap())
    }

    #[test]
    fn a_second_start_is_told_to_the_first_copy_and_goes_no_further() {
        let mut copies = Copies::new("second", true);
        copies.start(false);
        copies.wait_for(&["started"]);
        // Without the guard it would start, and run until the test is over.
        assert_eq!(exit(copies.start(false)).code(), Some(0));
        assert_eq!(logged(&copies.dir), ["started", "told of a second start"]);
        assert!(copies.started[0].try_wait().unwrap().is_none(), "the first copy is still running");
    }

    #[test]
    fn a_copy_that_restarts_itself_does_not_take_itself_for_a_second_start() {
        let mut copies = Copies::new("restart", true);
        let first = copies.start(true);
        assert_eq!(exit(first).code(), Some(0));
        copies.wait_for(&["started", "started"]);
        // The new copy is the one that holds the guard now.
        assert_eq!(exit(copies.start(false)).code(), Some(0));
        assert_eq!(logged(&copies.dir), ["started", "started", "told of a second start"]);
    }

    #[test]
    fn a_copy_that_died_does_not_stop_the_next() {
        let mut copies = Copies::new("died", true);
        copies.start(false);
        copies.wait_for(&["started"]);
        copies.started[0].kill().unwrap();
        copies.started[0].wait().unwrap();
        copies.start(false);
        copies.wait_for(&["started", "started"]);
    }

    #[test]
    fn with_no_d_bus_the_program_starts_unguarded() {
        let mut copies = Copies::new("no-bus", false);
        copies.start(false);
        copies.wait_for(&["started"]);
        copies.start(false);
        copies.wait_for(&["started", "started"]);
    }
}
