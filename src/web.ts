import express, { Router } from 'express';
import fs from 'fs';
import path from 'path';
import QRCode from 'qrcode';
import { config } from './config';

/** Serves the exported web app and the /install page from the same address as the API. */
export function webApp(): Router {
  const router = Router();
  const indexHtml = path.join(config.webDir, 'index.html');

  const installQr = () => QRCode.toString(`${config.publicUrl}/install`, {
    type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#090a0d', light: '#ffffff' },
  });

  router.get('/install', async (_req, res) => {
    res.type('html').send(installPage(await installQr()));
  });

  // The QR code on its own, to print or to place on the website
  router.get('/install/qr.svg', async (_req, res) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.type('image/svg+xml').send(await installQr());
  });

  router.use(express.static(config.webDir, {
    index: false,
    setHeaders: (res, file) => {
      // Expo puts a content hash in these names, so they can be cached for good
      const hashed = file.includes(`${path.sep}_expo${path.sep}static${path.sep}`);
      res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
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
    <h2>iPhone and iPad</h2>
    <ol>
      <li>Open this page in <b>Safari</b>.</li>
      <li>Tap the <b>Share</b> button.</li>
      <li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li>
    </ol>
  </section>

  <section id="android" hidden>
    <h2>Android</h2>
    <button id="install" hidden>Install the app</button>
    <ol id="android-steps">
      <li>Open this page in <b>Chrome</b>.</li>
      <li>Tap the <b>&#8942;</b> menu.</li>
      <li>Choose <b>Add to Home screen</b> or <b>Install app</b>.</li>
    </ol>
  </section>

  <p id="installed" hidden>BrugRide is installed. Open it from your home screen.</p>
  <a href="/">Continue in the browser</a>
</main>
</body>
</html>`;
}
