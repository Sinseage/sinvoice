/**
 * SINVoice — UPnP IGD: поиск роутера в локальной сети, его внешний адрес, проброс TCP-порта.
 *
 * Обращается только к адресам локальной сети (частные диапазоны IPv4); ответы ограничены по размеру и времени.
 *
 * @author Дмитрий Собенин (Sinseage)
 */
'use strict';

const dgram = require('dgram');
const http = require('http');
const os = require('os');

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const SEARCH_TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];
const SERVICE_RE = /urn:schemas-upnp-org:service:WAN(IP|PPP)Connection:\d/;
const MAX_BODY = 256 * 1024;
const DESCRIPTION = 'SINVoice';

/**
 * Разбирает IPv4 в число.
 * @param {string} ip Адрес
 * @returns {number} Число или -1
 */
function ipToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  if (!m) return -1;
  const p = m.slice(1).map(Number);
  if (p.some((n) => n > 255)) return -1;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

/**
 * Попадает ли адрес в подсеть.
 * @param {string} ip Адрес
 * @param {string} net Сеть
 * @param {number} bits Длина префикса
 * @returns {boolean}
 */
function inNet(ip, net, bits) {
  const a = ipToInt(ip);
  const b = ipToInt(net);
  if (a < 0 || b < 0) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/**
 * Частный адрес IPv4 (RFC 1918).
 * @param {string} ip Адрес
 * @returns {boolean}
 */
function isPrivate(ip) {
  return inNet(ip, '10.0.0.0', 8) || inNet(ip, '172.16.0.0', 12) || inNet(ip, '192.168.0.0', 16);
}

/**
 * Адрес провайдерского NAT (CGNAT, RFC 6598).
 * @param {string} ip Адрес
 * @returns {boolean}
 */
function isCgnat(ip) {
  return inNet(ip, '100.64.0.0', 10);
}

/**
 * Белый (публичный) адрес IPv4.
 * @param {string} ip Адрес
 * @returns {boolean}
 */
function isPublic(ip) {
  if (ipToInt(ip) < 0) return false;
  const reserved = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]];
  return !reserved.some(([n, b]) => inNet(ip, n, b));
}

/**
 * HTTP-запрос к устройству локальной сети.
 * @param {string} url Адрес (только http и частный IPv4)
 * @param {{method?:string, headers?:object, body?:string, timeout?:number}} [opts] Параметры
 * @returns {Promise<{status:number, body:string}>}
 */
function lanRequest(url, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('неверный адрес')); return; }
    if (u.protocol !== 'http:' || !isPrivate(u.hostname)) { reject(new Error('адрес не из локальной сети')); return; }
    const body = opts.body ? Buffer.from(opts.body, 'utf8') : null;
    const req = http.request({
      host: u.hostname,
      port: u.port || 80,
      path: `${u.pathname}${u.search}`,
      method: opts.method || 'GET',
      headers: { ...(opts.headers || {}), ...(body ? { 'Content-Length': body.length } : {}) },
      agent: false,
      timeout: opts.timeout || 3000,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { req.destroy(new Error('слишком длинный ответ')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('нет ответа')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Значение XML-тега (первое вхождение, без учёта префикса пространства имён).
 * @param {string} xml Текст
 * @param {string} tag Имя тега
 * @returns {string}
 */
function xmlValue(xml, tag) {
  const m = new RegExp(`<(?:\\w+:)?${tag}[^>]*>([^<]*)</(?:\\w+:)?${tag}>`, 'i').exec(xml);
  return m ? m[1].trim() : '';
}

/**
 * Локальные IPv4-адреса из частных сетей.
 * @returns {string[]}
 */
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) out.push(a.address);
    }
  }
  return out;
}

/**
 * Ищет роутеры по SSDP со всех локальных адресов.
 * @param {number} timeout Сколько ждать ответов, мс
 * @returns {Promise<{location:string, localIp:string}[]>}
 */
function discover(timeout) {
  return new Promise((resolve) => {
    const found = new Map();
    const sockets = [];
    for (const localIp of lanAddresses()) {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(sock);
      sock.on('error', () => { try { sock.close(); } catch (e) { /* уже закрыт */ } });
      sock.on('message', (msg, rinfo) => {
        const text = msg.toString('utf8', 0, Math.min(msg.length, 4096));
        const m = /^location:\s*(\S+)/im.exec(text);
        if (!m || !isPrivate(rinfo.address)) return;
        let loc;
        try { loc = new URL(m[1]); } catch (e) { return; }
        if (loc.protocol !== 'http:' || !isPrivate(loc.hostname)) return;
        if (!found.has(loc.href)) found.set(loc.href, { location: loc.href, localIp });
      });
      sock.bind({ address: localIp, port: 0 }, () => {
        for (const st of SEARCH_TARGETS) {
          const req = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
          sock.send(req, SSDP_PORT, SSDP_ADDR, () => {});
        }
      });
    }
    setTimeout(() => {
      for (const s of sockets) { try { s.close(); } catch (e) { /* уже закрыт */ } }
      resolve([...found.values()]);
    }, timeout);
  });
}

/**
 * Ошибка SOAP с кодом UPnP.
 */
class UpnpError extends Error {
  /**
   * @param {string} message Текст
   * @param {number} code Код ошибки UPnP
   */
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

class Gateway {
  /**
   * @param {{controlUrl:string, service:string, localIp:string}} opts Служба WAN роутера и наш адрес в его сети
   */
  constructor(opts) {
    this.controlUrl = opts.controlUrl;
    this.service = opts.service;
    this.localIp = opts.localIp;
  }

  /**
   * Находит роутер с UPnP в локальной сети.
   * @param {number} [timeout] Время поиска, мс
   * @returns {Promise<Gateway|null>}
   */
  static async find(timeout = 2500) {
    const devices = await discover(timeout);
    let fallback = null;
    for (const dev of devices) {
      let desc;
      try { desc = await lanRequest(dev.location); } catch (e) { continue; }
      if (desc.status !== 200) continue;
      const base = xmlValue(desc.body, 'URLBase') || dev.location;
      const services = desc.body.match(/<service>[\s\S]*?<\/service>/gi) || [];
      for (const block of services) {
        const service = xmlValue(block, 'serviceType');
        if (!SERVICE_RE.test(service)) continue;
        let controlUrl;
        try { controlUrl = new URL(xmlValue(block, 'controlURL'), base).href; } catch (e) { continue; }
        const gw = new Gateway({ controlUrl, service, localIp: dev.localIp });
        let ip = '';
        try { ip = await gw.externalIp(); } catch (e) { ip = ''; }
        if (ip) return gw;
        if (!fallback) fallback = gw;
      }
    }
    return fallback;
  }

  /**
   * Вызов действия службы WAN.
   * @param {string} action Действие
   * @param {[string, string|number][]} args Аргументы по порядку
   * @returns {Promise<string>} Тело ответа
   */
  async call(action, args) {
    const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const inner = args.map(([k, v]) => `<${k}>${esc(v)}</${k}>`).join('');
    const body = '<?xml version="1.0"?>'
      + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
      + `<s:Body><u:${action} xmlns:u="${this.service}">${inner}</u:${action}></s:Body></s:Envelope>`;
    const res = await lanRequest(this.controlUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${this.service}#${action}"` },
      body,
    });
    if (res.status !== 200) {
      const code = Number(xmlValue(res.body, 'errorCode')) || res.status;
      throw new UpnpError(xmlValue(res.body, 'errorDescription') || `код ${code}`, code);
    }
    return res.body;
  }

  /**
   * Внешний адрес роутера (тот, что ему выдал провайдер).
   * @returns {Promise<string>}
   */
  async externalIp() {
    const body = await this.call('GetExternalIPAddress', []);
    const ip = xmlValue(body, 'NewExternalIPAddress');
    return ipToInt(ip) >= 0 ? ip : '';
  }

  /**
   * Проброс TCP-порта, если он есть.
   * @param {number} port Внешний порт
   * @returns {Promise<{client:string, port:number, enabled:boolean, description:string}|null>}
   */
  async getMapping(port) {
    try {
      const body = await this.call('GetSpecificPortMappingEntry', [['NewRemoteHost', ''], ['NewExternalPort', port], ['NewProtocol', 'TCP']]);
      return {
        client: xmlValue(body, 'NewInternalClient'),
        port: Number(xmlValue(body, 'NewInternalPort')) || 0,
        enabled: xmlValue(body, 'NewEnabled') !== '0',
        description: xmlValue(body, 'NewPortMappingDescription'),
      };
    } catch (err) {
      if (err instanceof UpnpError && (err.code === 714 || err.code === 402 || err.code === 500)) return null;
      throw err;
    }
  }

  /**
   * Пробрасывает TCP-порт на этот компьютер.
   * @param {number} port Порт (внешний и внутренний одинаковые)
   * @returns {Promise<void>}
   */
  async addMapping(port) {
    const args = (lease) => [['NewRemoteHost', ''], ['NewExternalPort', port], ['NewProtocol', 'TCP'], ['NewInternalPort', port],
      ['NewInternalClient', this.localIp], ['NewEnabled', 1], ['NewPortMappingDescription', DESCRIPTION], ['NewLeaseDuration', lease]];
    try {
      await this.call('AddPortMapping', args(0));
    } catch (err) {
      if (err instanceof UpnpError && err.code === 718) throw err;
      await this.call('AddPortMapping', args(86400));
    }
  }

  /**
   * Убирает проброс TCP-порта.
   * @param {number} port Порт
   * @returns {Promise<void>}
   */
  async deleteMapping(port) {
    await this.call('DeletePortMapping', [['NewRemoteHost', ''], ['NewExternalPort', port], ['NewProtocol', 'TCP']]);
  }
}

module.exports = { Gateway, UpnpError, isPrivate, isCgnat, isPublic, inNet };
