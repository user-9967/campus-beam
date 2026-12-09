# CampusBeam (Campus Beam) — Unlimited Offline & P2P File Sharing

Fast, ephemeral **PC-to-phone**, **phone-to-PC**, and **PC-to-laptop** multi-file sharing with **no file size limit** — built to load fast even on slow 2G/campus networks (`~33 KB` compressed landing payload locally, `~40 KB` over Cloudflare Edge).

**Live Website:** [https://campus-beam.pages.dev/](https://campus-beam.pages.dev/)

## Transfer Modes

1. **Direct P2P & Ephemeral Edge Relay** *(Works across any browser, zero persistent storage)*
   - Hosted on Cloudflare Pages using strongly-consistent D1 signaling ([`functions/api/signal.js`](functions/api/signal.js)) and automatic ephemeral Edge Relay fallback ([`functions/api/relay.js`](functions/api/relay.js)).
   - Supports single or multiple files of **any size** — relayed chunks are deleted from D1 immediately after download.
2. **Local Wi-Fi / Hotspot Drop** *(Zero internet data, ephemeral storage)*
   - Zero-dependency Node.js server (`node server.js`) serving devices on the same Wi-Fi or Hotspot.
   - **Share & Forget:** Automatically clears completed transfers seconds after download finishes, wipes leftovers on startup, and filters out disconnected `169.254.*` virtual adapters.
3. **6-Digit Receive Code & Air-Gapped QR Receiver**
   - Every upload generates a **6-digit code** cleanly typable into the segmented OTP **Receiver** box on desktops/laptops without a camera, alongside a **Google Lens QR**, live camera **Connect**, and gallery QR photo upload.

## Run Locally

```bash
node server.js
```

Custom port:

```bash
node server.js --port 3099
```

Build minified/inlined HTML & CSS (`public/styles.css` -> `public/index.html`):

```bash
npm run build
```

Run automated verification tests:

```bash
npm test
```

## Deploy to Cloudflare Pages

```bash
npm exec --yes -- wrangler@latest pages deploy public --project-name=campus-beam --branch=main
```

## License

MIT
