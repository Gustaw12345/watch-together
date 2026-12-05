# 🍿 Watch Together

A small Windows app for watching a movie with one friend: the movie, both webcams and a text chat, sent **directly** from one computer to the other (no Discord, no server in between).

## Using it

1. Download `WatchTogether-Portable.exe` (from Releases or the latest build) and double-click it. No install needed.
   Windows may say *"Windows protected your PC"* because the app isn't signed: click **More info → Run anyway**.
   If Windows asks about the firewall, click **Allow**.
2. **The person with the movie** types their name and clicks **Host**. The top bar shows *Your address*; click **Copy** and send it to your friend.
3. **The friend** pastes that address under *My friend has the movie* and clicks **Join**. The host clicks **Accept**.
4. Pick what to watch:
   - **Play a movie file**: choose a file; it's streamed to your friend. Works with most MP4/MKV/WebM files.
   - **Share screen or window**: for files the app can't play (e.g. some MKV with DTS/AC3 sound). Open the movie in VLC and share that window.
   - **We both have the file**: each plays their own copy, kept in sync. Best picture and no lag at all.

Use headphones so the microphone doesn't pick up the movie.

## If the friend can't connect

The friend's computer has to reach the host through the host's home router. The app tries to open the router automatically (UPnP / NAT-PMP). If the top bar says *Router not opened automatically*, set up port forwarding once on the host's router, pointing to the host computer:

| Protocol | Port(s) | What it's for |
|---|---|---|
| TCP | 47100 | connecting, chat |
| UDP | 47100–47119 | video and sound |

If the host's internet provider uses shared addresses (CGNAT, the app warns about this), port forwarding can't work. Then either let the other person host (anyone can share the movie once connected), or install a free virtual LAN app such as Tailscale or Radmin VPN on both computers and use the address it shows.

On the same Wi-Fi, use the host's local address (e.g. `192.168.1.20`).

## How it works

- Electron app. The host listens on TCP 47100 (WebSocket) for the friend; that connection carries chat and the WebRTC handshake.
- Video and audio use WebRTC over UDP, restricted to ports 47100–47119. Four fixed channels are created once (camera, microphone, movie video, movie audio) and filled with `replaceTrack`, so starting/stopping a movie never renegotiates.
- The guest also tries the host's candidates with the typed public address, so a forwarded port works even through strict home routers. Google STUN is used for hole punching when ports are not forwarded.
- Movie video is sent at up to 6 Mbps / 1080p by default (adjustable: 3 / 6 / 12 Mbps), movie audio as 256 kbps stereo Opus.
- Sync mode only sends play/pause/position messages.

## Building

```
npm ci
npm start                 # run in development
npm run dist              # build dist/WatchTogether-Portable.exe and WatchTogether-Setup.exe (on Windows)
```

GitHub Actions builds both `.exe` files on every push to `main` (download them from the run's *Artifacts*) and attaches them automatically to any Release you publish (Releases → Draft a new release → tag `v1.0.0` → Publish).
