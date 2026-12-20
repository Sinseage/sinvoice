/**
 * SINVoice — помощник запуска сервера: проверяет, смогут ли к нему подключиться, и объясняет почему нет.
 *
 * Что проверяется: свободен ли порт, есть ли сеть и внешний адрес, роутер (UPnP): серый ли у него адрес,
 * проброшен ли порт; брандмауэр Windows; подключение к себе через внешний адрес («петля» через роутер).
 * Проверка ничего не запрещает — сервер можно поднять в любом случае.
 *
 * @author Дмитрий Собенин (Sinseage)
 */
'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Gateway, isPrivate, isCgnat, isPublic, inNet } = require('./upnp');

const PROBE_TIMEOUT = 3000;
const PS_TIMEOUT = 10000;

/**
 * Известные VPN-сети для игр: по имени адаптера или диапазону адреса.
 * @param {string} name Имя адаптера
 * @param {string} ip Адрес
 * @returns {string} Название или пустая строка
 */
function vpnName(name, ip) {
  const n = name.toLowerCase();
  if (n.includes('radmin') || inNet(ip, '26.0.0.0', 8)) return 'Radmin VPN';
  if (n.includes('hamachi') || inNet(ip, '25.0.0.0', 8)) return 'Hamachi';
  if (n.includes('zerotier')) return 'ZeroTier';
  if (n.includes('tailscale')) return 'Tailscale';
  if (n.includes('wireguard')) return 'WireGuard';
  return '';
}

/**
 * Сетевые адаптеры с IPv4.
 * @returns {{name:string, address:string, vpn:string}[]}
 */
function interfaces() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push({ name, address: a.address, vpn: vpnName(name, a.address) });
    }
  }
  return out;
}

/**
 * Временно занимает порт: так видно, свободен ли он, и есть на что постучаться снаружи.
 * @param {number} port Порт
 * @param {string} nonce Метка, которой временный сервер подписывает ответ
 * @returns {Promise<{state:'free'|'busy'|'denied'|'error', server?:http.Server}>}
 */
function holdPort(port, nonce) {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain', 'X-SINVoice-Probe': nonce });
      res.end('SINVoice');
    });
    server.once('error', (err) => {
      const code = err && err.code;
      resolve({ state: code === 'EADDRINUSE' ? 'busy' : code === 'EACCES' ? 'denied' : 'error' });
    });
    server.listen(port, () => resolve({ state: 'free', server }));
  });
}

/**
 * Стучится на свой внешний адрес: если ответил наш сервер, порт открыт снаружи.
 * @param {string} ip Внешний адрес
 * @param {number} port Порт
 * @param {string} nonce Метка временного сервера или пустая строка, если работает настоящий
 * @returns {Promise<boolean>}
 */
function probe(ip, port, nonce) {
  return new Promise((resolve) => {
    const req = http.get({ host: ip, port, path: '/', agent: false, timeout: PROBE_TIMEOUT }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 64) body += c; });
      res.on('end', () => {
        const ok = nonce ? res.headers['x-sinvoice-probe'] === nonce : body.startsWith('SINVoice');
        resolve(ok);
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

/**
 * Запускает PowerShell с командой и возвращает вывод.
 * @param {string} script Текст сценария
 * @param {number} timeout Таймаут, мс
 * @returns {Promise<{code:number, out:string}>}
 */
function powershell(script, timeout) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${script}`, 'utf16le').toString('base64');
    let out = '';
    let done = false;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out }); } };
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* уже завершён */ } finish(-1); }, timeout);
    child.stdout.on('data', (d) => { if (out.length < 512 * 1024) out += d.toString('utf8'); });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code == null ? -1 : code));
  });
}

/**
 * Строка PowerShell в одинарных кавычках.
 * @param {string} s Значение
 * @returns {string}
 */
function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * Название своего правила брандмауэра для порта.
 * @param {number} port Порт
 * @returns {string}
 */
function portRuleName(port) {
  return `SINVoice — входящие TCP ${port}`;
}

const PROGRAM_RULE = 'SINVoice — входящие (программа)';

/**
 * Читает правила брандмауэра Windows для программы и порта, профили сетей.
 * @param {string} program Путь к exe, который слушает порт
 * @param {number} port Порт
 * @returns {Promise<{rules:object[], networks:object[], profiles:object[]}|null>}
 */
async function readFirewall(program, port) {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$prog = ${psQuote(program)}
$pick = { param($k) process { [pscustomobject]@{ n = [string]$_.DisplayName; e = [string]$_.Enabled; d = [string]$_.Direction; a = [string]$_.Action; p = [string]$_.Profile; k = $k } } }
$rules = @(Get-NetFirewallApplicationFilter -Program $prog | Get-NetFirewallRule | & $pick 'app')
$rules += @(Get-NetFirewallRule -DisplayName ${psQuote(portRuleName(port))} | & $pick 'port')
$nets = @(Get-NetConnectionProfile | ForEach-Object { [pscustomobject]@{ n = [string]$_.Name; i = [string]$_.InterfaceAlias; c = [string]$_.NetworkCategory } })
$fw = @(Get-NetFirewallProfile | ForEach-Object { [pscustomobject]@{ n = [string]$_.Name; e = [string]$_.Enabled } })
[pscustomobject]@{ rules = $rules; nets = $nets; fw = $fw } | ConvertTo-Json -Depth 4 -Compress
`;
  const res = await powershell(script, PS_TIMEOUT);
  if (res.code !== 0) return null;
  try {
    const data = JSON.parse(res.out.trim().replace(/^\uFEFF/, ''));
    const arr = (x) => (Array.isArray(x) ? x : x ? [x] : []);
    return { rules: arr(data.rules), networks: arr(data.nets), profiles: arr(data.fw) };
  } catch (e) {
    return null;
  }
}

/**
 * Оценивает брандмауэр для каждой активной сети.
 * @param {{rules:object[], networks:object[], profiles:object[]}} fw Данные брандмауэра
 * @returns {{level:'ok'|'warn'|'fail', text:string}}
 */
function judgeFirewall(fw) {
  const catProfile = { Public: 'Public', Private: 'Private', DomainAuthenticated: 'Domain' };
  const catName = { Public: 'общественная', Private: 'частная', DomainAuthenticated: 'доменная' };
  const covers = (rule, prof) => rule.p === 'Any' || String(rule.p).split(/,\s*/).includes(prof);
  const inbound = fw.rules.filter((r) => r.d === 'Inbound' && r.e === 'True');
  const blocked = [];
  const missing = [];
  for (const net of fw.networks) {
    const prof = catProfile[net.c] || 'Public';
    const fwProfile = fw.profiles.find((p) => p.n === prof);
    if (fwProfile && fwProfile.e === 'False') continue;
    const label = `«${net.n || net.i}» (${catName[net.c] || 'общественная'})`;
    if (inbound.some((r) => r.a === 'Block' && r.k === 'app' && covers(r, prof))) blocked.push(label);
    else if (!inbound.some((r) => r.a === 'Allow' && covers(r, prof))) missing.push(label);
  }
  if (blocked.length) {
    return { level: 'fail', text: `Брандмауэр Windows блокирует SINVoice в сети ${blocked.join(', ')}. Так бывает, если в окне Windows нажали «Отмена» или не отметили этот тип сети.` };
  }
  const anyRule = fw.rules.some((r) => r.d === 'Inbound');
  if (missing.length && !anyRule) {
    return { level: 'warn', text: 'Разрешения в брандмауэре ещё нет. При запуске сервера Windows спросит доступ — отметьте и частные, и общественные сети. Или нажмите «Разрешить», чтобы сделать это сразу.' };
  }
  if (missing.length) {
    return { level: 'fail', text: `В брандмауэре нет разрешения для сети ${missing.join(', ')}: входящие подключения будут отброшены.` };
  }
  return { level: 'ok', text: 'Брандмауэр Windows пропускает подключения' };
}

/**
 * Разрешает входящие подключения в брандмауэре Windows (с запросом прав администратора):
 * убирает блокирующие правила программы и добавляет разрешающие для программы и порта во всех типах сетей.
 * @param {string} program Путь к exe
 * @param {number} port Порт
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
async function fixFirewall(program, port) {
  if (process.platform !== 'win32') return { ok: false, error: 'Только для Windows' };
  const inner = `
$ErrorActionPreference = 'Stop'
try {
  $prog = ${psQuote(program)}
  Get-NetFirewallApplicationFilter -Program $prog -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { [string]$_.Direction -eq 'Inbound' -and [string]$_.Action -eq 'Block' } | Remove-NetFirewallRule
  Get-NetFirewallRule -DisplayName ${psQuote(portRuleName(port))} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  Get-NetFirewallRule -DisplayName ${psQuote(PROGRAM_RULE)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName ${psQuote(portRuleName(port))} -Direction Inbound -Protocol TCP -LocalPort ${Number(port)} -Action Allow -Profile Any | Out-Null
  New-NetFirewallRule -DisplayName ${psQuote(PROGRAM_RULE)} -Direction Inbound -Program $prog -Action Allow -Profile Any | Out-Null
  exit 0
} catch { exit 2 }
`;
  const ps1 = path.join(os.tmpdir(), `sinvoice-firewall-${process.pid}-${crypto.randomBytes(4).toString('hex')}.ps1`);
  fs.writeFileSync(ps1, '\uFEFF' + inner, 'utf8');
  const outer = `
try {
  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${psQuote(`"${ps1}"`)}
  exit $p.ExitCode
} catch { exit 1223 }
`;
  const res = await powershell(outer, 120000);
  try { fs.unlinkSync(ps1); } catch (e) { /* уже удалён */ }
  if (res.code === 0) return { ok: true };
  if (res.code === 1223) return { ok: false, error: 'Запрос прав администратора отклонён' };
  return { ok: false, error: 'Не удалось изменить правила брандмауэра' };
}

/**
 * Полная проверка перед запуском сервера.
 * @param {{port:number, running:boolean, program:string, getPublicIp:() => Promise<string>, log:object}} opts
 *   running — сервер уже запущен на этом порту (проверка из окна хоста)
 * @returns {Promise<object>} Вердикты для локальной сети и интернета, пункты проверки, найденный роутер
 */
async function analyze(opts) {
  const { port, running, program } = opts;
  const nonce = crypto.randomBytes(8).toString('hex');
  const items = [];
  const add = (id, level, text, action) => items.push({ id, level, text, action: action || '' });

  const nets = interfaces();
  const portP = running ? Promise.resolve({ state: 'ours' }) : holdPort(port, nonce);
  const ipP = opts.getPublicIp().catch(() => '');
  const gwP = (async () => {
    const gw = await Gateway.find();
    if (!gw) return null;
    const [wan, mapping] = await Promise.all([
      gw.externalIp().catch(() => ''),
      gw.getMapping(port).catch(() => undefined),
    ]);
    return { gw, wan, mapping };
  })().catch(() => null);
  const fwP = process.platform === 'win32' ? readFirewall(program, port).catch(() => null) : Promise.resolve(undefined);

  const [held, publicIp, router, fwData] = await Promise.all([portP, ipP, gwP, fwP]);

  const direct = !!publicIp && nets.some((n) => n.address === publicIp);
  let reachable = false;
  if (publicIp && !direct && (held.state === 'free' || held.state === 'ours')) {
    reachable = await probe(publicIp, port, held.state === 'free' ? nonce : '');
  }
  if (held.server) await new Promise((r) => held.server.close(() => r()));

  let lan = 'ok';
  let net = 'unknown';
  const worse = (a, b) => {
    const rank = { ok: 0, unknown: 1, warn: 2, fail: 3 };
    return rank[b] > rank[a] ? b : a;
  };

  // Порт
  if (held.state === 'ours') add('port', 'ok', `Сервер уже работает на порту ${port}`);
  else if (held.state === 'free') add('port', 'ok', `Порт ${port} свободен`);
  else if (held.state === 'busy') add('port', 'fail', `Порт ${port} занят другой программой. Сервер не запустится — выберите другой порт в настройках.`);
  else if (held.state === 'denied') add('port', 'fail', `Windows не даёт занять порт ${port} — его часто резервируют Hyper-V или WSL. Выберите другой порт в настройках.`);
  else add('port', 'fail', `Не удалось занять порт ${port}`);
  if (held.state !== 'free' && held.state !== 'ours') { lan = 'fail'; net = 'fail'; }

  // Сеть
  const lanNets = nets.filter((n) => !n.vpn);
  const vpnNets = nets.filter((n) => n.vpn);
  if (!nets.length) {
    add('lan', 'fail', 'Нет подключения к сети');
    lan = 'fail';
    net = 'fail';
  } else if (lanNets.length) {
    add('lan', 'ok', `Адрес компьютера в сети: ${lanNets.map((n) => n.address).join(', ')}`);
  }
  for (const v of vpnNets) {
    add('vpn', 'info', `${v.vpn}: ${v.address}. Друзья из этой же VPN-сети подключаются по этому адресу — проброс порта не нужен.`);
  }

  // Внешний адрес
  if (publicIp) {
    add('public', 'ok', `Внешний IP: ${publicIp}`);
  } else {
    add('public', 'fail', 'Не удалось узнать внешний IP: нет интернета или сервисы определения адреса недоступны.');
    net = worse(net, 'fail');
  }

  // Роутер
  const mainIp = router ? router.gw.localIp : (lanNets.find((n) => isPrivate(n.address)) || lanNets[0] || {}).address || '';
  if (direct) {
    add('nat', 'ok', 'Компьютер подключён к интернету напрямую (белый IP) — проброс порта не нужен.');
  } else if (publicIp && router) {
    const { wan, mapping } = router;
    if (wan && (isPrivate(wan) || isCgnat(wan))) {
      add('nat', 'fail', `Провайдер выдал роутеру «серый» адрес ${wan}. Подключения из интернета до вас не дойдут даже с пробросом порта. Нужен белый IP у провайдера (обычно платная услуга) или общая VPN-сеть: Radmin VPN, ZeroTier, Tailscale.`);
      net = worse(net, 'fail');
    } else if (wan && wan !== publicIp) {
      add('nat', 'warn', `Адрес роутера (${wan}) не совпадает с адресом в интернете (${publicIp}). Похоже на двойной NAT или включённый VPN — подключения из интернета, скорее всего, не дойдут.`);
      net = worse(net, 'warn');
    } else if (wan) {
      add('nat', 'ok', 'У роутера белый адрес — из интернета до него можно достучаться');
    }
    if (mapping === undefined) {
      add('upnp', 'warn', 'Роутер не ответил на вопрос о пробросе порта.');
      net = worse(net, 'warn');
    } else if (mapping && mapping.client && mapping.client !== router.gw.localIp) {
      add('upnp', 'fail', `На роутере порт ${port} уже проброшен на другой компьютер (${mapping.client}). Выберите другой порт или уберите старый проброс в настройках роутера.`);
      net = worse(net, 'fail');
    } else if (mapping && mapping.port && mapping.port !== port) {
      add('upnp', 'fail', `Порт ${port} на роутере ведёт на порт ${mapping.port} этого компьютера, а сервер слушает ${port}.`, 'upnp-open');
      net = worse(net, 'fail');
    } else if (mapping) {
      add('upnp', 'ok', `Порт ${port} проброшен на этот компьютер (${router.gw.localIp})`);
    } else {
      add('upnp', 'warn', `Роутер не сообщает о пробросе порта ${port}. Если вы не настраивали проброс вручную, друзья из интернета не подключатся — откройте порт кнопкой.`, 'upnp-open');
      net = worse(net, 'warn');
    }
  } else if (publicIp) {
    add('upnp', 'warn', `Роутер не ответил по UPnP — проверить и открыть порт автоматически нельзя. Если компьютер за роутером, пробросьте в его настройках TCP-порт ${port} на адрес ${mainIp || 'этого компьютера'}.`);
    net = worse(net, 'warn');
  }

  // Брандмауэр
  let fwLevel = 'ok';
  if (fwData === null) {
    add('firewall', 'info', 'Не удалось проверить брандмауэр Windows');
  } else if (fwData) {
    const fw = judgeFirewall(fwData);
    fwLevel = fw.level;
    add('firewall', fw.level, fw.text, fw.level === 'ok' ? '' : 'firewall-fix');
    lan = worse(lan, fw.level);
    net = worse(net, fw.level);
  }

  // Проверка через внешний адрес
  if (publicIp && !direct && (held.state === 'free' || held.state === 'ours')) {
    if (reachable) {
      add('probe', 'ok', 'Подключение через внешний адрес прошло: порт открыт снаружи.');
    } else {
      add('probe', 'info', 'Подключиться к себе через внешний адрес не вышло. Это не всегда значит, что порт закрыт: многие роутеры не пропускают такие подключения изнутри сети. Окончательно проверит друг.');
    }
  }

  if (reachable) {
    for (const item of items) if (item.id === 'upnp' && item.level === 'warn') { item.level = 'info'; item.action = ''; }
  }
  if (net !== 'fail') {
    if (reachable && fwLevel !== 'fail') net = 'ok';
    else if (direct && publicIp && fwLevel === 'ok') net = 'ok';
    else if (net === 'unknown' && router && router.mapping) net = 'ok';
  }

  const lanText = { ok: 'В локальной сети подключиться смогут', warn: 'В локальной сети — возможно, помешает брандмауэр', fail: 'В локальной сети подключиться не смогут' };
  const netText = {
    ok: 'Из интернета подключиться смогут',
    warn: 'Из интернета — скорее всего, нет',
    fail: 'Из интернета подключиться не смогут',
    unknown: 'Из интернета — проверить не удалось',
  };
  const addresses = [];
  if (publicIp) addresses.push({ label: 'Для друзей из интернета', ip: publicIp });
  for (const n of lanNets) if (n.address !== publicIp) addresses.push({ label: 'В локальной сети', ip: n.address });
  for (const v of vpnNets) addresses.push({ label: v.vpn, ip: v.address });

  return {
    lan: { level: lan, text: lanText[lan] },
    internet: { level: net, text: netText[net] },
    items,
    addresses,
    canUpnp: !!router && !direct,
  };
}

module.exports = { analyze, fixFirewall, isPublic };
