/**
 * The desktop application.
 *
 * ## Why the app *is* the control plane
 *
 * The obvious shape would be a window that launches `ssh-manager control` and
 * points at it. That is what the earlier 104 KB Swift shell did, and it has one
 * flaw that disqualifies it as a product: it needs Node and the npm package
 * already installed. Somebody who downloads a `.dmg` has neither, and telling
 * them to install Node first is telling them to use the CLI.
 *
 * So this process imports the control plane and runs it in-process. Electron
 * already ships a Node runtime; using it means the app is genuinely
 * self-contained, with no second process to supervise, no port handshake to get
 * wrong, and no orphan left behind when the window is closed.
 *
 * ## What the window is
 *
 * A BrowserWindow on `http://127.0.0.1:<port>/?token=…` — the same interface
 * `ssh-manager control` serves, byte for byte. There is deliberately no
 * separate desktop UI: two implementations of the same screens is exactly the
 * trap this project climbed out of when the single-file page was deleted.
 */
import { app, BrowserWindow, dialog, Menu, nativeTheme, net, shell, Tray, nativeImage, Notification } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { localShellLaunch, localShellName } from './local-shell.mjs';
import { nativeLanguage, nativeText } from './locale.mjs';
import { applicationMenuTemplate, contextMenuTemplate } from './native-menu.mjs';
import { createSelfUpdater } from './self-updater.mjs';
import { quitAfterStop, shouldQuitOnWindowAllClosed } from './window-close.mjs';
import { Announcements } from './announcements.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The language of the menus, tray and notifications: the one chosen in the
 * interface, else the system's. Read each time, because it can change while the
 * application runs. `app.getLocale()` is only meaningful once the app is ready,
 * and every caller runs after that.
 */
const nativeLang = () => nativeLanguage({ systemLocale: app.getLocale() });
const text = (message, values) => nativeText(message, values, nativeLang());

/**
 * The engine lives two directories up in the repository, and inside
 * `app.asar.unpacked` in a packaged build. Resolved rather than assumed,
 * because getting it wrong produces a blank window and no clue why.
 */
// The engine defaults its log and history to files beside its own source, which
// here is *inside the application bundle*. One file added there breaks the code
// signature — `codesign --verify` then reports a sealed resource as invalid and
// Gatekeeper refuses the app — and it happened: a single launch was enough.
// Set before the engine is imported, because the logger reads these once.
// Release smoke tests must not touch the machine's real Electron profile.
const smokeTest = process.argv.includes('--release-smoke-test');
const previewHome = process.env.SSH_MANAGER_PREVIEW_HOME;
if (previewHome) {
  if (!path.isAbsolute(previewHome) || previewHome !== process.env.SSH_MANAGER_HOME) {
    throw new Error('Candidate previews require matching absolute SSH_MANAGER_PREVIEW_HOME and SSH_MANAGER_HOME');
  }
  // A temporary vault alone does not isolate Chromium or native file dialogs.
  // Set every profile path before ready; the launcher also supplies a fake OS
  // home to the engine and local shell without changing the parent shell.
  const paths = {
    appData: 'app-data', userData: 'electron', sessionData: 'electron/session',
    logs: 'logs', crashDumps: 'crashes', home: 'home', desktop: 'home/Desktop',
    documents: 'home/Documents', downloads: 'home/Downloads',
  };
  for (const [name, relative] of Object.entries(paths)) {
    const target = path.join(previewHome, relative);
    fs.mkdirSync(target, { recursive: true });
    app.setPath(name, target);
  }
}
if (smokeTest) {
  if (!process.env.SSH_MANAGER_HOME || !process.env.SSH_RELEASE_SMOKE_RESULT) {
    throw new Error('Release smoke tests require an isolated SSH_MANAGER_HOME and result path');
  }
  app.setPath('userData', path.join(process.env.SSH_MANAGER_HOME, 'electron'));
}
const userData = app.getPath('userData');
// Electron does not create this until something asks it to, and the logger
// appends without making directories.
fs.mkdirSync(userData, { recursive: true });
process.env.SSH_LOG_FILE ||= path.join(userData, 'ssh-manager.log');
process.env.SSH_HISTORY_FILE ||= path.join(userData, 'command-history.json');

// node-pty is CommonJS with a native binding; `import` of a .node through the
// ESM bridge does not resolve. createRequire is the supported way in.
const require = createRequire(import.meta.url);

/**
 * A shell on this machine, for the control plane to hand to the interface.
 *
 * The desktop process uses node-pty for its local shell; the separate engine
 * uses it for tssh login sessions. Each needs a native binary for the packaged
 * architecture. The result is a real terminal — colours, `vim`, Ctrl-C and a
 * window size that follows the pane.
 *
 * Returns null when the module is missing rather than throwing: a build without
 * it is a build with no local shell, not a broken application. The interface
 * asks the control plane whether one exists before offering it.
 *
 * @returns {import('../../src/control-plane.js').LocalShellFactory|null}
 */
function localShellProvider(load = require) {
  /** @type {typeof import('node-pty')} */
  let pty;
  try {
    pty = load('node-pty');
  } catch (error) {
    console.error('No local shell in this build:', error.message);
    return null;
  }

  return async ({ cols, rows, cwd }) => {
    // The user's own login shell, because that is what "a terminal on this
    // machine" means to them — their aliases, their prompt, their PATH. A
    // login shell: opened from the Dock this process has launchd's bare PATH,
    // and only a login shell reads the profile that adds Homebrew's.
    const { file, args, env } = localShellLaunch();

    const term = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: cwd || os.homedir(),
      env,
    });

    return {
      shell: localShellName(file),
      onData: handler => term.onData(handler),
      onExit: handler => term.onExit(() => handler()),
      // node-pty writes strings. What arrives is the UTF-8 of exactly what the
      // user typed, so decoding it back is lossless.
      write: data => term.write(data.toString('utf8')),
      resize: (nextCols, nextRows) => term.resize(nextCols, nextRows),
      kill: () => term.kill(),
    };
  };
}

function engineRoot() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'engine')
    : path.join(__dirname, '..', '..');
}

/**
 * This application as Options → AI tools offers it to Claude Code, Claude
 * Desktop or Codex: the binary that runs its engine. Looking in /Applications
 * the way `ssh-manager control` does would miss a copy kept anywhere else.
 */
function ownInstallation() {
  if (!app.isPackaged) return undefined;
  const installed = process.platform === 'darwin'
    ? path.resolve(process.execPath, '..', '..', '..')
    : process.platform === 'linux' && process.env.APPIMAGE ? process.env.APPIMAGE : process.execPath;
  return { desktop: () => ({ supported: true, installed: true, path: installed, version: app.getVersion(), method: null }) };
}

/** @type {import('../../src/control-plane.js').ControlPlane|null} */
let plane = null;
/** @type {BrowserWindow|null} */
let mainWindow = null;
/** @type {import('../../src/remote-engine.js').RemoteEngine|null} An engine followed on another machine. */
let remoteEngine = null;
/** @type {BrowserWindow|null} That engine's own interface. */
let remoteWindow = null;
/** Its page did not load, for want of a connection: loaded again when there is one. */
let remotePageFailed = false;
/** The address it was loaded from: the token in it changes when that engine restarts. */
let remotePageUrl = '';
/** @type {Tray|null} Module-level, or it is garbage collected and vanishes. */
let tray = null;
/** What the menu was last built from, so it is only rebuilt when it changed. */
let trayState = '';
/** Requests already announced, so a queue that stays full is not announced twice. */
const announcements = new Announcements();
const releaseChecksEnabled = app.isPackaged && !previewHome && !smokeTest;
const releaseChannel = app.getVersion().split('+')[0].includes('-') ? 'preview' : 'stable';
let updater = null;
let confirmingRestart = false;

async function startControlPlane() {
  const root = engineRoot();
  const { ControlPlane } = await import(pathToFileURL(path.join(root, 'src', 'control-plane.js')).href);
  const { defaultSocketPath } = await import(pathToFileURL(path.join(root, 'src', 'approval.js')).href);
  if (releaseChecksEnabled || (app.isPackaged && smokeTest)) {
    const { desktopAppId } = require(path.join(root, 'package.json'));
    updater = await createSelfUpdater({
      currentVersion: app.getVersion(),
      channel: releaseChannel,
      engineRoot: root,
      appId: desktopAppId,
      enabled: releaseChecksEnabled,
      logPath: path.join(userData, 'desktop-update.log'),
      request: (url, options) => net.fetch(url, options),
    });
    updater.subscribe(snapshot => {
      refreshTray();
      if (snapshot.status === 'available') announceUpdate(snapshot.version);
    });
  }

  const { RemoteEngine } = await import(pathToFileURL(path.join(root, 'src', 'remote-engine.js')).href);
  const { PairingFile } = await import(pathToFileURL(path.join(root, 'src', 'engine-pairing.js')).href);

  const vault = () => /** @type {import('../../src/control-plane.js').ControlPlane} */ (plane).store;
  remoteEngine = new RemoteEngine({
    loadServers: () => (plane?.store.exists() ? plane.store.getAllDecrypted() : {}),
    pairing: new PairingFile({ seal: value => vault().seal(value), open: sealed => vault().open(sealed) }),
  });
  // The menu bar and the notifications follow at once rather than at the next tick,
  // and a window onto an engine that is gone has nothing left to show.
  remoteEngine.subscribe(({ status }) => {
    if (status === 'disconnected') closeRemoteWindow();
    if (status === 'connected' && (remotePageFailed || remotePageUrl !== remoteEngine.url)) loadRemotePage();
    refreshTray();
  });

  plane = new ControlPlane({
    socketPath: defaultSocketPath(),
    port: 0,
    remoteEngine: {
      snapshot: () => remoteEngine.snapshot(),
      connect: async request => { await remoteEngine.connect(request); showRemoteWindow(); },
      resume: async () => { if ((await remoteEngine.resume()).status === 'connected') showRemoteWindow(); },
      forget: () => remoteEngine.forget(),
      disconnect: () => remoteEngine.leave(),
      open: showRemoteWindow,
      subscribe: listener => remoteEngine.subscribe(listener),
    },
    // Packaged, `dist/ui` sits next to the engine rather than in the source
    // tree; the control plane resolves it relative to its own file, so nothing
    // extra is needed here.
    agents: ownInstallation(),
    appUpdates: updater ? { ...updater, quit: () => app.quit() } : null,
  });
  plane.setLocalShellProvider(localShellProvider());
  return plane.start();
}

/**
 * The colours the Windows and Linux window buttons are drawn in: the page's
 * own ground and text, so the three buttons look like part of the header they
 * sit on rather than a grey patch pasted over its corner. Follows the system
 * theme, as the page does unless the user forced one in Options.
 */
function titleBarOverlay() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { color: dark ? '#121211' : '#fafaf7', symbolColor: dark ? '#edebe6' : '#1a1917', height: 48 };
}

function createWindow(url) {
  const mac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 600,
    // The page's own ground, in whichever theme it will resolve to. A fixed
    // light colour here flashes white for a beat before a dark page paints —
    // the one moment of the launch anybody actually watches.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121211' : '#fafaf7',
    // No title bar of the system's own on any platform. On macOS the three
    // buttons float over the rail's top row; on Windows and Linux the system
    // draws minimise, maximise and close over the right end of the page
    // header (Window Controls Overlay), and the page reserves their width from
    // the `env(titlebar-area-*)` CSS variables. Before 4.0 Windows and Linux
    // kept a native title bar above a header that repeated what it said.
    titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    ...(mac ? {} : { titleBarOverlay: titleBarOverlay() }),
    // Centred in the rail's 48px top row: the buttons are 12px tall.
    trafficLightPosition: { x: 18, y: 18 },
    show: false,
    webPreferences: {
      // The page is served over HTTP by our own process and needs nothing from
      // Electron: no preload, no node integration, context isolated. It talks
      // to the control plane the same way a browser tab would.
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // Granted rather than prompted: an approval request that goes unseen is the
  // one failure this whole feature exists to prevent, and a permission dialog
  // for a window the user just opened themselves is noise. Only notifications —
  // everything else is still refused.
  mainWindow.webContents.session.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === 'notifications');
  });

  // Shown once painted rather than immediately: a window that appears empty and
  // fills in a second later looks broken.
  mainWindow.once('ready-to-show', () => mainWindow?.show());

  // Anything that is not our own page opens in the real browser. The window
  // holds a token that approves commands on production servers; a link in a
  // file listing must not be able to navigate it somewhere else.
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    void shell.openExternal(target);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(url.split('/?')[0])) {
      event.preventDefault();
      void shell.openExternal(target);
    }
  });

  mainWindow.webContents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(params, nativeLang());
    if (template.length) Menu.buildFromTemplate(template).popup({ window: mainWindow ?? undefined });
  });

  // The page has to reserve room for the window buttons, which a hidden title
  // bar draws *over* the content. It cannot know that on its own — the same
  // page is served to an ordinary browser tab, where there is nothing to avoid.
  // `plain`, what this sent before 4.0, still means "a system title bar" to the
  // page, so an older application showing a newer engine's page stays right.
  const inset = mac ? 'macos' : 'overlay';
  void mainWindow.loadURL(`${url}&shell=${inset}`);

  if (!mac) {
    const recolour = () => mainWindow?.setTitleBarOverlay(titleBarOverlay());
    nativeTheme.on('updated', recolour);
    mainWindow.on('closed', () => nativeTheme.removeListener('updated', recolour));
  }
  mainWindow.on('closed', () => { mainWindow = null; });
}

/**
 * The window onto an engine on another machine.
 *
 * Its page comes from that machine, through the SSH forward, and may be an older or newer version
 * than this application. So what tells it apart cannot be left to the page: it keeps the system's
 * title bar, which names the server and which the page cannot change. Its storage is its own, it is
 * granted no permission (notifications are raised here, from `announce`), it opens nothing but web
 * links, and it has no say in being closed.
 */
function showRemoteWindow() {
  const url = remoteEngine?.url;
  if (!url) return;
  const { origin } = new URL(url);
  const title = text('Remote engine: {{v0}}', { v0: remoteEngine.snapshot().server });
  if (remoteWindow) {
    if (new URL(remoteWindow.webContents.getURL() || 'about:blank').origin !== origin) {
      remoteWindow.destroy();
    } else {
      if (remotePageFailed) loadRemotePage();
      if (remoteWindow.isMinimized()) remoteWindow.restore();
      remoteWindow.show();
      remoteWindow.focus();
      return;
    }
  }
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121211' : '#fafaf7',
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition: 'remote-engine' },
  });
  remoteWindow = window;
  const { webContents } = window;
  const openLink = target => {
    if (!target.startsWith(`${origin}/`)) {
      if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
      return;
    }
    // A file of that machine. Downloaded here rather than by the browser, whose history would keep
    // the address, and with the token out of the address: macOS writes that one on the file.
    const file = new URL(target);
    const token = file.searchParams.get('token') ?? '';
    file.searchParams.delete('token');
    webContents.downloadURL(file.href, { headers: { 'x-control-token': token } });
  };
  webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  webContents.session.removeAllListeners('will-download');
  webContents.session.on('will-download', (event, item) => {
    // A file comes as an attachment; anything else is that engine saying why it cannot send it.
    if (item.getContentDisposition()) return;
    event.preventDefault();
    if (!window.isDestroyed()) void dialog.showMessageBox(window, { type: 'error', message: text('The file could not be downloaded') });
  });
  // Asked before, and answered "granted" by default: without it the page believes it may notify.
  webContents.session.setPermissionCheckHandler(() => false);
  window.on('page-title-updated', event => event.preventDefault());
  window.once('ready-to-show', () => window.show());
  webContents.setWindowOpenHandler(({ url: target }) => {
    openLink(target);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(`${origin}/`)) {
      event.preventDefault();
      openLink(target);
    }
  });
  // A page may ask to stay open, and one that does would keep the application from quitting.
  webContents.on('will-prevent-unload', event => event.preventDefault());
  // -3 is a load given up for another one.
  webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) remotePageFailed = true;
  });
  webContents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(params, nativeLang());
    if (template.length) Menu.buildFromTemplate(template).popup({ window });
  });
  window.on('closed', () => { if (remoteWindow === window) remoteWindow = null; });
  loadRemotePage();
}

/** Load the remote engine's page, or load it again after a failure. */
function loadRemotePage() {
  const url = remoteEngine?.url;
  if (!url || !remoteWindow) return;
  remotePageFailed = false;
  remotePageUrl = url;
  // `plain`: a system title bar, so the page reserves no room for window buttons.
  remoteWindow.loadURL(`${url}&shell=plain`).catch(() => { /* did-fail-load has noted it */ });
}

/**
 * The engine is no longer followed: its window has nothing left to show.
 *
 * On Windows and Linux the application quits with its last window, and losing an engine elsewhere is
 * no reason to stop answering this machine's agents: the main window takes its place.
 */
function closeRemoteWindow() {
  if (!remoteWindow) return;
  if (!mainWindow && plane) createWindow(plane.url);
  remoteWindow.destroy();
}

/** The language the application menu was last built in. */
let menuLanguage = null;

/** A menu with the shortcuts a terminal-adjacent app is expected to have. */
function buildMenu(url) {
  menuLanguage = nativeLang();
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate({
    isMac: process.platform === 'darwin',
    language: menuLanguage,
    onOpenBrowser: () => void shell.openExternal(url),
    onCheckUpdates: updater?.snapshot().supported ? requestUpdateCheck : undefined,
  })));
}

/**
 * The menu-bar item.
 *
 * ## Why an app that already has a window needs one
 *
 * The window is where you *do* things. The menu bar is where you find out that
 * there is something to do — which matters here more than in most apps, because
 * the thing worth knowing is that an agent is blocked waiting for you, and you
 * are by definition looking at something else when it happens. A notification
 * says it once; the menu bar keeps saying it until you deal with it.
 *
 * The icon carries a count when something is waiting, so the answer to "is
 * anything blocked on me?" costs a glance rather than a window switch.
 *
 * Everything shown here is read straight off the in-process control plane —
 * `pending`, `terminals`, `streams`, the vault — because the app *is* the
 * control plane. There is no IPC and nothing to keep in sync.
 */
/**
 * Native notifications, posted from the main process.
 *
 * The page can raise a Web Notification and does, in a browser tab. Inside the
 * desktop app that is the wrong door: the notification is attributed to the
 * renderer rather than the application, macOS has no authorisation on file for
 * it, and on Windows it needs an AppUserModelID the renderer cannot set. In
 * practice it silently does not appear, which for this feature is the worst
 * possible failure — the whole promise is that you are told when an agent is
 * blocked on you.
 *
 * So the desktop app posts them here instead, with the identity the installer
 * registered, and the page stands down when it is running inside a shell.
 *
 * @param {any[]} pending - Requests currently waiting on a decision, here and on the remote engine
 * @param {boolean} reconnecting - The remote engine's are missing for want of a connection
 */
function announce(pending, reconnecting) {
  if (!Notification.isSupported()) return;

  for (const request of announcements.next(pending, { reconnecting })) {
    const notification = new Notification({
      title: request.destructive
        ? text('{{v0}}: destructive command waiting', { v0: request.server })
        : text('{{v0}}: waiting for your decision', { v0: request.server }),
      body: String(request.command || request.tool || '').slice(0, 220),
      // Destructive requests stay on screen. `rm -rf` on production and
      // `systemctl status` are not the same interruption, and a banner that
      // fades after four seconds is a banner that gets missed.
      urgency: request.destructive ? 'critical' : 'normal',
      timeoutType: request.destructive ? 'never' : 'default',
      silent: false,
    });
    notification.on('click', () => {
      if (request.remote) {
        showRemoteWindow();
      } else if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      } else if (plane) {
        createWindow(plane.url);
      }
    });
    notification.show();
  }
}

function refreshTray() {
  if (!tray || !plane) return;

  // The map holds { request, settle, receivedAt }; the request is inside it.
  // Reading the wrapper's fields directly is how this first shipped a menu
  // saying "undefined ·" twice.
  const remote = remoteEngine?.snapshot() ?? { status: 'disconnected' };
  const pending = [
    ...[...plane.pending.values()].map(entry => entry.request),
    // Named after both machines, and keyed apart: that engine chooses its own ids.
    ...(remoteEngine?.pending ?? []).map(request => ({
      ...request, remote: true, id: `remote:${request.id}`, server: `${request.server} (${remote.server})`,
    })),
  ];
  const shells = [...plane.terminals.values()];
  const running = plane.streams.list().filter(s => s.code === null);
  let servers = [];
  try {
    servers = plane.store.exists() ? plane.store.listServers() : [];
  } catch {
    // An unreadable vault is the interface's problem to report, not the tray's.
  }

  // The application menu follows the language chosen in the interface, which
  // can change while the app runs. Rebuild it only when that happens.
  if (menuLanguage !== nativeLang()) buildMenu(plane.url);

  // Rebuilding a menu the user may have open is disruptive, and this runs on a
  // timer, so only touch it when something actually moved.
  const update = updater?.snapshot();
  const signature = JSON.stringify([
    pending.map(r => r.id), shells.map(t => t.server),
    running.map(s => s.id), servers, update, nativeLang(), remote.status, remote.server,
  ]);
  if (signature === trayState) return;
  trayState = signature;

  announce(pending, remote.status === 'reconnecting');

  const focus = () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (plane) {
      createWindow(plane.url);
    }
  };

  /** A command short enough for a menu, with the end kept: that is where the path is. */
  const brief = (text, max = 46) => {
    const flat = String(text || '').replace(/\s+/g, ' ').trim();
    return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
  };

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [...updateMenuItems()];

  if (pending.length) {
    template.push({ label: text('{{v0}} waiting for your decision', { v0: pending.length }), enabled: false });
    for (const request of pending.slice(0, 6)) {
      template.push({
        label: `    ${request.server} · ${brief(request.command)}`,
        click: request.remote ? showRemoteWindow : focus,
      });
    }
    template.push({ type: 'separator' });
  } else {
    template.push({ label: text('Nothing is waiting'), enabled: false });
    template.push({ type: 'separator' });
  }

  if (remote.status === 'connected' || remote.status === 'reconnecting') {
    template.push({
      label: remote.status === 'connected'
        ? text('Remote engine: {{v0}}', { v0: remote.server })
        : text('Remote engine: {{v0}} (reconnecting…)', { v0: remote.server }),
      // Nothing to show before the first connection of a paired engine.
      click: () => (remoteEngine?.url ? showRemoteWindow() : focus()),
    });
    template.push({ type: 'separator' });
  }

  if (shells.length || running.length) {
    template.push({ label: text('Open right now'), enabled: false });
    for (const shell of shells.slice(0, 5)) {
      template.push({ label: text('    Shell on {{v0}}', { v0: shell.server }), click: focus });
    }
    for (const stream of running.slice(0, 5)) {
      template.push({
        label: `    ${stream.server} · ${brief(stream.command, 38)}`,
        click: focus,
      });
    }
    template.push({ type: 'separator' });
  }

  if (servers.length) {
    template.push({
      label: text('Servers ({{v0}})', { v0: servers.length }),
      submenu: servers.slice(0, 12).map(name => ({ label: name, click: focus })),
    });
    template.push({ type: 'separator' });
  }

  template.push(
    { label: text('Show SSH Manager'), click: focus },
    { label: text('Open in browser'), click: () => plane && void shell.openExternal(plane.url) },
    { type: 'separator' },
    { label: text('Quit SSH Manager'), click: () => app.quit() },
  );

  tray.setContextMenu(Menu.buildFromTemplate(template));
  tray.setToolTip(pending.length
    ? text('SSH Manager — {{v0}} waiting for your decision', { v0: pending.length })
    : 'SSH Manager');

  // The count beside the icon, and on the dock. Only when it is not zero: a
  // permanent "0" is a thing people learn to stop reading.
  if (process.platform === 'darwin') {
    tray.setTitle(pending.length ? ` ${pending.length}` : '');
    app.dock?.setBadge(pending.length ? String(pending.length) : '');
  }
}

function requestUpdateCheck() {
  void updater?.check().catch(() => { /* shown in Options → Updates */ });
}

function scheduleUpdateChecks() {
  if (!updater?.snapshot().supported) return;
  const startup = setTimeout(requestUpdateCheck, 8000);
  const periodic = setInterval(requestUpdateCheck, 6 * 60 * 60 * 1000);
  periodic.unref();
  app.once('before-quit', () => {
    clearTimeout(startup);
    clearInterval(periodic);
  });
}

/**
 * Say, once per version, that an update is on offer.
 *
 * The version is remembered on disk: a notification at every launch for an
 * update somebody has already decided to leave for later is nagging, and
 * the sidebar and the menu bar keep showing it anyway.
 *
 * @param {string} version
 */
function announceUpdate(version) {
  if (!plane || !Notification.isSupported()) return;
  const marker = path.join(app.getPath('userData'), 'last-release-notice');
  try {
    if (fs.readFileSync(marker, 'utf8').trim() === version) return;
  } catch { /* nothing recorded yet */ }
  try { fs.writeFileSync(marker, `${version}\n`); } catch { /* it will say it again next time; harmless */ }
  const notification = new Notification({
    title: text('SSH Manager {{v0}} is available', { v0: version }),
    body: text('Open Options → Updates to find the download and release notes.'),
    silent: true,
  });
  notification.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (plane) {
      createWindow(plane.url);
    }
  });
  notification.show();
}

function showUpdateError(error) {
  dialog.showErrorBox(text('Unable to update SSH Manager'), error.message);
}

async function restartToUpdate() {
  if (confirmingRestart || !updater) return;
  confirmingRestart = true;
  try {
    if (plane?.pending.size) {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: text('Restart to install update'),
        detail: text('There are pending approvals. Restarting will deny those requests and close SSH sessions.'),
        buttons: [text('Cancel'), text('Restart to install update')],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1) return;
    }
    await updater.install();
    app.quit();
  } catch (error) {
    showUpdateError(error);
  } finally {
    confirmingRestart = false;
  }
}

/** The same update state is shared by the tray and the Updates panel. */
function updateMenuItems() {
  if (!updater) return [];
  const update = updater.snapshot();
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const items = [];
  if (!update.supported) {
    items.push({ label: text('Download from GitHub Releases'), click: () => void shell.openExternal(update.releases) });
  } else if (update.releaseUrl) {
    items.push({
      label: text('Version {{v0}} — View release page', { v0: update.version }),
      click: () => { if (update.releaseUrl) void shell.openExternal(update.releaseUrl); },
    });
  }
  if (update.installing) {
    items.push({ label: text('Restarting to update…'), enabled: false });
  } else if (update.status === 'downloading') {
    items.push({ label: text('Downloading update ({{v0}}%)', { v0: update.percent ?? 0 }), enabled: false });
  } else if (update.status === 'ready') {
    items.push({ label: text('Restart to install update'), click: () => void restartToUpdate() });
  } else if (update.supported) {
    if (update.version && (update.status === 'available' || update.status === 'error')) {
      items.push({ label: text('Download update'), click: () => void updater.download().catch(showUpdateError) });
    }
    items.push(update.status === 'checking'
      ? { label: text('Checking for updates…'), enabled: false }
      : { label: text('Check for Updates…'), click: requestUpdateCheck });
  }
  items.push({ type: 'separator' });
  return items;
}

function createTray() {
  const iconPath = path.join(__dirname, 'resources', 'trayTemplate.png');
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    // A missing icon throws inside `new Tray` on macOS and would take the whole
    // app down over a packaging mistake — which is exactly what happened: the
    // first packaged build had no trayTemplate.png, because `resources` is
    // buildResources and electron-builder leaves that out of the asar.
    console.error(`No menu-bar icon at ${iconPath}; continuing without it.`);
    return;
  }
  // macOS repaints template images for the current bar; without this the glyph
  // is a black square on a dark menu bar.
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('SSH Manager');
  // Clicking the icon itself opens the menu on macOS; elsewhere it is expected
  // to raise the window, and the menu is on right-click.
  if (process.platform !== 'darwin') {
    tray.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      } else if (plane) {
        createWindow(plane.url);
      }
    });
  }
  refreshTray();
  // Two seconds: fast enough that a blocked agent is visible almost at once,
  // slow enough to be free. It reads four in-memory collections.
  const timer = setInterval(refreshTray, 2000);
  app.on('before-quit', () => clearInterval(timer));
}

// Windows ties a notification to an Application User Model ID. Without one,
// notifications from a packaged Electron app either do not appear at all or
// appear attributed to "electron.app.Electron" — and the approval feature is
// built on the assumption that the person is told when an agent is blocked.
// This must match `appId` in electron-builder.yml or the toast is orphaned.
if (process.platform === 'win32') {
  const { desktopAppId } = require(path.join(engineRoot(), 'package.json'));
  app.setAppUserModelId(desktopAppId);
}

/**
 * Files dropped on the Dock icon.
 *
 * macOS delivers these as `open-file`, and it delivers them *early* — before
 * `whenReady`, if somebody dropped a file on a cold icon and that is what
 * launched the app. So they are collected here and flushed once there is
 * something to flush them into; dropping the event on the floor because the
 * window was not up yet is the classic way this feature half-works.
 *
 * What happens to them is the page's decision, not this process's: it knows
 * which servers are open, which shells are running, and which remote directory
 * is on screen. All that happens here is that it gets told.
 */
const droppedFiles = [];

function flushDroppedFiles() {
  if (!plane || droppedFiles.length === 0) return;
  const paths = droppedFiles.splice(0, droppedFiles.length);
  plane.announce({ type: 'dropped-files', paths });
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  droppedFiles.push(filePath);
  // Several files arrive as several events in quick succession; coalesce them
  // so the page asks one question about five files rather than five questions.
  setTimeout(flushDroppedFiles, 120);
});

// One copy at a time. A second launch — a double-click on the icon, or
// `ssh-manager app` on Windows and Linux, where opening an application starts
// another process — would bind the approval socket again and fight the first
// copy for it. It brings the running window forward instead. Not for a smoke
// test or a preview, which run beside a real copy on purpose, in a home of
// their own.
const soleCopy = smokeTest || previewHome || app.requestSingleInstanceLock();
if (!soleCopy) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (plane) {
      createWindow(plane.url);
    }
  });
}

app.whenReady().then(async () => {
  if (!soleCopy) return;
  try {
    const { url } = await startControlPlane();
    if (smokeTest) {
      const { runSmokeTest } = await import('./smoke-test.mjs');
      await runSmokeTest({ app, BrowserWindow, Menu, url, root: engineRoot(), localShellProvider });
      app.quit();
      return;
    }
    buildMenu(url);
    createWindow(url);
    createTray();
    scheduleUpdateChecks();
    // The engine this application was paired with, unless it was left on purpose. Its requests come
    // as notifications; its window opens when somebody asks for it.
    if (remoteEngine?.follow) void remoteEngine.resume();
    // Anything dropped before the window existed.
    setTimeout(flushDroppedFiles, 500);
  } catch (error) {
    if (smokeTest) {
      fs.writeFileSync(process.env.SSH_RELEASE_SMOKE_RESULT, JSON.stringify({ ok: false, error: error.message }));
      app.exit(1);
      return;
    }
    // A failure here means no interface at all, so it is a dialog rather than a
    // line in a log nobody is reading — most often an over-long socket path or
    // another copy already running.
    // The hint has to match the failure. A packaged build once shipped without
    // its dependencies and died on "Cannot find package 'dotenv'" — while this
    // box confidently suggested another copy was running, which sent the reader
    // looking in the wrong place entirely.
    const guess = /Cannot find (package|module)/i.test(error.message)
      ? text('The application is missing part of itself. This is a packaging fault, '
        + 'not something you can fix here — please report it with this message.')
      : error.code === 'EADDRINUSE' || /already running|EADDRINUSE/i.test(error.message)
        ? text('Another copy is already running, or a stale socket is in the way.')
        : text('The socket path may be too long for this system, or the port could '
          + 'not be opened.');
    dialog.showErrorBox(text('SSH Manager could not start'), `${error.message}\n\n${guess}`);
    app.quit();
  }

  app.on('activate', async () => {
    // The remote engine's window does not stand in for this machine's own.
    if (!mainWindow && plane) {
      createWindow(plane.url);
    }
  });
});

// On macOS, closing the window leaves the app in the menu bar by default;
// everywhere else it quits unless the user asked to keep it in the tray under
// Options → Appearance.
//
// This used to quit unconditionally, and the reason was sound before the tray
// and native notifications existed: leaving the control plane running with no
// window meant holding SSH connections and the approval socket with nothing on
// screen to tell you an agent was waiting. With the tray and notifications in
// place on every platform, keeping it running is safe wherever a tray icon
// actually came up.
app.on('window-all-closed', () => {
  // Already quitting, and waiting for the control plane to stop: 'before-quit' finishes it.
  if (!plane) return;
  const home = path.dirname(plane.store.vaultPath);
  if (shouldQuitOnWindowAllClosed({ platform: process.platform, home, hasTray: Boolean(tray) })) {
    app.quit();
  }
});

app.on('before-quit', async event => {
  if (tray) { tray.destroy(); tray = null; }
  if (!plane) return;
  event.preventDefault();
  const runningPlane = plane;
  plane = null;
  remoteEngine?.disconnect();
  const closing = {
    async stop() {
      try {
        await runningPlane.stop();
      } finally {
        await updater?.dispose();
      }
    },
  };
  await quitAfterStop(app, closing);
});
