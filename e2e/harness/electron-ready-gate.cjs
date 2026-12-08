'use strict';

// Preloaded via `-r` when E2E launches Electron with an explicit
// `executablePath`: Playwright omits its own `loader.js` when `executablePath`
// is set, which allows `app.whenReady()` to create and navigate the main
// BrowserWindow while `CRBrowser.connect()` is still arming
// `Target.setAutoAttach`. If the initial navigation commits while `Page.enable`
// and `Page.getFrameTree` are racing, Playwright sees an empty initial frame
// tree (`url: ""`), misses `Page.frameNavigated`, and hangs in
// `electron.launch()` until timeout even though the window finished loading.
//
// This mirrors Playwright's ready-gate without appending `--password-store=basic`
// so Linux E2E continues to exercise `gnome-libsecret` and fail closed when no
// Secret Service is available.
const { app } = require('electron');

const idx = process.argv.indexOf('-r');
if (idx !== -1 && process.argv[idx + 1] === __filename) {
  process.argv.splice(idx, 2);
}

const originalWhenReady = app.whenReady();
const originalEmit = app.emit.bind(app);
let readyEventArgs;
app.emit = (event, ...args) => {
  if (event === 'ready') {
    readyEventArgs = args;
    return app.listenerCount('ready') > 0;
  }
  return originalEmit(event, ...args);
};

let isReady = false;
let whenReadyCallback;
const whenReadyPromise = new Promise((resolve) => {
  whenReadyCallback = resolve;
});

app.isReady = () => isReady;
app.whenReady = () => whenReadyPromise;

globalThis.__playwright_run = async () => {
  const event = await originalWhenReady;
  app.emit = originalEmit;
  isReady = true;
  whenReadyCallback(event);
  originalEmit('ready', ...(readyEventArgs ?? []));
};
