The OSN Companion reads the files WSJT-X or JTDX writes on your computer, and listens to it on the network if you set that up, and reports how your calls end. Once the score is ready, it will show for each station it decodes how likely a call is to end in a contact; while the score is being learned, every station shows a dash. It never sends it anything, never changes its files, never takes another program's port and never keys your radio.

## What is new in 0.3.0

- **It reads the files WSJT-X or JTDX writes on this computer**, ALL.TXT and wsjtx_log.adi, as they grow, so there is usually nothing to set up. It reads only what is written after you press Carry on, and never changes those files.
- **It no longer takes WSJT-X's UDP port from GridTracker, JTAlert or a logger.** It leaves that port alone, joins WSJT-X's multicast group when WSJT-X sends to one, and listens on a port you enter under "Settings" only if no other program holds it (it names the program on Windows).

## It sends contact outcomes once you press Carry on

The first time it opens, the program shows what it sends, with two buttons, **Carry on** and **Stop sending**. Until you press one, nothing leaves your computer. **Carry on** starts sending your contact outcomes to the Open Spotting Network server. Each time you call a station at least twice, it records your callsign, whom you called, the band, and whether a contact was made, and sends that to the server. About once a minute it also sends the server your callsign, your four-character locator, your band and mode, and the callsigns your radio is decoding, each with how strongly your radio heard it (its signal report in dB). The server keeps them with its copy of each reply for eight days, then only for a station you called.

To stop everything it sends to OSN, press **Stop sending** the first time it opens, or later turn off both switches under **What is sent**: **Send contact outcomes** and **Show scores**. While "Send contact outcomes" is off, nothing is recorded or kept; while both are off, nothing is sent to OSN, and the program only asks GitHub once a day whether a newer version exists. The full details are at https://openspotting.org/your-data.

## Downloads

| System | File |
| --- | --- |
| Windows (64-bit) | `OSN-Companion-{{VERSION}}-windows-x64-setup.exe` |
| Linux (x86_64), Debian or Ubuntu | `OSN-Companion-{{VERSION}}-linux-x86_64.deb` |
| Linux (x86_64), other | `OSN-Companion-{{VERSION}}-linux-x86_64.AppImage` |

There is no macOS version for now. The download page is https://openspotting.org/download.

## The installers are unsigned

They carry no code-signing certificate, so Windows warns before the first start.

- **Windows.** SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**.
- **Linux.** No warning. Install the package with `sudo apt install ./OSN-Companion-{{VERSION}}-linux-x86_64.deb`, or make the AppImage executable (`chmod +x OSN-Companion-{{VERSION}}-linux-x86_64.AppImage`) and run it.

## Checking the download

`SHA256SUMS.txt` lists the SHA-256 checksum of every file in this release. Put it in the same folder as the file you downloaded, then:

- **Linux:** `sha256sum --check --ignore-missing SHA256SUMS.txt`
- **Windows (PowerShell):** `Get-FileHash .\OSN-Companion-{{VERSION}}-windows-x64-setup.exe` and compare the hash with the line for that file in `SHA256SUMS.txt`.

The file is fine when the check prints `OK` or the two hashes match.
