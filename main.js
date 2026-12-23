import { BrowserWindow, Menu, app, dialog, powerSaveBlocker, screen, shell } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { createStore, newer, update } from "./updates.js";

const PORT = 4747;
const PAGE = `http://localhost:${PORT}/`;
const HOUR = 3_600_000;
const own = JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8"));
/** `--smoke=file`: open on saved data, write what happened to the file, and close. Used by the build. */
const smoke = app.commandLine.getSwitchValue("smoke");
const base = (smoke && process.env.JFK_IDS_UPDATES) || own.updates;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let store;
let running = null;
let ready = null; // a downloaded version waiting for the next start
let window;

function finish(result) {
  writeFileSync(smoke, JSON.stringify(result));
  app.exit(result.ok ? 0 : 1);
}
function stop(message, detail) {
  if (smoke) return finish({ ok: false, message, detail });
  dialog.showErrorBox(message, detail);
  app.exit(1);
}

const portFree = () => new Promise((resolve) => {
  const test = createServer();
  test.once("error", () => resolve(false));
  test.listen(PORT, "127.0.0.1", () => test.close(() => resolve(true)));
});

/** The version that came inside this app. */
function installBundled(force = false) {
  const folder = join(app.getAppPath(), "payload");
  const { version, sha256 } = JSON.parse(readFileSync(join(folder, "latest.json"), "utf8"));
  const best = store.versions()[0];
  if (force || (!store.failed(version) && (!best || newer(version, best)))) store.install(version, readFileSync(join(folder, "app.json.gz")), sha256);
  return version;
}

async function look(ms) {
  const have = ready ?? running ?? store.versions()[0] ?? "0.0.0";
  const found = await update({ store, have, shell: own.shell, base, fetch, signal: AbortSignal.timeout(ms) });
  if (found.status === "installed" && running) ready = found.version;
  return found;
}

function place() {
  try {
    const b = JSON.parse(readFileSync(join(app.getPath("userData"), "window.json"), "utf8"));
    const seen = screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 20 && b.y < a.y + a.height - 80);
    if (seen && b.width >= 400 && b.height >= 300) return { x: b.x, y: b.y, width: b.width, height: b.height };
  } catch {}
  return { width: 880, height: Math.min(980, screen.getPrimaryDisplay().workArea.height) };
}

function openWindow() {
  window = new BrowserWindow({ ...place(), title: "JFK IDS", backgroundColor: "#a3a3a3", autoHideMenuBar: true, show: !smoke, webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, autoplayPolicy: "no-user-gesture-required" } });
  window.on("close", () => {
    try {
      writeFileSync(join(app.getPath("userData"), "window.json"), JSON.stringify(window.getNormalBounds()));
    } catch {}
  });
  const { webContents: page } = window;
  page.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  page.on("will-navigate", (e, url) => { if (!url.startsWith(PAGE)) e.preventDefault(); });
  page.on("render-process-gone", (_, why) => { if (why.reason !== "clean-exit") page.reload(); });
  page.session.setPermissionRequestHandler((_, __, answer) => answer(false));
}

/** True once the page has drawn something that matches. */
async function shows(script, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100))
    if (await window.webContents.executeJavaScript(script).catch(() => false)) return true;
  return false;
}

async function open(version) {
  const folder = store.path(version);
  store.starting(version);
  const server = await createRequire(import.meta.url)(join(folder, "server.cjs")).startServer({ port: PORT, page: join(folder, "web"), pictures: join(folder, "sop-images"), replay: Boolean(smoke) });
  try {
    await window.loadURL(PAGE);
    if (!(await shows("document.querySelector('#root')?.childElementCount > 0", 15_000))) throw new Error("the page stayed empty");
  } catch (e) {
    server.close();
    throw e;
  }
  store.started(version);
  running = version;
}

const newApp = (version) => dialog.showMessageBox(window, { message: `JFK IDS ${version} needs a new copy of the app`, detail: "Download it and replace the one you have. Your settings are kept. Until then this version keeps working.", buttons: ["Download", "Later"], cancelId: 1 }).then(({ response }) => { if (response === 0) void shell.openExternal(own.updates.replace(/\/download$/, "")); });

async function askForUpdate() {
  const found = await look(60_000).catch((e) => e);
  if (found.status === "download") return newApp(found.version);
  if (ready) {
    const { response } = await dialog.showMessageBox(window, { message: `JFK IDS ${ready} is ready`, detail: "It starts the next time you open JFK IDS. Restarting takes a few seconds.", buttons: ["Restart now", "Later"], cancelId: 1, defaultId: 1 });
    if (response === 0) { app.relaunch(); app.quit(); }
    return;
  }
  await dialog.showMessageBox(window, found instanceof Error ? { type: "warning", message: "Couldn't check for updates", detail: found.message } : { message: "JFK IDS is up to date", detail: `Version ${running}` });
}

function menu() {
  const check = { label: "Check for Updates…", click: () => void askForUpdate() };
  const about = { label: "About JFK IDS", click: () => void dialog.showMessageBox(window, { message: `JFK IDS ${running}`, detail: "For VATSIM simulation only. Not for separation or conflict alerts." }) };
  const mac = process.platform === "darwin";
  // No & in the names: Alt plus a letter belongs to the IDS pages.
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "JFK IDS", submenu: [about, check, { type: "separator" }, ...(mac ? [{ role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }] : []), { role: "quit" }] },
    { label: "Edit", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    { label: "View", submenu: [{ role: "reload" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }, { type: "separator" }, { label: "Open in Browser", click: () => void shell.openExternal(PAGE) }] },
    { label: "Window", submenu: [{ role: "minimize" }, { role: "close" }] },
  ]));
}

async function main() {
  if (!(await portFree())) return stop("JFK IDS is already running", "Another copy is open, or it is still running in a Terminal window. Close that one (Ctrl+C in Terminal), then open JFK IDS again.");
  store = createStore(join(app.getPath("userData"), "app"));
  installBundled();
  openWindow();
  await window.loadURL("data:text/html,<body style='font:18px sans-serif;padding:40px;background:%23a3a3a3'>Checking for updates.");
  // A slow or missing connection must never keep the IDS from opening.
  const first = smoke && !process.env.JFK_IDS_UPDATES ? null : await look(8_000).catch((e) => void console.warn(`update: ${e.message}`));

  const problems = [];
  for (const version of [...store.versions(), null]) {
    try {
      await open(version ?? installBundled(true));
      break;
    } catch (e) {
      problems.push(String(e?.message ?? e));
      if (version === null) return stop("JFK IDS couldn't start", problems.join("\n"));
      store.fail(version);
    }
  }
  menu();
  powerSaveBlocker.start("prevent-app-suspension");
  if (smoke) {
    const ok = await shows("document.querySelector('[data-testid=atis-letter]')?.textContent === 'D'", 20_000);
    return finish({ ok, version: running, problems, platform: process.platform, arch: process.arch });
  }
  if (first?.status === "download") void newApp(first.version);
  setInterval(() => void look(60_000).catch((e) => console.warn(`update: ${e.message}`)), HOUR);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.on("before-quit", () => store?.cancel());
  app.on("window-all-closed", () => app.quit());
  app.whenReady().then(main).catch((e) => stop("JFK IDS couldn't start", String(e?.stack ?? e)));
}
