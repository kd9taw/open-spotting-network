# OSN Companion

## Building installers

The workflow `.github/workflows/companion.yml` builds installers for Linux, Windows and
macOS. It runs only when started by hand:

1. On GitHub, open the repository's **Actions** tab.
2. Pick **Companion installers** in the list on the left.
3. Press **Run workflow**, choose the branch, and say which systems to build: any of
   `windows`, `linux`, `macos`, separated by commas. The default is `windows`. macOS
   minutes cost ten times Linux minutes on a private repository. Then press the green
   **Run workflow** button.

Each system runs the companion's tests and then builds. When the run finishes, its summary
page lists three artifacts at the bottom, kept for 7 days:

| Artifact | Contents |
| --- | --- |
| `osn-companion-linux-x86_64` | `.deb` package and `.AppImage` |
| `osn-companion-windows-x86_64` | NSIS installer (`*-setup.exe`) |
| `osn-companion-macos-aarch64` | `.dmg` for Apple silicon Macs (no Intel build) |

GitHub delivers each artifact as a zip file; unzip it to get the installer.

### The installers are unsigned

They carry no code-signing certificate and are not notarised, so each system warns before
the first start.

- **Windows.** SmartScreen shows "Windows protected your PC". Click **More info**, then
  **Run anyway**.
- **macOS.** The app has only an ad-hoc signature, so Gatekeeper says Apple cannot check it
  for malicious software. Copy the app to Applications, then either right-click it and
  choose **Open** (on macOS 15 and later: try to open it once, then go to
  System Settings, Privacy & Security, and click **Open Anyway**), or remove the quarantine
  flag in Terminal:

  ```sh
  xattr -dr com.apple.quarantine "/Applications/OSN Companion.app"
  ```

- **Linux.** No warning. Install the package with `sudo apt install ./<file>.deb`, or make
  the AppImage executable (`chmod +x <file>.AppImage`) and run it.

## Running under WSL

On a WSL2 development machine the window needs software rendering. Set these three
variables when starting it, for example from `companion/src-tauri`:

```sh
WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1 cargo run
```
