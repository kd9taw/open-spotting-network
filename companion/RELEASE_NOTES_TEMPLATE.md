The OSN Companion listens to WSJT-X on your computer and shows, for each station it decodes, how workable that station is now. It never sends WSJT-X anything and never keys your radio.

## It sends contact outcomes from the first start

As soon as it runs, the program sends your contact outcomes to the Open Spotting Network server. Each time you call a station at least twice, it records your callsign, whom you called, the band, and whether a contact was made, and sends that to the server. About once a minute it also sends the server your callsign, your four-character locator, your band and mode, and the callsigns your radio is decoding.

To stop it, turn off **Send contact outcomes** at the top of the window, or under **What is sent** in the side bar. While it is off, nothing is recorded or kept. The full details are at https://openspotting.org/your-data.

## Downloads

| System | File |
| --- | --- |
| Windows (64-bit) | `OSN-Companion-{{VERSION}}-windows-x64-setup.exe` |
| Linux (x86_64), Debian or Ubuntu | `OSN-Companion-{{VERSION}}-linux-x86_64.deb` |
| Linux (x86_64), other | `OSN-Companion-{{VERSION}}-linux-x86_64.AppImage` |
| macOS, Apple silicon | `OSN-Companion-{{VERSION}}-macos-arm64.dmg` |
| macOS, Intel | `OSN-Companion-{{VERSION}}-macos-x64.dmg` |

The download page is https://openspotting.org/download.

## The installers are unsigned

They carry no code-signing certificate and are not notarised, so each system warns before the first start.

- **Windows.** SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**.
- **macOS.** The app has only an ad-hoc signature, so Gatekeeper says Apple cannot check it for malicious software. Copy the app to Applications, then either right-click it and choose **Open** (on macOS 15 and later: try to open it once, then go to System Settings, Privacy & Security, and click **Open Anyway**), or remove the quarantine flag in Terminal:

  ```sh
  xattr -dr com.apple.quarantine "/Applications/OSN Companion.app"
  ```

- **Linux.** No warning. Install the package with `sudo apt install ./OSN-Companion-{{VERSION}}-linux-x86_64.deb`, or make the AppImage executable (`chmod +x OSN-Companion-{{VERSION}}-linux-x86_64.AppImage`) and run it.

## Checking the download

`SHA256SUMS.txt` lists the SHA-256 checksum of every file in this release. Put it in the same folder as the file you downloaded, then:

- **Linux:** `sha256sum --check --ignore-missing SHA256SUMS.txt`
- **macOS:** `shasum -a 256 --check --ignore-missing SHA256SUMS.txt`
- **Windows (PowerShell):** `Get-FileHash .\OSN-Companion-{{VERSION}}-windows-x64-setup.exe` and compare the hash with the line for that file in `SHA256SUMS.txt`.

The file is fine when the check prints `OK` or the two hashes match.
