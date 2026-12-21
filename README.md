# chiaki-web

PS5 Remote Play in a web browser, built on chiaki-ng's core.

```
Browser (Chrome / Edge / Quest Browser)          your server (ESXi VM or Pi 3B+)            PS5
 WebCodecs decode, canvas, AudioWorklet  ⇄ HTTPS ⇄  Caddy → Node relay → chiaki-webd  ⇄ LAN ⇄  Remote Play
 Gamepad API / WebHID DualSense           (WireGuard)              (chiaki-ng lib, native C)
```

The server runs chiaki-ng's protocol stack natively: Takion, crypto, FEC, congestion control.
It forwards the PS5's **already-encoded** H.264/H.265 frames and Opus audio to the browser
over a WebSocket. Nothing is decoded or re-encoded on the server, so a Pi 3B+ is enough.

## Install (same steps on the ESXi VM and the Pi)

Requirements:

- Ubuntu Server 24.04: x86_64 for the ESXi VM, **arm64** for the Pi 3B+. 32-bit Pi OS won't work.
- The server and the PS5 on the same LAN, both wired if you can.

```bash
curl -fsSL https://raw.githubusercontent.com/brianbri6/chiaki-web/main/install.sh | sudo bash
```

Then open the address the installer prints: `https://<server IP>`, or `https://<server IP>:8443` if port 443
was already taken. Everything else happens in the browser:

1. **Create the password.** The first visit asks for it. Whoever reaches the page first sets it,
   so do this right after installing.
2. **Add your PS5**, either way:
   - **Import** (Settings → Config → *Import settings from file*). The pairing comes with the file, so no
     PIN is needed. Missing IPs are found on the LAN by MAC, and missing MACs are asked from the console.
     Accepted files:

     | From | File | What comes across |
     |---|---|---|
     | chiaki-ng on Windows, Linux, macOS, Steam Deck | Settings → Config → *Export settings to file* (`.ini`) | Consoles, console PINs, Auto-Connect, Hidden Consoles, PSN Account-ID, and every setting with a browser equivalent (list below) |
     | chiaki, chiaki4deck, chiaki-ng on Linux | `~/.config/Chiaki/Chiaki.conf` directly | Same as above; the old single stream profile maps to Local |
     | chiaki / chiaki-ng Android | *Export Settings* (`.json`) | Consoles and their IPs (the app doesn't export stream settings) |
     | chiaki-ng Nintendo Switch | `chiaki.conf` from the SD card | Consoles, PSN Account-ID, resolution/FPS |
     | chiaki-web | *Export settings to file* (`.json`) | Everything |

     The import dialog lists what it will apply and what has no browser equivalent. Re-importing never
     duplicates a console, and it never clears a console PIN or IP that the new file lacks. PS4
     consoles are skipped.
   - **Register New**, the same dialog as chiaki-ng. Fill in:
     - *Host*: use *Find* to pick it from the LAN, or tick *Broadcast*.
     - *PSN Account-ID*: if you don't have it, use *PSN Login* or *Public Lookup*.
     - *Remote Play PIN*: on the PS5, go to Settings → System → Remote Play → Pair Device.
     - *Console Pin [Optional]*: the PS5's 4-digit Remote Play login PIN. It's entered for you
       whenever the console asks.
3. **Connect.**

Notes:

- **Install time:** on a Pi 3B+ the build takes about 30 minutes, and the installer adds a 1 GB swapfile.
- **Updating:** run the same `curl … | sudo bash` line again. Your password and consoles are kept.
- **Back up or move:** Settings → Config → *Export settings to file* saves your consoles and this
  browser's settings as JSON. It contains the pairing keys, so keep it private.
- **Ports:** the installer uses HTTPS on 443 if it's free, otherwise the first free one of 8443, 9443,
  10443 and so on. If another program owns port 80, Caddy stays off it and the http→https redirect is
  turned off; nothing else needs port 80. The internal backend uses 127.0.0.1:8080, or 18080 if 8080 is
  taken. To force a port, run `curl … | sudo CHIAKI_WEB_HTTPS_PORT=9443 bash`.
- **CLI fallbacks still work:** `node /opt/chiaki-web/server/server.js set-password` and `… register --host …`.

## Settings

The Settings screen follows chiaki-ng's desktop tabs:

| Tab | What's there |
|---|---|
| General | Action On Disconnect (Ask / Rest Mode / Nothing), Audio/Video enable, Streamer Mode, Stream Menu shortcut and combo |
| Video | Hardware Decoder (Auto / Hardware / Software), Window Type (Fit / Zoom / Stretch), start fullscreen, double-click fullscreen, hide cursor |
| Stream | **Local** and **Remote** profiles (resolution, FPS, bitrate, codec). *Auto* uses Local on your LAN and Remote over WireGuard. Quick presets down to 360p30 for cellular; auto-downgrade |
| Audio/Wifi | Output Device, Audio Buffer Size, Volume, Weak Wifi Notification, Packet Loss Reported Max, Request IDR on FEC Failure, Show Stream Stats |
| Consoles | Registered consoles: edit IP, Auto-Connect, Set Console Pin, Wake, Delete; Register New |
| Keys | Keyboard mapping for every button and both sticks (click, then press a key) |
| Controllers | Connect DualSense (WebHID), Keyboard as controller, Mouse Touchpad (finger works too on phones), Buttons By Position, Rumble strength |
| Config | PSN Login, Public Lookup, Clear Account-ID, Export/Import settings, Verbose Logging, change password |

- **Per-browser settings:** console list, PSN Account-ID and verbose logging are stored on the server.
  Everything else is per browser, so your phone and PC can use different profiles and key maps.
- **Imported from chiaki-ng:** Action On Disconnect, Audio/Video, Streamer Mode, the Stream Menu
  shortcut and combo, Hardware Decoder, Window Type (Fullscreen, Zoom and Stretch also turn on start
  fullscreen), double-click fullscreen, Hide Cursor, Local and Remote PS5 profiles (resolution, FPS,
  bitrate, codec), Audio Buffer Size, Volume, Output Device (matched by name), Weak Wifi, Packet Loss
  Max, IDR on FEC Failure, Stream Stats, Keyboard as controller, Mouse Touchpad, Buttons By Position,
  Invert Gyro, Rumble Haptics, the full keyboard map (chiaki-ng's defaults plus your changes), Verbose
  Logging, Auto-Connect and Hidden Consoles.
- **Not carried over (native-only):** settings that only make sense in a native app have no browser
  equivalent and are listed as skipped in the import dialog. That covers libplacebo, Vulkan and the
  renderer, Steam Deck options, the mic and speech processing, Dpad touchpad emulation, controller
  remapping, hole punching, window size and zoom factor, and PS4 profiles.

Logs: `journalctl -u chiaki-web -f`. For protocol-level logging, add
`Environment=CHIAKI_WEBD_VERBOSE=1` to the service.

## HTTPS (required)

Browsers only allow WebCodecs and WebHID on secure origins, even on a LAN. The installer sets up
Caddy with its own local CA for the server's LAN IP and `wg0` IP. Choose one of these:

**A. Trust Caddy's CA on each client (default).** Copy
`/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt` to each device and install it:

- **Windows:** double-click the cert → Install → Local Machine → *Trusted Root Certification Authorities*.
- **Android:** Settings → Security → More security settings → Install from storage → *CA certificate*.
  Chrome on Android accepts user-installed CAs.
- **Quest 3:** the Quest Browser may ignore user CAs. Since the headset is rooted, you can install
  the cert as a system CA. Otherwise use option B.

**B. Real certificate, nothing to install on clients.** Use a domain you own with a DNS-01 challenge.
Build Caddy with your DNS provider's plugin (for example
`xcaddy build --with github.com/caddy-dns/cloudflare`), point `ps5.example.com` at the server's
WireGuard IP, and use:

```
ps5.example.com {
	tls { dns cloudflare {env.CF_API_TOKEN} }
	reverse_proxy 127.0.0.1:8080 { flush_interval -1 }
}
```

Some routers block DNS answers that point to private IPs (DNS rebinding protection). If the name
doesn't resolve on your LAN, add an exception for it.

## WireGuard

The client's `AllowedIPs` must include the server's address, either its WireGuard IP or the LAN subnet.
Only the browser↔server leg crosses the tunnel. PS5 discovery, wake-up and the Takion stream all stay
on the LAN, so WireGuard's 1420 MTU doesn't affect them. Don't port-forward 443: keep it reachable
only through WireGuard.

## Quality and cellular

The PS5 encodes at whatever profile a session requests, so on cellular you just ask for less:

| Preset | Resolution | Bitrate | Use |
|---|---|---|---|
| LAN | 1080p60 | 15 Mbps | Home network |
| Fast VPN | 720p60 | 10 Mbps | Good Wi-Fi or fibre |
| Cellular | 720p30 | 5 Mbps | Strong 5G/LTE |
| Cellular | 540p30 | 3 Mbps | Typical LTE |
| Weak signal | 360p30 | 2 Mbps | Bad coverage |

These rates count against **your home connection's upload**. The lowest bitrate is 2 Mbps, the same
minimum as chiaki-ng; below that the PS5's stream glitches. A *Custom* preset lets you set the
resolution, fps and bitrate yourself.

- **Changing quality reconnects** in about 2 seconds, because the PS5 can't switch profiles mid-session.
- **Auto downgrade:** if the VPN link falls behind, the server drops video until the next keyframe,
  so delay doesn't pile up, and asks the PS5 for a new one. If that happens 3 times in 15 s, the
  client reconnects one preset lower (you can turn this off).
- **Codec:** the PS5 encodes whatever codec the client requests. chiaki-ng's GUI defaults a PS5 to
  H.265, and the default here is **Auto**: H.265 when the browser can hardware-decode HEVC, otherwise
  H.264. H.265 needs about 30–40% less bandwidth for the same picture, which matters most on cellular.
  The stats overlay shows which codec was chosen. If you force H.265 and the screen stays black,
  that browser can't decode it.

## Controllers

| Setup | What works |
|---|---|
| **DualSense over USB, desktop Chrome/Edge** (tap *DualSense detected: enable full support* once; after that it attaches by itself) | Everything below via WebHID: buttons, sticks, analog triggers, **touchpad, gyro/accel (motion), rumble, adaptive triggers, light bar, player LEDs**. Chrome reconnects automatically after the first grant. |
| DualSense over Bluetooth, desktop Chrome/Edge | Same as USB through WebHID (Bluetooth report format with CRC is handled) |
| Any controller, Android Chrome / Quest Browser | Gamepad API: buttons, sticks, analog triggers, basic rumble. Android has no WebHID, so no touchpad, motion or adaptive triggers there |
| No controller | Keyboard (press **?** in the stream view for the key map) |

**Detecting controllers:**

- **First time:** when a DualSense appears as a gamepad, chiaki-web shows a *DualSense detected: enable
  full support* button on the home screen and in the stream menu. The browser needs one tap to allow it.
- **After that:** it attaches by itself on page load and whenever it's plugged in.
- **Fallback:** if its WebHID reports stop arriving (for example another app is holding the controller),
  input falls back to the normal Gamepad API, so the controls never go dead.
- **Several controllers:** *Settings → Controllers → Default Controller* chooses which one drives the PS5.
  *Auto* uses the one you touched last, with the DualSense preferred; you can also pick a specific pad.
  Browsers only list a gamepad after you press a button on it.

**DualSense haptics over USB:** these work like chiaki-ng's desktop app. The PS5's haptics audio is
played on the controller's own 4-channel USB audio device (channels 3 and 4 drive the voice-coil
actuators), resampled from 3 kHz to 48 kHz, with at most 60 ms queued.

- **Turning it on:** go to Settings → Controllers → *Enable & test haptics*. You do this once. The
  browser asks for microphone permission, which is only used to read audio device names so the
  DualSense's output can be found.
- **Strength:** set by *True Haptics Intensity*, which is imported from chiaki-ng's `haptic_override`.
- **Channels:** the DualSense audio device must run with 4 channels:
  - Windows: Sound settings → the DualSense → *Quadraphonic*
  - macOS: Audio MIDI Setup → quadraphonic
  - Linux: profile *Analog Surround 4.0*
- **Browser:** this needs Chrome or Edge on a computer. It uses WebHID together with choosing an audio
  output for the page.

**Rumble emulation** is used everywhere else: for a DualSense over Bluetooth, an Xbox or other gamepad,
or if haptics audio isn't enabled. In that case chiaki-webd converts the haptics stream into rumble the
same way chiaki-ng does for non-DualSense pads, and *Rumble Haptics* scales it. Controllers → *Test
rumble* checks whether your browser can vibrate the controller. Not supported: the controller's speaker.

## Touch controls

These are chiaki-ng Android's on-screen controller, with the same layout, artwork and behavior:

- **Sticks:** they float, starting where your finger lands.
- **D-pad:** 8 directions with a center deadzone.
- **Touchpad:** a short tap clicks it, and holding still for half a second keeps it pressed.
- **Buttons:** the L1/L2/R1/R2 shoulders, face buttons, L3/R3, Create, Options and PS. Each press
  gives a short vibration.

When they appear:

| Setting (Controllers → On-Screen Controls) | When the controls show |
|---|---|
| Auto (default) | On a touchscreen phone or tablet, while no controller is connected. They hide when a gamepad or DualSense connects and come back when it disconnects |
| Always on | Every time |
| Touchpad Only | Just a full-size touchpad, like Android's *Touchpad Only* |
| Off | Never |

Their look is adjustable under Controllers: *On-Screen Controls opacity* (default 100%) and *Touchpad Only
opacity*. Touchpad Only defaults to 0%, so it's invisible but still works.

During a stream, tap an empty area to open the menu. Its **PS** button acts like the controller's
PS button: a tap is a short press (Control Center) and holding it is a long press (Home). Its **On-Screen Controls** and **Touchpad Only**
buttons toggle them for that page.

## Microphone

The mic works like chiaki-ng desktop:

- **Starts muted:** the DualSense's mute LED is lit while muted.
- **Toggling:** press the **DualSense mute button**, or the **🎤** button in the stream menu.
- **What's sent:** the browser sends 16 kHz voice audio to the server. chiaki-webd upsamples it and
  encodes it with chiaki's own Opus encoder, using the same 48 kHz stereo, 10 ms frames as chiaki-ng.
  Upload is about 256 kbps while the mic is on, and nothing while it's muted.
- **Settings (Audio/Wifi):**
  - *Input Device*: Auto uses the DualSense's own mic when it's connected.
  - *Start Mic Unmuted*
  - *Speech Processing*: the browser's noise suppression and echo cancellation.

  All three are imported from chiaki-ng.
- **Permission:** the browser asks for microphone permission the first time.

## Moving between networks

No reload is needed when you move between home Wi-Fi and a hotspot over WireGuard:

- **How it notices:** the page re-checks which network it's on (Local or Remote) when the browser
  reports a connection change, when the page comes back to the foreground, and every 5 seconds. The
  home-screen badge updates.
- **During a stream:** with *Use Profile: Auto*, chiaki-web switches to that network's profile, holding
  the last frame as it does for any switch.
- **When the connection drops:** if a network switch breaks or stalls the connection (no video or audio
  for 4 seconds), the stream reconnects by itself for up to a minute. It shows *Connection lost,
  reconnecting…* in the middle of the screen while the new network and VPN come up, and keeps the mic
  state. If the PS5 itself ends the session (rest mode, another device taking over), the stream ends
  normally.

## Switching quality during a stream

Pick a profile or quality from the stream menu. chiaki-web then:

1. Holds the last frame on screen with a small "Switching…" chip.
2. Ends the current PS5 session completely, and waits until the server confirms the streamer has exited.
3. Opens a new session with the new resolution, FPS, bitrate and codec. If the PS5 still reports itself
   busy, it retries with backoff for up to about 15 seconds.
4. Replaces the held frame with the first frame of the new stream.

Automatic downgrade on a slow connection uses the same path. If a profile asks for H.265 and the
browser can't decode it (for example a profile imported from desktop chiaki-ng, opened on a phone),
the stream switches itself to H.264 instead of failing.

## Raspberry Pi 3B+ notes

- **Choose the 3B+ over the 3B:** its Ethernet reaches about 300 Mbps, against 100 Mbps on the 3B.
  Both are enough for one stream.
- **Power:** use a proper 5 V 2.5 A supply. Undervoltage throttling shows up as stutter.
  Check `cat /sys/class/thermal/thermal_zone0/temp` under load.
- **Load:** one 1080p60 stream at 15 Mbps uses a small fraction of the CPU. Most of it is OpenSSL AES
  on the PS5 leg plus TLS and WireGuard encryption.
- **Storage:** a USB SSD lasts longer than an SD card, but nothing here writes much.

## Troubleshooting

| Message | Fix |
|---|---|
| `Connection Refused in Session Request` | Remote Play is off on the PS5, or the registration is stale: re-run `register` |
| `RP in use` | Another device is streaming. Here, a second browser takes over from the first |
| `Remote Play version mismatch` | Update chiaki-ng: `CHIAKI_REF=main ./streamer/build.sh` |
| Black screen, audio plays | The codec isn't supported by this browser. Use Auto or H.264 |
| "Not a secure context" toast | Open the page over `https://`, not `http://` |
| Stutter on cellular | Use a lower preset, or leave auto-downgrade on |

## Layout

```
streamer/chiaki-webd.c   native session: PS5 ⇄ stdin/stdout framing (also regist/wake/discover)
streamer/build.sh        builds chiaki-ng's lib (pinned commit) and links chiaki-webd
server/server.js         HTTPS-fronted relay, login, one session at a time, congestion handling
web/                     client: WebCodecs video, Opus audio worklet, Gamepad API, WebHID DualSense
deploy/                  setup.sh, Caddyfile, systemd unit
```

**Wire protocol:** the streamer and server exchange frames of `[u8 type][u32 LE length][payload]`.
The server strips the length and forwards `[type][payload]` over the WebSocket. Media goes as binary
messages and events go as JSON text. See the header of `chiaki-webd.c` for the message types.

## Status

Verified so far:

- chiaki-ng's core builds on Ubuntu 24.04 and `chiaki-webd` links cleanly.
- The full server → browser path was tested in Chrome against a simulated PS5 sending real H.264 and
  Opus: 720p60 decoded at 59 fps, keyboard input reached the streamer, disconnect worked.
- The congestion drop and IDR path was tested with a stalled client.
- DualSense report parsing and output were checked against hand-built USB reports.
- The browser setup flow was tested end to end in Chrome against a simulated PS5: first-run
  password, LAN discovery, PIN pairing (including the error for a wrong PIN), console PIN
  auto-entry, the login-PIN prompt, all eight settings tabs, key remapping, export, and
  disconnect.
- Profile switching was tested in Chrome against a simulated PS5 that stays busy after each session:
  across 70 samples the screen never went black, the old session always ended before the new one
  started, and the busy retry worked.
- Touch controls were tested on an emulated touchscreen phone with real multi-touch events: buttons,
  the D-pad diagonal, a floating stick at the same time as R2, touchpad tap-to-click, and Touchpad Only.
- Import was checked against files written exactly as each app writes them: chiaki-ng desktop `.ini` and
  legacy `Chiaki.conf` via real Qt `QSettings`, Android JSON in Moshi's format, and Switch `chiaki.conf`.
  All of them were also imported end to end in Chrome.
- chiaki-ng `.ini` parsing was checked against 40 files written by real Qt `QSettings`, with random
  and edge-case key bytes: all 60 consoles matched exactly.

**Not yet tested on a real PS5 or a real DualSense.** Check these first:

- Gyro axis signs, if motion controls feel inverted.
- The H.265 HDR path.

## License

AGPL-3.0, because it links chiaki-ng's library.
