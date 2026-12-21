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
sudo -u chiaki-web node /opt/chiaki-web/server/server.js set-password
sudo -u chiaki-web node /opt/chiaki-web/server/server.js register \
     --host 192.168.1.50 --account-id 'AbCdEfGhIjk=' --pin 12345678
sudo systemctl start chiaki-web
```

- **Install time:** on a Pi 3B+ the build takes about 30 minutes, and the installer adds a 1 GB swapfile.
- **Updating:** run the same `curl … | sudo bash` line again. Your password and PS5 registration are kept.
- **Without curl:** clone the repo and run `sudo ./deploy/setup.sh` instead.
- **PIN:** on the PS5, go to Settings → System → Remote Play → Pair Device.
- **Account ID:** this is the base64 PSN account ID. If you've already paired chiaki-ng on Windows,
  it's the same value as chiaki-ng's *PSN Account-ID* setting.
- The server's config (password hash, registration keys) is in `/opt/chiaki-web/server/config.json` (mode 600).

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
| Weak signal | 360p30 | 1.5 Mbps | Bad coverage |

These rates count against **your home connection's upload**. A *Custom* preset lets you set the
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
| **DualSense over USB, desktop Chrome/Edge** (click *Connect DualSense*) | Everything below via WebHID: buttons, sticks, analog triggers, **touchpad, gyro/accel (motion), rumble, adaptive triggers, light bar, player LEDs**. Chrome reconnects automatically after the first grant. |
| DualSense over Bluetooth, desktop Chrome/Edge | Same as USB through WebHID (Bluetooth report format with CRC is handled) |
| Any controller, Android Chrome / Quest Browser | Gamepad API: buttons, sticks, analog triggers, basic rumble. Android has no WebHID, so no touchpad, motion or adaptive triggers there |
| No controller | Keyboard (press **?** in the stream view for the key map) |

Not supported anywhere: DualSense voice-coil haptics (the PS5 sends them as an audio stream; rumble is
emulated from the rumble events instead), and the controller's mic and speaker.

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

**Not yet tested on a real PS5 or a real DualSense.** Check these first:

- Gyro axis signs, if motion controls feel inverted.
- The H.265 HDR path.

## License

AGPL-3.0, because it links chiaki-ng's library.
