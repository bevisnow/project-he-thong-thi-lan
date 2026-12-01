'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const { prepareRuntime, ensureSetup, hasAdmin, createAdmin } = require('./src/runtime');
const { startBackend, stopBackend, choosePort, waitForServer, buildLogPath } = require('./src/server');

const APP_TITLE = 'LanExam Desktop';
app.setName(APP_TITLE);

let mainWindow = null;
let setupWindow = null;
let backend = null;
let runtime = null;
let appUrl = null;
let isQuitting = false;
let ipcReady = false;

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(boot).catch(fatal);
}

async function boot() {
  runtime = await prepareRuntime();
  await ensureSetup(runtime);

  if (process.env.LANEXAM_ATTACH_URL) {
    appUrl = new URL(process.env.LANEXAM_ATTACH_URL).toString();
    await waitForServer(appUrl, 30000);
  } else {
    const host = process.env.LANEXAM_HOST || '0.0.0.0';
    const preferred = Number(process.env.LANEXAM_PORT) || 8000;
    const port = await choosePort(preferred, host);
    backend = startBackend({
      runtime,
      host,
      port,
      logPath: buildLogPath(),
    });
    appUrl = `http://127.0.0.1:${port}/`;
    await waitForServer(appUrl, 60000, backend);
  }

  registerIpc();
  applySessionPolicies();

  if (!process.env.LANEXAM_ATTACH_URL && !(await hasAdmin(runtime))) {
    await openSetupWindow();
  }

  createMainWindow();
  buildMenu();
}

function registerIpc() {
  if (ipcReady) return;
  ipcReady = true;

  ipcMain.handle('desktop:info', () => ({
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: process.platform,
    serverUrl: appUrl,
    attachMode: Boolean(process.env.LANEXAM_ATTACH_URL),
  }));

  ipcMain.handle('desktop:create-admin', async (_event, payload) => {
    try {
      await createAdmin(runtime, payload || {});
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });

  ipcMain.on('desktop:close-setup', () => {
    if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();
  });
}

function applySessionPolicies() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
}

function openSetupWindow() {
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.focus();
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    setupWindow = new BrowserWindow({
      width: 560,
      height: 700,
      resizable: false,
      minimizable: false,
      maximizable: false,
      title: 'Tạo tài khoản quản trị — LanExam',
      parent,
      modal: Boolean(parent),
      show: false,
      backgroundColor: '#f3f5f9',
      webPreferences: {
        preload: path.join(__dirname, 'setup-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    setupWindow.setMenu(null);
    setupWindow.once('ready-to-show', () => setupWindow.show());
    setupWindow.on('closed', () => {
      setupWindow = null;
      resolve();
    });
    setupWindow.loadFile(path.join(__dirname, 'setup.html')).catch(() => {});
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    title: 'LanExam',
    backgroundColor: '#f3f5f9',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged || process.env.LANEXAM_DEVTOOLS === '1',
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  wireNavigation(mainWindow.webContents);
  attachFailureHandlers(mainWindow);
  if (process.env.LANEXAM_SMOKE_TEST === '1') attachSmokeTest(mainWindow);

  mainWindow.loadURL(appUrl).catch(() => {
    /* handled by did-fail-load */
  });
}

function wireNavigation(webContents) {
  const appOrigin = new URL(appUrl).origin;

  webContents.on('will-navigate', (event, target) => {
    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      event.preventDefault();
      return;
    }
    if (parsed.origin === appOrigin) return;
    event.preventDefault();
    openExternal(parsed);
  });

  webContents.setWindowOpenHandler(({ url }) => {
    try {
      openExternal(new URL(url));
    } catch {
      /* ignore malformed URLs */
    }
    return { action: 'deny' };
  });
}

function openExternal(url) {
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    shell.openExternal(url.toString());
  }
}

function attachFailureHandlers(win) {
  let dialogOpen = false;

  const showFailure = (message) => {
    if (dialogOpen || isQuitting) return;
    dialogOpen = true;
    const options = {
      type: 'error',
      title: 'Không tải được LanExam',
      message,
      detail: `Máy chủ: ${appUrl}\nNhật ký: ${buildLogPath()}`,
      buttons: ['Thử lại', 'Thoát'],
      defaultId: 0,
      cancelId: 1,
    };
    const result = win.isDestroyed()
      ? Promise.resolve({ response: 1 })
      : dialog.showMessageBox(win, options);
    result.then(({ response }) => {
      dialogOpen = false;
      if (response === 0 && !win.isDestroyed()) win.reload();
      else app.quit();
    });
  };

  win.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = ERR_ABORTED (điều hướng bình thường)
    showFailure(`Không tải được giao diện: ${description} (${code})`);
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    showFailure(`Tiến trình hiển thị đã dừng: ${details.reason}`);
  });
}

function attachSmokeTest(win) {
  win.webContents.once('did-finish-load', async () => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try {
      const image = await win.webContents.capturePage();
      const out =
        process.env.LANEXAM_SCREENSHOT_PATH ||
        path.join(app.getPath('temp'), `lanexam-smoke-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, image.toPNG());
      const title = await win.webContents.executeJavaScript('document.title');
      console.log(`[smoke] title=${title}`);
      console.log(`[smoke] screenshot=${out}`);
      isQuitting = true;
      await stopBackend(backend);
      app.exit(0);
    } catch (err) {
      console.error('[smoke] failed:', err);
      isQuitting = true;
      await stopBackend(backend);
      app.exit(1);
    }
  });
}

function buildMenu() {
  const template = [
    {
      label: 'Ứng dụng',
      submenu: [
        {
          label: 'Tải lại giao diện',
          accelerator: 'CmdOrCtrl+R',
          click: () => mainWindow && mainWindow.reload(),
        },
        {
          label: 'Mở trang chủ',
          click: () => mainWindow && mainWindow.loadURL(appUrl),
        },
        {
          label: 'Mở trang đăng nhập',
          click: () =>
            mainWindow &&
            mainWindow.loadURL(new URL('/teacher-login.html', appUrl).toString()),
        },
        { type: 'separator' },
        {
          label: 'Công cụ nhà phát triển',
          accelerator: 'F12',
          click: () => mainWindow && mainWindow.webContents.toggleDevTools(),
        },
        { type: 'separator' },
        { label: 'Thoát', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
      ],
    },
    {
      label: 'Hiển thị',
      submenu: [
        { role: 'resetZoom', label: 'Cỡ chữ mặc định' },
        { role: 'zoomIn', label: 'Phóng to' },
        { role: 'zoomOut', label: 'Thu nhỏ' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Toàn màn hình' },
      ],
    },
    {
      label: 'Công cụ',
      submenu: [
        { label: 'Tạo tài khoản quản trị…', click: () => openSetupWindow() },
        {
          label: 'Mở thư mục dữ liệu',
          click: () => shell.openPath(path.dirname(runtime.dbPath)),
        },
        { label: 'Mở nhật ký máy chủ', click: openServerLog },
      ],
    },
    {
      label: 'Trợ giúp',
      submenu: [{ label: 'Giới thiệu LanExam Desktop', click: showAbout }],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function openServerLog() {
  const logPath = buildLogPath();
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, '');
  shell.openPath(logPath);
}

function showAbout() {
  const options = {
    type: 'info',
    title: 'Giới thiệu',
    message: 'LanExam Desktop',
    detail: [
      `Phiên bản: ${app.getVersion()}`,
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
      `Máy chủ: ${appUrl || '(chưa khởi động)'}`,
      `Chế độ: ${process.env.LANEXAM_ATTACH_URL ? 'kết nối máy chủ sẵn có' : 'khởi động kèm ứng dụng'}`,
    ].join('\n'),
    buttons: ['Đóng'],
  };
  if (mainWindow && !mainWindow.isDestroyed()) dialog.showMessageBox(mainWindow, options);
  else dialog.showMessageBox(options);
}

app.on('before-quit', (event) => {
  if (isQuitting) return;
  if (backend) {
    event.preventDefault();
    isQuitting = true;
    stopBackend(backend).finally(() => {
      backend = null;
      app.quit();
    });
  } else {
    isQuitting = true;
  }
});

app.on('window-all-closed', () => app.quit());

app.on('activate', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    isQuitting = true;
    stopBackend(backend).finally(() => process.exit(0));
  });
}

function fatal(err) {
  console.error('[fatal]', err);
  const message = err && err.message ? err.message : String(err);
  try {
    dialog.showErrorBox(
      'Không khởi động được LanExam Desktop',
      `${message}\n\nNhật ký máy chủ: ${buildLogPath()}`,
    );
  } catch {
    /* dialog may be unavailable before app ready */
  }
  app.exit(1);
}
