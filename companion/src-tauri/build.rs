#[path = "notices.rs"]
mod notices;

use std::path::Path;

fn main() {
    // The third-party licence notices, made from the lock before Tauri looks for its resources.
    // A missing file is made again on the next build.
    for input in ["Cargo.lock", "notices.rs", notices::FILE] {
        println!("cargo:rerun-if-changed={input}");
    }
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    notices::write(here, &here.join(notices::FILE));
    tauri_build::build()
}
