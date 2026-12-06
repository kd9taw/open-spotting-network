The OSN Companion listens to WSJT-X on your computer and reports how your calls end. Once the score is ready, it will show for each station it decodes how likely a call is to end in a contact; while the score is being learned, every station shows a dash. It never sends WSJT-X anything and never keys your radio.

## What is new in 0.2.4

- **Score requests now carry signal reports.** About once a minute the program asks the server for scores for the stations your radio is decoding. Each callsign now goes with how strongly your radio heard it: its signal report in dB, the number WSJT-X shows beside the decode. The score can then use what you hear, as you do. While "Send contact outcomes" is on, the server keeps these with its copy of each reply for eight days, then only for a station you called, for as long as that call's record. The text under "What is sent" now says so, and no longer says "no signal reports". If you do not want this, turn off both switches under "What is sent".
- **Only stations from your band and mode.** After a change of band or mode, the list and the score requests used to name stations heard on the old band or mode for up to five minutes. Now they name only stations decoded on the band and mode you are on.
- **A score as soon as you start calling.** When you pick a station in WSJT-X that your radio decoded on this band and mode in the last five minutes and that the last score request did not name, the program asks at once instead of waiting up to a minute, so that the call has a score and its record counts. It does this at most once for each station, and still waits as long as the server asks after a refusal. The station you are calling is sent only when your radio decoded it like this, and it is never left out of a request because the band is busy.
- **"What is sent" and the first screen also say** that no audio and no logbook are sent, how to have your records removed, and where the full detail is. The first screen now also says what a record contains and that the server sees your internet address.

## It sends contact outcomes once you press Carry on

The first time it opens, the program shows what it sends, with two buttons, **Carry on** and **Stop sending**. Until you press one, nothing leaves your computer. **Carry on** starts sending your contact outcomes to the Open Spotting Network server. Each time you call a station at least twice, it records your callsign, whom you called, the band, and whether a contact was made, and sends that to the server. About once a minute it also sends the server your callsign, your four-character locator, your band and mode, and the callsigns your radio is decoding, each with how strongly your radio heard it (its signal report in dB). The server keeps them with its copy of each reply for eight days, then only for a station you called.

To stop everything it sends, press **Stop sending** the first time it opens, or later turn off both switches under **What is sent**: **Send contact outcomes** and **Show scores**. While "Send contact outcomes" is off, nothing is recorded or kept; while both are off, nothing is sent. The full details are at https://openspotting.org/your-data.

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
