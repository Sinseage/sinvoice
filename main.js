/**
 * SINVoice — главный процесс: окна, оверлей, сервер комнаты, глобальная клавиша рации,
 * ссылки SINVoice://, проверка сети перед запуском сервера и проброс порта через UPnP.
 *
 * @author Дмитрий Собенин (Sinseage)
 */
'use strict';

const { app, BrowserWindow, ipcMain, screen, shell, session, desktopCapturer } = require('electron');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { RoomServer } = require('./lib/server');
const { Gateway } = require('./lib/upnp');
const { analyze, fixFirewall } = require('./lib/netcheck');
const { Logger } = require('./lib/logger');
const { Updater, RELEASES_URL } = require('./lib/updater');
const { getPreview } = require('./lib/preview');

const log = new Logger(app.getPath('userData'));

/** @type {BrowserWindow|null} */
let mainWin = null;
/** @type {BrowserWindow|null} */
let overlayWin = null;
/** @type {RoomServer|null} */
let server = null;

let hook = null;
let hookKeys = {};
let pttBinding = null;
let pttDown = false;
let captureMode = false;
let overlayTimer = 0;
/** @type {Updater|null} */
let updater = null;
/** @type {Map<string, Electron.DesktopCapturerSource>} */
let screenSources = new Map();
let selectedSource = null;
/** Секрет хоста: с ним свой клиент получает право удалять любые каналы. */
let hostToken = '';
/** @type {{gw:Gateway, port:number}|null} Проброс порта, сделанный программой */
let upnpMapped = null;
/** @type {Gateway|null} Роутер, найденный при последней проверке */
let lastGateway = null;
/** @type {{host:string, port:number}|null} Ссылка, пришедшая до готовности окна */
let pendingLink = null;
let rendererReady = false;
let quitting = false;

const PROTOCOL = 'sinvoice';

const OVERLAY_WIDTH = 224;
const OVERLAY_ROW = 40;
const OVERLAY_PAD = 24;
const OVERLAY_MARGIN = 16;

process.on('uncaughtException', (err) => log.error(`Необработанная ошибка: ${err && err.stack ? err.stack : err}`));
process.on('unhandledRejection', (err) => log.error(`Необработанный отказ: ${err && err.stack ? err.stack : err}`));

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

/**
 * Разбирает ссылку SINVoice://адрес[:порт] (регистр схемы не важен, хвост «/…» отбрасывается).
 * @param {string} raw Ссылка
 * @returns {{host:string, port:number}|null} Адрес; port 0 — по умолчанию
 */
function parseLink(raw) {
  const m = /^sinvoice:\/\/([^/?#\s]+)/i.exec(String(raw || '').trim());
  if (!m) return null;
  let rest;
  try { rest = decodeURIComponent(m[1]); } catch (e) { return null; }
  let host = '';
  let port = 0;
  const v6 = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(rest);
  if (v6) {
    host = v6[1];
    port = Number(v6[2] || 0);
  } else {
    const hp = /^([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?$/.exec(rest);
    if (!hp) return null;
    host = hp[1].replace(/\.$/, '');
    port = Number(hp[2] || 0);
  }
  if (!host || port > 65535) return null;
  return { host, port };
}

/**
 * Ищет ссылку SINVoice:// среди аргументов запуска.
 * @param {string[]} argv Аргументы
 * @returns {{host:string, port:number}|null}
 */
function linkFromArgv(argv) {
  for (const a of argv || []) {
    const link = parseLink(a);
    if (link) return link;
  }
  return null;
}

/**
 * Передаёт ссылку окну или откладывает её до готовности окна.
 * @param {{host:string, port:number}|null} link Адрес
 */
function deliverLink(link) {
  if (!link) return;
  if (mainWin && rendererReady) mainWin.webContents.send('link:open', link);
  else pendingLink = link;
}

/**
 * Регистрирует SINVoice:// в Windows для текущего пользователя. Portable exe распаковывается во временную папку,
 * поэтому регистрируется сам файл exe (PORTABLE_EXECUTABLE_FILE); путь обновляется при каждом запуске.
 */
function registerProtocol() {
  try {
    if (process.defaultApp) {
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1] || '.')]);
    } else {
      app.setAsDefaultProtocolClient(PROTOCOL, process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, []);
    }
  } catch (err) {
    log.warn(`Не удалось зарегистрировать ссылки SINVoice://: ${err && err.message}`);
  }
}

app.on('second-instance', (_e, argv) => {
  if (mainWin) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  }
  deliverLink(linkFromArgv(argv));
});

/**
 * Общие настройки безопасности окон.
 * @returns {Electron.WebPreferences}
 */
function webPrefs() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    spellcheck: false,
    backgroundThrottling: false,
  };
}

/**
 * Запрещает переходы и новые окна; внешние ссылки открываются в браузере.
 * @param {BrowserWindow} win Окно
 */
function lockNavigation(win) {
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

/**
 * Пришло ли IPC-сообщение со страницы самой программы.
 * @param {Electron.IpcMainEvent|Electron.IpcMainInvokeEvent} e Событие
 * @returns {boolean}
 */
function trusted(e) {
  const own = (mainWin && e.sender === mainWin.webContents) || (overlayWin && e.sender === overlayWin.webContents);
  const frame = e.senderFrame;
  return !!own && !!frame && frame === e.sender.mainFrame && String(frame.url).startsWith('file:');
}

/**
 * Наше ли это окно.
 * @param {Electron.WebContents|null} wc Содержимое окна
 * @returns {boolean}
 */
function isOwn(wc) {
  return !!wc && ((mainWin && wc === mainWin.webContents) || (overlayWin && wc === overlayWin.webContents));
}

/**
 * Создаёт главное окно.
 */
function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 904,
    height: 640,
    minWidth: 720,
    minHeight: 520,
    frame: false,
    backgroundColor: '#17171c',
    icon: path.join(__dirname, 'src', 'assets', 'icon.png'),
    show: false,
    webPreferences: webPrefs(),
  });
  mainWin.setMenu(null);
  lockNavigation(mainWin);
  mainWin.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.webContents.on('render-process-gone', (_e, d) => log.error(`Окно упало: ${d.reason}`));
  mainWin.on('closed', () => {
    mainWin = null;
    app.quit();
  });
}

/**
 * Создаёт прозрачное окно оверлея: слева сверху, поверх всех окон, не перехватывает мышь.
 */
function createOverlayWindow() {
  const { x, y } = screen.getPrimaryDisplay().workArea;
  overlayWin = new BrowserWindow({
    x: x + OVERLAY_MARGIN,
    y: y + OVERLAY_MARGIN,
    width: OVERLAY_WIDTH,
    height: OVERLAY_ROW + OVERLAY_PAD,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: webPrefs(),
  });
  lockNavigation(overlayWin);
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWin.setIgnoreMouseEvents(true);
  overlayWin.loadFile(path.join(__dirname, 'src', 'overlay.html'));
}

/**
 * Показывает или прячет оверлей. Пока он виден, раз в 2 секунды поднимает его наверх:
 * окна игр в режиме «без рамки» могут его перекрыть.
 * @param {boolean} visible Показать
 */
function setOverlayVisible(visible) {
  if (!overlayWin) return;
  if (visible && !overlayWin.isVisible()) {
    overlayWin.showInactive();
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
    clearInterval(overlayTimer);
    overlayTimer = setInterval(() => {
      if (overlayWin && overlayWin.isVisible()) overlayWin.moveTop();
    }, 2000);
  } else if (!visible && overlayWin.isVisible()) {
    overlayWin.hide();
    clearInterval(overlayTimer);
  }
}

/**
 * Подключает глобальный перехват клавиатуры и мыши для рации; работает и в играх.
 */
function initHook() {
  try {
    const mod = require('uiohook-napi');
    hook = mod.uIOhook;
    hookKeys = {};
    for (const [name, code] of Object.entries(mod.UiohookKey)) {
      if (!(code in hookKeys)) hookKeys[code] = name;
    }
    hook.on('keydown', (e) => onInput('key', e.keycode, true));
    hook.on('keyup', (e) => onInput('key', e.keycode, false));
    hook.on('mousedown', (e) => onInput('mouse', e.button, true));
    hook.on('mouseup', (e) => onInput('mouse', e.button, false));
    hook.start();
  } catch (err) {
    hook = null;
    log.warn(`Глобальная клавиша недоступна: ${err && err.message}`);
  }
}

/**
 * Нажатие или отпускание: для рации и для назначения клавиши.
 * @param {'key'|'mouse'} type Устройство
 * @param {number} code Код клавиши или номер кнопки мыши
 * @param {boolean} down Нажата ли
 */
function onInput(type, code, down) {
  if (captureMode && down) {
    if (type === 'mouse' && code === 1) return;
    captureMode = false;
    const name = type === 'mouse' ? `Мышь ${code}` : (hookKeys[code] || `Код ${code}`);
    pttBinding = { type, code, name };
    if (mainWin) mainWin.webContents.send('ptt:captured', pttBinding);
    return;
  }
  if (!pttBinding || pttBinding.type !== type || pttBinding.code !== code || pttDown === down) return;
  pttDown = down;
  if (mainWin) mainWin.webContents.send('ptt:state', down);
}

/**
 * Подгоняет высоту оверлея под число участников.
 * @param {number} count Участников
 */
function resizeOverlay(count) {
  if (!overlayWin) return;
  const { x, y } = screen.getPrimaryDisplay().workArea;
  overlayWin.setBounds({
    x: x + OVERLAY_MARGIN,
    y: y + OVERLAY_MARGIN,
    width: OVERLAY_WIDTH,
    height: Math.max(1, count) * OVERLAY_ROW + OVERLAY_PAD,
  });
}

/**
 * Локальные IPv4-адреса машины — подсказка для настройки проброса порта.
 * @returns {string[]}
 */
function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

/**
 * Регистрирует обработчик IPC, который принимает сообщения только от страниц программы.
 * @param {string} channel Канал
 * @param {Function} fn Обработчик (data)
 */
function onIpc(channel, fn) {
  ipcMain.on(channel, (e, data) => {
    if (!trusted(e)) return;
    try { fn(data); } catch (err) { log.error(`IPC ${channel}: ${err && err.message}`); }
  });
}

/**
 * Регистрирует обработчик IPC с ответом.
 * @param {string} channel Канал
 * @param {Function} fn Асинхронный обработчик (data)
 */
function handleIpc(channel, fn) {
  ipcMain.handle(channel, async (e, data) => {
    if (!trusted(e)) return null;
    try { return await fn(data); } catch (err) {
      log.error(`IPC ${channel}: ${err && err.message}`);
      return { ok: false, error: 'Внутренняя ошибка' };
    }
  });
}

onIpc('win:minimize', () => mainWin && mainWin.minimize());
onIpc('win:maximize', () => {
  if (!mainWin) return;
  if (mainWin.isMaximized()) mainWin.unmaximize(); else mainWin.maximize();
});
onIpc('win:close', () => mainWin && mainWin.close());

/**
 * Пробрасывает порт на роутере через UPnP и запоминает проброс, чтобы убрать его при остановке сервера.
 * @param {number} port Порт
 * @returns {Promise<{ok:boolean, error?:string, localIp?:string}>}
 */
async function upnpOpen(port) {
  let gw = lastGateway;
  if (!gw) gw = lastGateway = await Gateway.find();
  if (!gw) return { ok: false, error: 'Роутер не отвечает по UPnP (возможно, UPnP выключен в его настройках)' };
  try {
    await gw.addMapping(port);
    upnpMapped = { gw, port };
    log.info(`UPnP: порт ${port} проброшен на ${gw.localIp}`);
    return { ok: true, localIp: gw.localIp };
  } catch (err) {
    lastGateway = null;
    log.warn(`UPnP: не удалось пробросить порт ${port}: ${err && err.message}`);
    if (err && err.code === 718) return { ok: false, error: 'Порт на роутере уже занят другим пробросом' };
    return { ok: false, error: 'Роутер отказал в пробросе порта' };
  }
}

/**
 * Убирает проброс, сделанный программой.
 * @returns {Promise<void>}
 */
async function upnpClose() {
  const m = upnpMapped;
  upnpMapped = null;
  if (!m) return;
  try {
    await m.gw.deleteMapping(m.port);
    log.info(`UPnP: проброс порта ${m.port} убран`);
  } catch (err) {
    log.warn(`UPnP: не удалось убрать проброс: ${err && err.message}`);
  }
}

/**
 * Очищает список каналов хоста из настроек.
 * @param {*} list Значение из окна
 * @returns {string[]}
 */
function cleanChannelList(list) {
  return (Array.isArray(list) ? list : []).filter((x) => typeof x === 'string').slice(0, 19).map((x) => x.slice(0, 32));
}

handleIpc('server:start', async (opts) => {
  if (server) return { ok: true, port: server.port, addresses: localAddresses(), token: hostToken };
  const port = Number(opts && opts.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, error: 'Порт должен быть от 1024 до 65535' };
  const password = typeof (opts && opts.password) === 'string' ? opts.password.slice(0, 128) : '';
  const token = crypto.randomBytes(24).toString('hex');
  const s = new RoomServer({ port, password, token, channels: cleanChannelList(opts && opts.channels), logger: log });
  try {
    await s.start();
    server = s;
    hostToken = token;
    if (opts && opts.upnp && (!upnpMapped || upnpMapped.port !== port)) {
      upnpOpen(port).then((res) => {
        if (mainWin && server === s) mainWin.webContents.send('upnp:status', res);
      });
    }
    return { ok: true, port, addresses: localAddresses(), token };
  } catch (err) {
    log.error(`Не удалось запустить сервер: ${err && err.message}`);
    if (err && err.code === 'EADDRINUSE') return { ok: false, error: `Порт ${port} уже занят` };
    if (err && err.code === 'EACCES') return { ok: false, error: `Нет доступа к порту ${port}` };
    return { ok: false, error: 'Не удалось запустить сервер' };
  }
});

handleIpc('server:stop', async () => {
  if (server) {
    const s = server;
    server = null;
    hostToken = '';
    await s.stop();
  }
  await upnpClose();
  return { ok: true };
});

handleIpc('net:check', async (opts) => {
  const port = Number(opts && opts.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const res = await analyze({
    port,
    running: !!server && server.port === port,
    program: process.execPath,
    getPublicIp: () => (updater ? updater.getPublicIp() : Promise.resolve('')),
  });
  return res;
});

handleIpc('net:upnpOpen', async (port) => {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) return { ok: false, error: 'Неверный порт' };
  return upnpOpen(p);
});

handleIpc('net:firewallFix', async (port) => {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) return { ok: false, error: 'Неверный порт' };
  return fixFirewall(process.execPath, p);
});

handleIpc('link:pending', async () => {
  rendererReady = true;
  const link = pendingLink;
  pendingLink = null;
  return link;
});

handleIpc('net:publicIp', async () => (updater ? updater.getPublicIp() : ''));

/**
 * Проверяет, работает ли сервер SINVoice: обычный HTTP-запрос на его порт, сервер отвечает «SINVoice».
 * Так открытый порт чужой программы не считается рабочим сервером, а в комнате не появляется подключение.
 * @param {{host:string, port:number}} item Адрес
 * @returns {Promise<{ok:boolean, ms:number}>}
 */
function pingServer(item) {
  const host = String(item && item.host || '');
  const port = Number(item && item.port);
  if (!/^[A-Za-z0-9.:-]{1,253}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve({ ok: false, ms: 0 });
  return new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve({ ok, ms: Date.now() - t0 }); } };
    const req = http.get({ host, port, path: '/', agent: false, timeout: 3000, headers: { 'User-Agent': 'SINVoice' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 64) body += c; });
      res.on('end', () => finish(body.startsWith('SINVoice')));
      res.on('error', () => finish(false));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => finish(false));
  });
}

handleIpc('net:ping', async (list) => (Array.isArray(list) ? Promise.all(list.slice(0, 10).map(pingServer)) : []));

handleIpc('link:preview', async (url) => (typeof url === 'string' ? getPreview(url) : null));

handleIpc('app:info', async () => ({ version: app.getVersion(), releases: RELEASES_URL }));

handleIpc('update:check', async () => updater.check());

handleIpc('update:install', async () => {
  const res = await updater.download((received, total) => {
    if (mainWin) mainWin.webContents.send('update:progress', { received, total });
  });
  if (res.ok) {
    if (server) await server.stop();
    setTimeout(() => app.quit(), 500);
  }
  return res;
});

onIpc('app:openReleases', () => shell.openExternal(RELEASES_URL));

handleIpc('screen:sources', async () => {
  const list = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: false,
  });
  screenSources = new Map();
  const out = [];
  for (const src of list) {
    if (overlayWin && src.id === overlayWin.getMediaSourceId()) continue;
    if (src.thumbnail.isEmpty()) continue;
    screenSources.set(src.id, src);
    out.push({
      id: src.id,
      name: String(src.name).slice(0, 120),
      kind: src.id.startsWith('screen:') ? 'screen' : 'window',
      thumb: src.thumbnail.toDataURL(),
    });
  }
  return out;
});

onIpc('screen:select', (id) => {
  selectedSource = typeof id === 'string' ? screenSources.get(id) || null : null;
});

handleIpc('ptt:available', async () => !!hook);
onIpc('ptt:set', (b) => {
  const valid = b && (b.type === 'key' || b.type === 'mouse') && Number.isInteger(b.code);
  pttBinding = valid ? { type: b.type, code: b.code, name: String(b.name || '').slice(0, 32) } : null;
  pttDown = false;
});
onIpc('ptt:capture', (on) => { captureMode = !!on; });

onIpc('overlay:peers', (data) => {
  if (!overlayWin) return;
  const peers = Array.isArray(data && data.peers) ? data.peers.slice(0, 16) : [];
  resizeOverlay(peers.length);
  overlayWin.webContents.send('overlay:peers', peers);
  setOverlayVisible(!!(data && data.visible) && peers.length > 0);
});

onIpc('overlay:speaking', (ids) => {
  if (overlayWin && Array.isArray(ids)) overlayWin.webContents.send('overlay:speaking', ids.filter(Number.isInteger));
});

app.whenReady().then(() => {
  updater = new Updater({ version: app.getVersion(), logger: log });
  const allowed = new Set(['media', 'speaker-selection', 'clipboard-sanitized-write', 'display-capture']);
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const src = selectedSource;
    selectedSource = null;
    if (!src || !mainWin || (request.frame && request.frame !== mainWin.webContents.mainFrame)) {
      callback({});
      return;
    }
    callback({ video: src });
  });
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    cb(isOwn(wc) && allowed.has(permission));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => allowed.has(permission) && (!wc || isOwn(wc)));
  registerProtocol();
  pendingLink = linkFromArgv(process.argv);
  createMainWindow();
  createOverlayWindow();
  initHook();
});

app.on('web-contents-created', (_e, wc) => {
  wc.on('will-attach-webview', (e) => e.preventDefault());
});

app.on('before-quit', (e) => {
  if (hook) {
    try { hook.stop(); } catch (err) { /* уже остановлен */ }
    hook = null;
  }
  if (server) { server.stop(); server = null; }
  if (upnpMapped && !quitting) {
    quitting = true;
    e.preventDefault();
    Promise.race([upnpClose(), new Promise((r) => setTimeout(r, 1500))]).then(() => app.quit());
  }
});

app.on('window-all-closed', () => app.quit());
