'use strict';

const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net: electronNet,
  protocol,
  session,
  shell,
} = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { sendRawBytesToPrinter, shutdownRawPrinter } = require('./raw-printer.cjs');

const APP_DIR = path.resolve(__dirname, '..', 'app');
const ESC_DRAWER_PULSE = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);
let PKG_META = {};
try {
  PKG_META = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
} catch (_) {}
const APP_ID = (PKG_META.build && PKG_META.build.appId) || 'vn.ghisohang.desktop';
const WINDOW_TITLE =
  (PKG_META.build && PKG_META.build.nsis && PKG_META.build.nsis.shortcutName) ||
  (PKG_META.build && PKG_META.build.productName) ||
  'Ghi Sổ Hàng';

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

let currentLoadUsedHotUpdate = false;
let currentHotSha256 = null;
let brokenHotSha256 = null;

function getUpdateConfig() {
  const upd = (PKG_META && PKG_META.gshUpdate) || {};
  const isOffline = APP_ID === 'vn.ghisohang.offline.desktop';
  const defaultRepo = isOffline ? 'dungxpham1102-boop/ghisohang-offline' : 'dungxpham1102-boop/ghisohang';
  const defaultSetup = isOffline ? 'GhiSoHang-Offline-Setup-1.0.0-x64.exe' : 'GhiSoHang-Setup-1.0.0-x64.exe';
  const rawRepo = String(upd.repo || defaultRepo).trim();
  const repo = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(rawRepo) ? rawRepo : defaultRepo;
  const rawSetup = String(upd.setupAssetName || defaultSetup).trim();
  const setupAssetName = /^[a-zA-Z0-9._-]+\.exe$/i.test(rawSetup) ? rawSetup : defaultSetup;
  const shellVersion = Number.parseInt(String(upd.shellVersion || 1), 10) || 1;
  const version = String((PKG_META && PKG_META.version) || '1.0.0');
  return { repo, setupAssetName, shellVersion, version };
}

function getUpdatePaths() {
  const dir = path.join(app.getPath('userData'), 'app-updates');
  return {
    dir,
    bundle: path.join(dir, 'index.html'),
    meta: path.join(dir, 'meta.json'),
    temp: path.join(dir, 'index.html.tmp'),
  };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function clearHotUpdateFiles() {
  const { bundle, meta, temp } = getUpdatePaths();
  for (const p of [bundle, meta, temp]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (_) {}
  }
}

function resolveActiveIndexFile() {
  const cfg = getUpdateConfig();
  const bundledPath = path.join(APP_DIR, 'index.html');
  const bundledMeta = readJsonSafe(path.join(APP_DIR, 'build-meta.json'));
  const { bundle, meta: hotMetaPath } = getUpdatePaths();
  const hotMeta = readJsonSafe(hotMetaPath);

  if (hotMeta && fs.existsSync(bundle)) {
    const hotSha = String(hotMeta.sha256 || '').toLowerCase();
    const validSha = /^[a-f0-9]{64}$/.test(hotSha);
    const sameShell = Number(hotMeta.shellVersion || 0) === cfg.shellVersion;
    const hotBuiltMs = Date.parse(String(hotMeta.builtAt || ''));
    const bundledBuiltMs = bundledMeta && bundledMeta.builtAt ? Date.parse(String(bundledMeta.builtAt)) : 0;
    const bundledIsNewerOrSame =
      (bundledMeta && bundledMeta.sha256 && bundledMeta.sha256 === hotSha) ||
      (Number.isFinite(bundledBuiltMs) && bundledBuiltMs > 0 && (!Number.isFinite(hotBuiltMs) || bundledBuiltMs >= hotBuiltMs));

    if (!validSha || !sameShell || (brokenHotSha256 && brokenHotSha256 === hotSha) || bundledIsNewerOrSame) {
      clearHotUpdateFiles();
    } else {
      return {
        filePath: bundle,
        isHotUpdate: true,
        sha256: hotSha,
        version: String(hotMeta.version || cfg.version),
        builtAt: String(hotMeta.builtAt || ''),
      };
    }
  }

  let bundledSha = bundledMeta && /^[a-f0-9]{64}$/.test(String(bundledMeta.sha256 || ''))
    ? String(bundledMeta.sha256).toLowerCase()
    : '';
  if (!bundledSha && fs.existsSync(bundledPath)) {
    try {
      bundledSha = crypto.createHash('sha256').update(fs.readFileSync(bundledPath)).digest('hex');
    } catch (_) {}
  }
  return {
    filePath: bundledPath,
    isHotUpdate: false,
    sha256: bundledSha,
    version: String((bundledMeta && bundledMeta.version) || cfg.version),
    builtAt: String((bundledMeta && bundledMeta.builtAt) || ''),
  };
}

function isAllowedGitHubHttpsUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.github.com') || host.endsWith('.githubusercontent.com');
  } catch (_) {
    return false;
  }
}

async function fetchTrustedReleaseAsset(initialUrl, { maxBytes = 32 * 1024 * 1024, timeoutMs = 20000 } = {}) {
  const targetUrl = String(initialUrl || '');
  if (!isAllowedGitHubHttpsUrl(targetUrl)) {
    throw new Error('Địa chỉ tải bản cập nhật không hợp lệ.');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await electronNet.fetch(targetUrl, {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store',
      headers: {
        'User-Agent': 'GhiSoHang-Windows-Updater/1.0',
      },
      signal: ctrl.signal,
    });

    if (res.url) {
      if (!isAllowedGitHubHttpsUrl(res.url)) {
        throw new Error('Địa chỉ tải bản cập nhật không hợp lệ.');
      }
      if (/^https:\/\/github\.com\/login\b/i.test(res.url)) {
        throw new Error('Kho phát hành GitHub đang ở chế độ riêng tư nên chưa kiểm tra cập nhật tự động được.');
      }
    }

    if (!res.ok) {
      if (res.status === 404) {
        throw new Error('Chưa tìm thấy bản cập nhật trên GitHub (404).');
      }
      throw new Error(`Máy chủ trả về mã lỗi ${res.status}`);
    }

    const contentLen = Number.parseInt(res.headers.get('content-length') || '0', 10);
    if (contentLen > maxBytes) {
      throw new Error('Dung lượng gói cập nhật vượt giới hạn cho phép.');
    }

    const arrBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    if (buf.length > maxBytes) {
      throw new Error('Dung lượng gói cập nhật vượt giới hạn cho phép.');
    }
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemoteUpdateManifest() {
  const cfg = getUpdateConfig();
  const manifestUrl = `https://github.com/${cfg.repo}/releases/latest/download/app-update.json`;
  const buf = await fetchTrustedReleaseAsset(manifestUrl, { maxBytes: 64 * 1024, timeoutMs: 12000 });
  const remote = JSON.parse(buf.toString('utf8'));
  if (!remote || typeof remote !== 'object') {
    throw new Error('Tệp thông tin bản cập nhật không hợp lệ.');
  }
  const sha256 = String(remote.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Mã kiểm tra bản cập nhật không hợp lệ.');
  }
  const minShellVersion = Number.parseInt(String(remote.minShellVersion || 1), 10) || 1;
  const setupAssetName = /^[a-zA-Z0-9._-]+\.exe$/i.test(String(remote.setupAssetName || ''))
    ? String(remote.setupAssetName).trim()
    : cfg.setupAssetName;
  return {
    cfg,
    sha256,
    minShellVersion,
    version: String(remote.version || cfg.version),
    size: Number(remote.size) || 0,
    builtAt: String(remote.builtAt || ''),
    setupAssetName,
    notes: String(remote.notes || ''),
  };
}

function setupAppProtocol() {
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      let relPath = decodeURIComponent(url.pathname || '/');
      if (relPath === '/' || relPath === '') relPath = '/index.html';

      if (relPath === '/index.html') {
        const active = resolveActiveIndexFile();
        currentLoadUsedHotUpdate = active.isHotUpdate;
        currentHotSha256 = active.isHotUpdate ? active.sha256 : null;
        if (!fs.existsSync(active.filePath)) {
          return new Response('Not Found: index.html', {
            status: 404,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
        const data = await fs.promises.readFile(active.filePath);
        return new Response(data, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        });
      }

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
    title: WINDOW_TITLE,
    autoHideMenuBar: true,
    backgroundColor: '#fffcf4',
    ...(fs.existsSync(iconCandidate) ? { icon: iconCandidate } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      plugins: true,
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

  win.webContents.on('did-fail-load', (_event, _errorCode, _errorDesc, validatedURL) => {
    if (currentLoadUsedHotUpdate && String(validatedURL || '').startsWith('app://ghisohang/')) {
      brokenHotSha256 = currentHotSha256;
      clearHotUpdateFiles();
      currentLoadUsedHotUpdate = false;
      currentHotSha256 = null;
      win.loadURL('app://ghisohang/index.html');
    }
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

  async function renderHtmlInHiddenWindow(html, winDims, runFn) {
    const tmpFile = path.join(
      app.getPath('temp'),
      `gsh-print-${Date.now()}-${Math.random().toString(36).slice(2)}.html`
    );
    fs.writeFileSync(tmpFile, html, 'utf8');

    let printWin = null;
    try {
      printWin = new BrowserWindow({
        show: false,
        width: (winDims && winDims.width) || 900,
        height: (winDims && winDims.height) || 1100,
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

      return await runFn(printWin);
    } finally {
      if (printWin && !printWin.isDestroyed()) {
        try {
          printWin.destroy();
        } catch (_) {}
      }
      fs.promises.unlink(tmpFile).catch(() => {});
    }
  }

  ipcMain.handle('electron:print-html', async (_event, opts) => {
    const html = String((opts && opts.html) || '');
    if (!html) return { ok: false, error: 'Nội dung in rỗng.' };

    const deviceName = String((opts && opts.deviceName) || '').trim();
    const silent = Boolean(opts && opts.silent && deviceName);
    const landscape = Boolean(opts && opts.landscape);

    try {
      return await renderHtmlInHiddenWindow(html, { width: 900, height: 1100 }, async (printWin) => {
        const printOptions = {
          silent,
          printBackground: true,
          preferCSSPageSize: true,
          landscape,
        };
        if (deviceName) {
          printOptions.deviceName = deviceName;
        }

        return await new Promise((resolve) => {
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
      });
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'Lỗi khởi tạo trang in.' };
    }
  });

  ipcMain.handle('electron:print-preview', async (_event, opts) => {
    const html = String((opts && opts.html) || '');
    if (!html) return { ok: false, error: 'Nội dung xem trước rỗng.' };

    const landscape = Boolean(opts && opts.landscape);
    const pageSize = opts && opts.pageSize ? opts.pageSize : undefined;
    const rollWidthMm = Number(opts && opts.rollWidthMm) || 0;
    const winWidth = rollWidthMm > 0 ? Math.max(180, Math.round((rollWidthMm * 96) / 25.4)) : 900;

    try {
      return await renderHtmlInHiddenWindow(html, { width: winWidth, height: 1100 }, async (printWin) => {
        let pdfBuffer;
        if (rollWidthMm > 0) {
          const pxHeight = await printWin.webContents.executeJavaScript(
            'Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0)'
          );
          const heightInches = Math.max(2.5, Math.min(120, Math.ceil(((Number(pxHeight) || 300) / 96 + 0.25) * 100) / 100));
          pdfBuffer = await printWin.webContents.printToPDF({
            printBackground: true,
            preferCSSPageSize: false,
            margins: { marginType: 'none' },
            pageSize: {
              width: Math.max(1.5, rollWidthMm / 25.4),
              height: heightInches,
            },
            landscape,
          });
        } else {
          const pdfOptions = {
            printBackground: true,
            preferCSSPageSize: true,
            landscape,
          };
          if (pageSize) {
            pdfOptions.pageSize = pageSize;
          }
          try {
            pdfBuffer = await printWin.webContents.printToPDF(pdfOptions);
          } catch (_) {
            pdfBuffer = await printWin.webContents.printToPDF({
              printBackground: true,
              preferCSSPageSize: false,
              pageSize: pageSize || 'A4',
              landscape,
            });
          }
        }
        return { ok: true, pdfBase64: pdfBuffer.toString('base64') };
      });
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'Lỗi tạo bản xem trước PDF.' };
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

  ipcMain.handle('electron:confirm-update-boot', async () => {
    brokenHotSha256 = null;
    return { ok: true, isHotUpdate: currentLoadUsedHotUpdate, sha256: currentHotSha256 };
  });

  ipcMain.handle('electron:check-app-update', async () => {
    try {
      const active = resolveActiveIndexFile();
      const remote = await fetchRemoteUpdateManifest();
      if (remote.minShellVersion > remote.cfg.shellVersion) {
        return {
          ok: true,
          updateAvailable: true,
          kind: 'major',
          currentVersion: active.version,
          currentSha256: active.sha256,
          isHotUpdated: active.isHotUpdate,
          remoteVersion: remote.version,
          remoteSha256: remote.sha256,
          builtAt: remote.builtAt,
          downloadUrl: `https://github.com/${remote.cfg.repo}/releases/download/latest/${remote.setupAssetName}`,
          notes: remote.notes,
        };
      }
      if (active.sha256 && remote.sha256 === active.sha256) {
        return {
          ok: true,
          updateAvailable: false,
          currentVersion: active.version,
          currentSha256: active.sha256,
          isHotUpdated: active.isHotUpdate,
          remoteVersion: remote.version,
          builtAt: remote.builtAt,
        };
      }
      return {
        ok: true,
        updateAvailable: true,
        kind: 'hot',
        currentVersion: active.version,
        currentSha256: active.sha256,
        isHotUpdated: active.isHotUpdate,
        remoteVersion: remote.version,
        remoteSha256: remote.sha256,
        size: remote.size,
        builtAt: remote.builtAt,
        notes: remote.notes,
      };
    } catch (err) {
      return {
        ok: false,
        error: err && err.message ? err.message : 'Không kiểm tra được bản cập nhật.',
      };
    }
  });

  ipcMain.handle('electron:apply-hot-update', async () => {
    try {
      const remote = await fetchRemoteUpdateManifest();
      if (remote.minShellVersion > remote.cfg.shellVersion) {
        return {
          ok: false,
          needMajor: true,
          downloadUrl: `https://github.com/${remote.cfg.repo}/releases/download/latest/${remote.setupAssetName}`,
          error: 'Phiên bản này cần tải bộ cài đặt mới.',
        };
      }
      const bundleUrl = `https://github.com/${remote.cfg.repo}/releases/latest/download/app-bundle.html`;
      const bundleBuf = await fetchTrustedReleaseAsset(bundleUrl, { maxBytes: 32 * 1024 * 1024, timeoutMs: 45000 });
      if (bundleBuf.length < 50 * 1024) {
        throw new Error('Gói cập nhật tải về không đầy đủ.');
      }
      const actualSha = crypto.createHash('sha256').update(bundleBuf).digest('hex');
      if (actualSha !== remote.sha256) {
        throw new Error('Gói cập nhật không khớp chữ ký kiểm tra SHA-256.');
      }
      const headText = bundleBuf.subarray(0, 512).toString('utf8').toLowerCase();
      const tailText = bundleBuf.subarray(Math.max(0, bundleBuf.length - 512)).toString('utf8').toLowerCase();
      if (!headText.includes('<!doctype html>') || !tailText.includes('</html>')) {
        throw new Error('Nội dung gói cập nhật không hợp lệ.');
      }

      const { dir, bundle, meta, temp } = getUpdatePaths();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(temp, bundleBuf);
      fs.renameSync(temp, bundle);
      fs.writeFileSync(
        meta,
        JSON.stringify(
          {
            version: remote.version,
            shellVersion: remote.cfg.shellVersion,
            sha256: actualSha,
            builtAt: remote.builtAt || new Date().toISOString(),
            installedAt: new Date().toISOString(),
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      brokenHotSha256 = null;
      return { ok: true, sha256: actualSha, version: remote.version };
    } catch (err) {
      return {
        ok: false,
        error: err && err.message ? err.message : 'Tải bản cập nhật thất bại.',
      };
    }
  });

  ipcMain.handle('electron:reload-app-window', async () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL('app://ghisohang/index.html');
      return true;
    }
    return false;
  });
}

app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId(APP_ID);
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
