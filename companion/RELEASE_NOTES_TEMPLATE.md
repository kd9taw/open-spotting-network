<!-- DRAFT for 0.4.0 until the owner approves it. -->
The OSN Companion reads the files WSJT-X or JTDX writes on your computer, and listens to it on the network if you set that up. It reports how your calls end and, from this version, what your radio decodes. Once the score is ready, it will show for each station it decodes how likely a call is to end in a contact; while the score is being learned, every station shows a dash. It never sends WSJT-X or JTDX anything, never changes their files, never takes another program's port and never keys your radio.

## What is new in 0.4.0

- **One main switch, "Take part in OSN".** It is the first thing under **What is sent** in the side bar. Off, nothing is sent to OSN or kept for sending, whatever the other switches say. The three switches it covers, **Send contact outcomes**, **Send what my radio decodes** and **Show scores**, are folded under **Choose what to send**.
- **It sends what your radio decodes.** About once a minute it sends every FT8 and FT4 message your radio decoded, with your callsign and four-character locator, as part of an open record of propagation. These are kept with no time limit and may be published with your callsign as the receiver, much as PSK Reporter shows who heard whom. WSJT-X or JTDX keeps reporting to PSK Reporter as before. If the server cannot be reached they wait on your computer and are sent later. A panel under the switch counts what was sent.
- **Send your decode history, if you want to.** A **Send history** button reads the ALL.TXT files WSJT-X or JTDX has kept and sends the FT8 and FT4 messages in them, up to the day this program began sending your decodes. It runs only when you press it, can be paused, and never runs by itself. Days under another callsign are sent only if you tick them. The files themselves never leave your computer. Each install makes a random key once and sends it with the history, so a callsign's history stays with the computer that first sent it; the key holds nothing about you, your station or your computer.
- **A contact ending in a marked RR73, RRR or 73 now counts.** When WSJT-X marked the other station's sign-off as decoded with a-priori help or as low confidence, the contact read from its files was recorded as not made. It is now recorded as made.

## Updating from 0.3.x

- If **Send contact outcomes** was on, **Send what my radio decodes** is turned on, and the window tells you once. If it was off, decodes stay off.
- **Take part in OSN** is turned on if any of the three switches was on, and off otherwise.
- Every switch you had turned off stays off.

## What it sends once you press Carry on

The first time it opens, the program shows what it sends, with a box **Also send what my radio decodes.** (ticked) and two buttons, **Carry on** and **Stop sending**. Until you press one, nothing leaves your computer. **Carry on** turns on **Take part in OSN**: it sends your contact outcomes, and what your radio decodes if the box is ticked. Each time you call a station at least twice, it records your callsign, whom you called, the band, and whether a contact was made, and sends that to the server. About once a minute it also asks the server for scores, sending your callsign, your four-character locator, your band and mode, and the callsigns your radio is decoding, each with how strongly your radio heard it.

To stop everything it sends to OSN, press **Stop sending** the first time it opens, or later turn off **Take part in OSN** under **What is sent**. While it is off, nothing is sent to OSN, and the program only asks GitHub once a day whether a newer version exists. The full details are at https://openspotting.org/your-data.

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
