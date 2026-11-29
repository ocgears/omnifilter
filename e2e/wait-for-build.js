// Waits until the first web server in playwright.config.js has finished
// building dist/ (and started serving it), so the second server never reads
// stale dist/index.html CSP hashes from an earlier local build.
const fs = require('fs');
const path = require('path');

const index = path.join(__dirname, '..', 'dist', 'index.html');
const readyUrl = process.env.E2E_BUILD_URL;
const started = Date.now();

async function ready() {
  if (!readyUrl) return fs.existsSync(index);
  try {
    const res = await fetch(readyUrl, { signal: AbortSignal.timeout(2000) });
    return res.ok && fs.existsSync(index);
  } catch (e) {
    return false;
  }
}

(async function wait() {
  if (await ready()) process.exit(0);
  if (Date.now() - started > 170000) {
    console.error('No fresh build in dist/ after 170 s');
    process.exit(1);
  }
  setTimeout(wait, 500);
})();
