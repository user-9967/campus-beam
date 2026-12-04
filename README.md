# CampusBeam — Offline & P2P Student Data Share

Fast, ephemeral computer-to-phone and cross-device file sharing up to **1 GB** — built to load fast even on slow 2G/campus networks (`~28 KB` compressed landing payload locally, `~34 KB` over Cloudflare Edge).

**Live Demo:** [https://campus-beam.pages.dev/](https://campus-beam.pages.dev/)

## Transfer Modes

1. **Live P2P (WebRTC)** *(Zero server file storage)*
   - Hosted on Cloudflare Pages with lightweight signaling in [`functions/api/signal.js`](functions/api/signal.js).
   - Files stream peer-to-peer between sender and receiver without saving files on any server.
2. **Local Wi-Fi / Hotspot Drop** *(Zero internet data, ephemeral storage)*
   - Zero-dependency Node.js server (`node server.js`) serving your device over local Wi-Fi or Hotspot.
   - **Share & Forget:** Automatically removes completed transfers from memory and `shared-files/` seconds after download finishes, clears leftovers on startup, and expires idle items after 10 minutes.
3. **Air-Gapped QR Beam & Receiver** *(No Wi-Fi, no server)*
   - Encodes text, links, or sliced files into `CB2` QR codes (with optional PIN protection and compression) and decodes via the built-in **Receiver** tab (live camera, image upload, or `Ctrl+V` paste).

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
