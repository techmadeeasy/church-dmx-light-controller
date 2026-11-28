# Church DMX Light Controller

A browser-based DMX lighting controller for churches and small venues. It sends **Art-Net**, so it works with any Art-Net to DMX adapter. It runs on a Windows PC, and any phone, tablet or laptop on the same network can open the controls in a web browser.

```
Browser (any device) ──WebSocket──► Node.js on the lighting PC ──Art-Net UDP 6454──► Art-Net adapter ──DMX──► lights
```

Built-in fixture profiles: **Viva Afrika HMH-7 MKIII** moving head (14-channel and 9-channel modes), a generic 1-channel dimmer and generic RGBW.

---

## Install on Windows (step by step)

You only do this once.

### 1. Install Node.js
1. Go to https://nodejs.org and download the **LTS** version for Windows.
2. Run the installer and accept the defaults.
3. Check it worked: press **Start**, type `cmd` and press Enter. In the black window type `node --version` and press Enter. You should see something like `v22.x.x`.

### 2. Install Git
This lets you download the app and get updates with one double-click.
1. Go to https://git-scm.com/download/win and download **Git for Windows**.
2. Run the installer and accept the defaults.

> No Git? On the GitHub page, click the green **Code** button, choose **Download ZIP**, then right-click the ZIP and choose **Extract All**. Updates then mean downloading the ZIP again, and `update.bat` will not work.

### 3. Download the controller
1. Open **Command Prompt** (Start → type `cmd` → Enter).
2. Paste these two lines, pressing Enter after each:
   ```
   cd %USERPROFILE%\Documents
   git clone https://github.com/techmadeeasy/church-dmx-light-controller.git
   ```
3. The app is now in `Documents\church-dmx-light-controller`.

### 4. Start it
1. Open `Documents\church-dmx-light-controller` in File Explorer.
2. Double-click **`start.bat`**. The first run needs internet for about a minute while it installs.
3. Your browser opens at **http://localhost:3000**.
4. If **Windows Firewall** asks about Node.js, tick **Private networks** and click **Allow**. This is needed for Art-Net and for phones and tablets to connect.

Keep the black window open while you use the lights. Closing it stops the controller.

> Tip: right-click `start.bat` → **Send to → Desktop (create shortcut)** to get a desktop icon.

### 5. Connect the Art-Net adapter
1. Plug the Art-Net adapter into the PC's network port, or into the same network switch as the PC.
2. Find the adapter's IP address in its manual or on its label. It often starts with `2.` or `10.`, or it is on your normal network (`192.168.x.x`).
3. The PC must be on the **same subnet** as the adapter. In the app, **Settings** lists the PC's IP addresses so you can compare. If they don't match, set a fixed IP on the PC's network adapter (Windows Settings → Network → Ethernet → IP assignment → Edit → Manual), for example adapter `2.0.0.10` → PC `2.0.0.1`, subnet mask `255.0.0.0`.
4. In the app go to **Settings**, enter the adapter's IP and its **universe** (usually `0`), and click **Apply**. To test, you can also use `255.255.255.255`, which sends to every device on the network.
5. The **Art-Net** pill in the top bar should turn green and show about `40/s`.

### 6. Set up the lights (Viva Afrika HMH-7 MKIII)
On each light, use its menu buttons to:
- set **14-channel mode**
- set the DMX address. The default setup expects 4 lights:

| Light | Address on display |
|---|---|
| Moving Head 1 | `d001` |
| Moving Head 2 | `d015` |
| Moving Head 3 | `d029` |
| Moving Head 4 | `d043` |

For more or fewer lights, or different addresses, use the **Patch** tab and click **Save patch**. Each 14-channel light uses 14 addresses, so the next light starts 14 higher.

Daisy-chain the DMX cables from the adapter through each light, and put a 120 Ω terminator in the last light's DMX output if you have one.

---

## Updating to the latest version
Double-click **`update.bat`**. Your lights setup, scenes and settings are kept, because they live in the `data` folder, which updates never touch.

## Using it
- **Live**: tap lights to select them (tap again to deselect, or use **All**). Then set intensity, colour, white, position (drag on the pad), move speed and strobe. The built-in auto and sound-to-light programs are here too.
- **Scenes**: set up a look, type a name (for example "Worship") and press **Save**. Tap a scene to bring it back, fading over the number of seconds in **Fade**. Saving with the same name updates the scene.
- **Master** fader dims everything. **BLACKOUT**, or the **B** key, turns all lights off instantly and back on.
- **From a phone or tablet**: connect it to the same Wi-Fi or network as the PC and open the address shown under **Settings → This computer's network**, for example `http://192.168.1.20:3000`.

---

## Troubleshooting

| Problem | What to check |
|---|---|
| Browser says "can't connect" | Is the black `start.bat` window still open? If it closed, run it again and read any error it shows. |
| "Port 3000 is already in use" | The controller is already running in another window. Close the other one. |
| Art-Net pill is **red** | Hover over it or open the **Logs** tab. The error includes a hint, such as wrong subnet, unplugged cable or firewall. |
| Art-Net pill is green but lights don't move | Open **DMX Monitor**. If the numbers change when you move faders, the app is fine: check the light's address and channel mode, the DMX cables, and the adapter's universe setting. |
| Only some lights work | The addresses on the lights don't match the **Patch** tab, or two lights overlap. |
| Phone can't connect | It must be on the same network as the PC, and Windows Firewall must allow Node.js on **Private** networks. The PC's network should be set to Private, not Public. |
| Light acts strangely | Select it and click **Reset fixture** under Built-in programs. The motors re-home in a few seconds. |

**Reporting a problem:** open the **Logs** tab → **Download diagnostics** and send that file. It contains settings, network adapters, the patch, the current DMX output and the last 500 log lines. Log files are also saved in the `logs` folder, one file per day.

**Check whether Art-Net is reaching the network:** on another computer on the lighting network, run `npm run monitor` in the app folder. It prints every Art-Net frame it hears. Close other lighting software first.

---

## For developers

```
npm install
npm test        # packet format, fixture channel maps, scenes/fades, full HTTP + WebSocket + UDP round trip
npm start       # or: LOG_LEVEL=debug npm start
```

Environment variables: `PORT` (default 3000), `ARTNET_HOST` (overrides the saved IP), `LOG_LEVEL` (`debug`, `info`, `warn`, `error`).

| Path | What it is |
|---|---|
| `src/artnet.js` | ArtDmx packet build/parse, sender with rate-limited error logging |
| `src/fixtures.js` | Fixture profiles and patch validation. **Add new light types here.** |
| `src/show.js` | Live state, scenes, fades, blackout, master, rendering to the 512-channel universe |
| `src/server.js` | HTTP API, WebSocket, static files |
| `src/logger.js` | Structured logs: JSON-lines file, console, and in-memory for the UI |
| `public/` | Browser UI (plain HTML/JS/CSS, no build step) |
| `tools/artnet-monitor.js` | Art-Net sniffer for troubleshooting |
| `data/` | Saved patch, scenes and settings. Created at runtime and not in Git. |
| `logs/` | Daily log files. Created at runtime and not in Git. |

**Adding a fixture type:** add an entry to `PROFILES` in `src/fixtures.js` with `name`, `channels`, `features` and an `encode(state)` function that returns one DMX value per channel. Then add a test in `test/fixtures.test.js` that checks the values against the fixture's manual.

**HMH-7 MKIII 14-channel map** (from the manufacturer's manual): 1 pan, 2 pan fine, 3 tilt, 4 tilt fine, 5 pan/tilt speed, 6 dimmer/strobe (0–7 off, 8–134 dim, 135–239 strobe 1–20 Hz, 240–255 on), 7 red, 8 green, 9 blue, 10 white, 11 colour macro, 12 colour jump speed, 13 auto programs, 14 reset (150–200).

## License

MIT. See [LICENSE](LICENSE).
