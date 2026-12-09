'use strict';

const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  session,
  shell,
} = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { sendRawBytesToPrinter, shutdownRawPrinter } = require('./raw-printer.cjs');

const APP_DIR = path.resolve(__dirname, '..', 'app');
const ESC_DRAWER_PULSE = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
};

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let mainWindow = null;
let isQuitting = false;
let storeWriteChain = Promise.resolve();

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function getStorePaths() {
  const dir = app.getPath('userData');
  return {
    dir,
    primary: path.join(dir, 'ghisohang_store.json'),
    backup: path.join(dir, 'ghisohang_store.json.bak'),
    temp: path.join(dir, 'ghisohang_store.json.tmp'),
  };
}

function readStoreFileSafe() {
  const { primary, backup } = getStorePaths();
  for (const candidate of [primary, backup]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const raw = fs.readFileSync(candidate, 'utf8');
      if (!raw || !raw.trim()) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return raw;
      }
    } catch (_) {}
  }
  return '{}';
}

async function atomicWriteStore(snapshot) {
  const { dir, primary, backup, temp } = getStorePaths();
  fs.mkdirSync(dir, { recursive: true });
  let payload;
  if (typeof snapshot === 'string') {
    const parsed = JSON.parse(snapshot);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid store JSON string');
    }
    payload = snapshot;
  } else if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    payload = JSON.stringify(snapshot);
  } else {
    throw new Error('Invalid store snapshot');
  }

  fs.writeFileSync(temp, payload, 'utf8');
  if (fs.existsSync(primary)) {
    try {
      fs.copyFileSync(primary, backup);
    } catch (_) {}
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(temp, primary);
      return true;
    } catch (err) {
      if (attempt === 4) {
        fs.copyFileSync(temp, primary);
        try {
          fs.unlinkSync(temp);
        } catch (_) {}
        return true;
      }
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  return true;
}

function enqueueStoreWrite(snapshot) {
  const task = storeWriteChain.then(
    () => atomicWriteStore(snapshot),
    () => atomicWriteStore(snapshot)
  );
  storeWriteChain = task.catch(() => {});
  return task;
}

function sendBytesOverTcp({ host, port, buffer, timeoutMs = 6000 }) {
  return new Promise((resolve) => {
    const cleanHost = String(host || '').trim();
    const cleanPort = Number.parseInt(String(port || 9100), 10) || 9100;
    if (!cleanHost) {
      resolve({ ok: false, error: 'Chưa nhập địa chỉ IP máy in LAN.' });
      return;
    }

    const socket = new net.Socket();
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch (_) {}
      resolve(res);
    };

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => {
      finish({ ok: false, error: `Kết nối tới ${cleanHost}:${cleanPort} bị quá thời gian.` });
    });
    socket.once('error', (err) => {
      finish({ ok: false, error: err && err.message ? err.message : 'Không kết nối được máy in LAN.' });
    });
    socket.connect(cleanPort, cleanHost, () => {
      socket.write(buffer, (writeErr) => {
        if (writeErr) {
          finish({ ok: false, error: writeErr.message });
          return;
        }
        socket.end(() => {
          finish({ ok: true });
        });
      });
    });
  });
}

function setupAppProtocol() {
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      let relPath = decodeURIComponent(url.pathname || '/');
      if (relPath === '/' || relPath === '') relPath = '/index.html';
      const normalized = path.normalize(relPath).replace(/^([/\\])+/, '');
      const fullPath = path.resolve(APP_DIR, normalized);

      if (fullPath !== APP_DIR && !fullPath.startsWith(APP_DIR + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        return new Response('Not Found: ' + normalized, {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }

      const ext = path.extname(fullPath).toLowerCase();
      const mimeType = MIME_TYPES[ext] || 'application/octet-stream';
      const data = await fs.promises.readFile(fullPath);
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      return new Response(err && err.message ? err.message : 'Internal Error', { status: 500 });
    }
  });
}

function createMainWindow() {
  const iconCandidate = path.join(__dirname, '..', 'build', 'icon.ico');
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'Ghi Sổ Hàng',
    autoHideMenuBar: true,
    backgroundColor: '#fffcf4',
    ...(fs.existsSync(iconCandidate) ? { icon: iconCandidate } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://ghisohang/')) {
      if (/^https?:/i.test(url)) {
        event.preventDefault();
        shell.openExternal(url).catch(() => {});
      }
    }
  });

  win.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    const finishQuit = () => {
      isQuitting = true;
      storeWriteChain.finally(() => {
        if (!win.isDestroyed()) win.close();
      });
    };
    const guardTimer = setTimeout(finishQuit, 1500);
    win.webContents
      .executeJavaScript('window.__gshFlushStore ? window.__gshFlushStore() : true')
      .catch(() => false)
      .finally(() => {
        clearTimeout(guardTimer);
        finishQuit();
      });
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  win.loadURL('app://ghisohang/index.html');
  mainWindow = win;
}

function registerIpcHandlers() {
  ipcMain.handle('electron:store-read', async () => {
    return readStoreFileSafe();
  });

  ipcMain.handle('electron:store-write', async (_event, snapshot) => {
    await enqueueStoreWrite(snapshot);
    return true;
  });

  ipcMain.handle('electron:save-file', async (_event, payload) => {
    const filename = String((payload && payload.filename) || 'file.dat');
    const rawData = payload && payload.data;
    const buffer = rawData ? Buffer.from(rawData) : Buffer.alloc(0);

    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow || undefined, {
      title: 'Lưu file',
      defaultPath: path.join(app.getPath('downloads'), path.basename(filename)),
    });
    if (canceled || !filePath) {
      return { ok: false, canceled: true };
    }
    fs.writeFileSync(filePath, buffer);
    return { ok: true, filePath };
  });

  ipcMain.handle('electron:open-external', async (_event, url) => {
    const target = String(url || '').trim();
    if (!/^https?:/i.test(target) && !/^mailto:/i.test(target) && !/^tel:/i.test(target)) {
      return false;
    }
    await shell.openExternal(target);
    return true;
  });

  ipcMain.handle('electron:get-printers', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return [];
    try {
      const printers = await mainWindow.webContents.getPrintersAsync();
      return printers.map((p) => ({
        name: p.name,
        displayName: p.displayName || p.name,
        description: p.description || '',
        status: p.status,
        isDefault: !!p.isDefault,
      }));
    } catch (_) {
      return [];
    }
  });

  ipcMain.handle('electron:print-html', async (_event, opts) => {
    const html = String((opts && opts.html) || '');
    if (!html) return { ok: false, error: 'Nội dung in rỗng.' };

    const deviceName = String((opts && opts.deviceName) || '').trim();
    const silent = Boolean(opts && opts.silent && deviceName);
    const landscape = Boolean(opts && opts.landscape);

    const tmpFile = path.join(
      app.getPath('temp'),
      `gsh-print-${Date.now()}-${Math.random().toString(36).slice(2)}.html`
    );
    fs.writeFileSync(tmpFile, html, 'utf8');

    let printWin = null;
    try {
      printWin = new BrowserWindow({
        show: false,
        width: 900,
        height: 1100,
        webPreferences: {
          sandbox: false,
          contextIsolation: true,
        },
      });

      await printWin.loadFile(tmpFile);
      await printWin.webContents.executeJavaScript(`
        Promise.all([
          (document.fonts && document.fonts.ready) ? document.fonts.ready : Promise.resolve(),
          ...Array.from(document.images || []).map(img => img.complete ? Promise.resolve() : new Promise(res => { img.onload = res; img.onerror = res; }))
        ]).then(() => new Promise(res => setTimeout(res, 120)));
      `);

      const printOptions = {
        silent,
        printBackground: true,
        preferCSSPageSize: true,
        landscape,
      };
      if (deviceName) {
        printOptions.deviceName = deviceName;
      }

      const result = await new Promise((resolve) => {
        printWin.webContents.print(printOptions, (success, failureReason) => {
          if (success) {
            resolve({ ok: true });
          } else {
            const reason = String(failureReason || 'Printing failed');
            const canceled = /cancel/i.test(reason);
            resolve({ ok: false, canceled, error: reason });
          }
        });
      });

      return result;
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'Lỗi khởi tạo trang in.' };
    } finally {
      if (printWin && !printWin.isDestroyed()) {
        try {
          printWin.destroy();
        } catch (_) {}
      }
      fs.promises.unlink(tmpFile).catch(() => {});
    }
  });

  ipcMain.handle('electron:print-lan-escpos', async (_event, opts) => {
    const host = String((opts && opts.host) || '').trim();
    const port = Number.parseInt(String((opts && opts.port) || 9100), 10) || 9100;
    const rawBuf = Buffer.from(String((opts && opts.bytesBase64) || ''), 'base64');
    if (rawBuf.length === 0) return { ok: false, error: 'Không có dữ liệu in ESC/POS.' };

    const finalBuf = opts && opts.openDrawer ? Buffer.concat([rawBuf, ESC_DRAWER_PULSE]) : rawBuf;
    return sendBytesOverTcp({ host, port, buffer: finalBuf });
  });

  ipcMain.handle('electron:print-usb-raw-escpos', async (_event, opts) => {
    const printerName = String((opts && opts.printerName) || '').trim();
    const rawBuf = Buffer.from(String((opts && opts.bytesBase64) || ''), 'base64');
    if (rawBuf.length === 0) return { ok: false, error: 'Không có dữ liệu in ESC/POS.' };

    const finalBuf = opts && opts.openDrawer ? Buffer.concat([rawBuf, ESC_DRAWER_PULSE]) : rawBuf;
    return sendRawBytesToPrinter({
      printerName,
      buffer: finalBuf,
      userDataDir: app.getPath('userData'),
    });
  });

  ipcMain.handle('electron:open-cash-drawer', async (_event, opts) => {
    const mode = String((opts && opts.mode) || '');
    if (mode === 'lan') {
      return sendBytesOverTcp({
        host: String((opts && opts.host) || '').trim(),
        port: Number.parseInt(String((opts && opts.port) || 9100), 10) || 9100,
        buffer: ESC_DRAWER_PULSE,
      });
    }
    if (mode === 'usb_raw') {
      return sendRawBytesToPrinter({
        printerName: String((opts && opts.printerName) || '').trim(),
        buffer: ESC_DRAWER_PULSE,
        userDataDir: app.getPath('userData'),
      });
    }
    return { ok: false, error: 'Chọn chế độ máy in LAN hoặc USB trực tiếp để mở két tiền.' };
  });
}

app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('vn.ghisohang.desktop');
  }

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (permission === 'media' || permission === 'clipboard-read' || permission === 'clipboard-sanitized-write') {
      callback(true);
      return;
    }
    callback(false);
  });

  setupAppProtocol();
  registerIpcHandlers();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  shutdownRawPrinter();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  shutdownRawPrinter();
});
