import express, { Router } from 'express';
import fs from 'fs';
import path from 'path';
import QRCode from 'qrcode';
import { config } from './config';

/** Serves the exported web app and the /install page from the same address as the API. */
export function webApp(): Router {
  const router = Router();
  const indexHtml = path.join(config.webDir, 'index.html');

  let cachedQrPromise: Promise<string> | null = null;
  const installQr = () => {
    if (!cachedQrPromise) {
      cachedQrPromise = QRCode.toString(`${config.publicUrl}/install`, {
        type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#090a0d', light: '#ffffff' },
      }).catch((err) => {
        cachedQrPromise = null;
        throw err;
      });
    }
    return cachedQrPromise;
  };
  // Precompute the install QR code once at startup
  void installQr().catch(() => {});

  router.get('/install', async (_req, res) => {
    res.type('html').send(installPage(await installQr()));
  });

  // The QR code on its own, to print or to place on the website
  router.get('/install/qr.svg', async (_req, res) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('image/svg+xml').send(await installQr());
  });

  router.use(express.static(config.webDir, {
    index: false,
    setHeaders: (res, file) => {
      // Expo puts a content hash in these names, so they can be cached for good
      const hashed = file.includes(`${path.sep}_expo${path.sep}static${path.sep}`);
      res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      if (path.basename(file) === 'sw.js') {
        res.setHeader('Service-Worker-Allowed', '/');
      }
    },
  }));

  // Any other page address opens the app; missing files stay a 404
  router.get('/{*path}', (req, res, next) => {
    if (path.extname(req.path) || !fs.existsSync(indexHtml)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexHtml);
  });

  return router;
}

/** The logo of a phone system, shown next to its heading (shapes from the Simple Icons collection). */
const osLogo = (path: string) =>
  `<svg class="os" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const APPLE_LOGO = osLogo('M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701');
const ANDROID_LOGO = osLogo('M18.4395 5.5586c-.675 1.1664-1.352 2.3318-2.0274 3.498-.0366-.0155-.0742-.0286-.1113-.043-1.8249-.6957-3.484-.8-4.42-.787-1.8551.0185-3.3544.4643-4.2597.8203-.084-.1494-1.7526-3.021-2.0215-3.4864a1.1451 1.1451 0 0 0-.1406-.1914c-.3312-.364-.9054-.4859-1.379-.203-.475.282-.7136.9361-.3886 1.5019 1.9466 3.3696-.0966-.2158 1.9473 3.3593.0172.031-.4946.2642-1.3926 1.0177C2.8987 12.176.452 14.772 0 18.9902h24c-.119-1.1108-.3686-2.099-.7461-3.0683-.7438-1.9118-1.8435-3.2928-2.7402-4.1836a12.1048 12.1048 0 0 0-2.1309-1.6875c.6594-1.122 1.312-2.2559 1.9649-3.3848.2077-.3615.1886-.7956-.0079-1.1191a1.1001 1.1001 0 0 0-.8515-.5332c-.5225-.0536-.9392.3128-1.0488.5449zm-.0391 8.461c.3944.5926.324 1.3306-.1563 1.6503-.4799.3197-1.188.0985-1.582-.4941-.3944-.5927-.324-1.3307.1563-1.6504.4727-.315 1.1812-.1086 1.582.4941zM7.207 13.5273c.4803.3197.5506 1.0577.1563 1.6504-.394.5926-1.1038.8138-1.584.4941-.48-.3197-.5503-1.0577-.1563-1.6504.4008-.6021 1.1087-.8106 1.584-.4941z');

/** Small drawings of the buttons the visitor has to look for in the browser. */
const glyph = (paths: string) =>
  `<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const SHARE_GLYPH = glyph('<path d="M12 2v13"/><path d="m16 6-4-4-4 4"/><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/>');
const ADD_GLYPH = glyph('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 12h8"/><path d="M12 8v8"/>');

function installPage(qr: string): string {
  const host = new URL(config.publicUrl).host;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Install BrugRide</title>
<meta name="description" content="Put BrugRide on your phone and book a taxi in Bruges.">
<meta name="theme-color" content="#090a0d">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="BrugRide">
<link rel="manifest" href="/manifest.json">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="icon" href="/icons/icon-192.png">
<link rel="stylesheet" href="/install.css">
<script src="/install.js" defer></script>
</head>
<body>
<main>
  <img class="icon" src="/icons/icon-512.png" alt="" width="112" height="112">
  <h1>Install BrugRide</h1>
  <p class="lead">Book a taxi in Bruges from your home screen. No app store needed.</p>

  <section id="desktop">
    <div class="qr" role="img" aria-label="QR code that opens this page on your phone">${qr}</div>
    <p>Scan with your phone's camera</p>
    <p class="url">${host}/install</p>
  </section>

  <section id="ios" hidden>
    <h2>${APPLE_LOGO}iPhone and iPad</h2>
    <ol>
      <li>Open this page in <b>Safari</b>.</li>
      <li>Tap the <b>Share</b> button ${SHARE_GLYPH}. If you do not see it, tap <b>&#8943;</b> first.</li>
      <li>Choose <b>Add to Home Screen</b> ${ADD_GLYPH}, then <b>Add</b>.</li>
    </ol>
    <p class="note">The BrugRide icon then sits on your home screen and opens like any other app.</p>
  </section>

  <section id="android" hidden>
    <h2>${ANDROID_LOGO}Android</h2>
    <button id="install" hidden>Install the app</button>
    <ol id="android-steps">
      <li>Open this page in <b>Chrome</b>.</li>
      <li>Tap the <b>&#8942;</b> menu.</li>
      <li>Choose <b>Add to Home screen</b> or <b>Install app</b>.</li>
    </ol>
    <p class="note">The BrugRide icon then sits on your home screen and opens like any other app.</p>
  </section>

  <p id="installed" hidden>BrugRide is installed. Open it from your home screen.</p>
  <a href="/">Continue in the browser</a>
</main>
</body>
</html>`;
}
