The OSN Companion reads the files WSJT-X or JTDX writes on your computer, and listens to it on the network if you set that up. It reports how your calls end and what your radio decodes. Once the score is ready, it will show for each station it decodes how likely a call is to end in a contact; while the score is being learned, every station shows a dash. It never sends WSJT-X or JTDX anything, never changes their files, never takes another program's port and never keys your radio.

## What is new in 0.5.1

0.5.1 is a fix release. No switch changes, and nothing new is sent.

- **The window says why nothing is read when your computer's clock is behind.** The Companion reads nothing WSJT-X or JTDX wrote before the moment it first started reading, once you had passed its first screen. If your computer's clock was later set back past that moment, nothing was read and the window did not say why. Now the line about WSJT-X says, for example: "When the Companion first started reading, this computer's clock said 2026-12-20 14:05 UTC. The Companion reads nothing WSJT-X or JTDX wrote before that moment, so nothing is read or sent until then." The strip at the top says **Not reading yet**. It shows only when the clock is more than two minutes behind that moment, and not while the Companion is hearing WSJT-X over the network instead of reading its files. Nothing changes on its own: once the clock passes that moment, reading starts.
- **Listening and transmitting periods follow the same rule as decodes.** While the Companion reads the files and also hears WSJT-X or JTDX on the network, a period the network placed before that same moment could still be sent as a period you were listening or transmitting in. Such periods are now dropped, as the decodes from the files are.
- **Scores for more stations at once.** A score request now carries up to 250 of the stations your radio is decoding, up from 100, as the server now takes. On a busy band, stations past the first 100 no longer wait for a later request.

## Updating

- From 0.5.0: there is no new screen, no switch changes, and every switch you had turned off stays off.
- From 0.4.x: updating does everything updating to 0.5.0 did, listed below.

## What was new in 0.5.0


- **What you sent goes with what your radio decodes.** While **Send contact outcomes** and **Send what my radio decodes** are both on, each period you were transmitting in also carries what you sent: the message, with any locator of six characters or more in it cut to four characters, its audio offset, and the transmit power you entered under **Station details**. It may be published with your callsign as the receiver. With **Send contact outcomes** off, a transmitting period says only that you were transmitting, as before.
- **Past calls from your history.** While **Send contact outcomes** is on, **Send history** also sends the text of your own past transmissions and their audio offsets. From them the server works out which stations you called in the past and whether a contact followed, and keeps that with your callsign. These past calls carry no score and are never part of the score's public test. While **Send contact outcomes** is off, your transmissions are read only to learn your callsign and locator on each day, and their text is not sent.
- **A one-time notice to send your history again.** If you sent your history with 0.4.0, a notice beside **Send history** asks you once to send it again, while **Send contact outcomes** is on. Days already sent are sent again and take the place of the earlier copy. Nothing is sent until you press **Send history**.
- **History fixes.**
  - WSJT-X 1.8 to 2.0 write no new band line when the dial moves to 30 MHz or above, so 0.4.0 could send 6 m decodes as the HF band before. Decodes from those versions are now sent only when a later transmission on the same dial proves the band; the rest are left out and counted with the lines that could not be read.
  - A transmission stamped up to a second before its period starts, as FT4 always is and FT8 is when keyed early, was put in the period before, and that period's decodes were dropped. It is now in its own period, as it is live.
  - A transmission keyed just before midnight UTC now belongs to the next day's first period, and every day's decodes stay on their day.
- **Locators and callsigns are told apart.** A callsign shaped like a locator, such as RP80AB, is kept whole when it is your own or the station you are working; a locator you type in free text is still cut. A locator in your free text, such as `Q2DX JO22OI`, is no longer taken for a callsign, so it no longer shows up as a day under another callsign.

### Updating from 0.4.x to 0.5.0

- There is no new screen, and no switch changes. If **Send contact outcomes** and **Send what my radio decodes** are on, what your radio decodes starts carrying what you sent, as above. **What is sent** says so under both switches.
- Every switch you had turned off stays off.
- Updating from 0.3.x does what updating to 0.4.0 did: if **Send contact outcomes** was on, **Send what my radio decodes** is turned on, and the window tells you once.

## What it sends once you press Carry on

The first time it opens, the program shows what it sends, with a box **Also send what my radio decodes.** (ticked) and two buttons, **Carry on** and **Stop sending**. Until you press one, nothing leaves your computer. **Carry on** turns on **Take part in OSN**: it sends your contact outcomes, and what your radio decodes if the box is ticked, with what you sent in each period you were transmitting. Each time you call a station at least twice, it records your callsign, whom you called, the band, and whether a contact was made, and sends that to the server. About once a minute it also asks the server for scores, sending your callsign, your four-character locator, your band and mode, and the callsigns your radio is decoding, each with how strongly your radio heard it.

To stop everything it sends to OSN, press **Stop sending** the first time it opens, or later turn off **Take part in OSN** under **What is sent**. While it is off, nothing is sent to OSN, and the program only asks GitHub once a day whether a newer version exists. The full details, including what is sent with your transmissions and how past calls are worked out, are at https://openspotting.org/your-data.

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
