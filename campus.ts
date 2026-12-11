import { DomUtils, parseDocument } from 'htmlparser2';
import { CookieJar } from 'tough-cookie';
import { randomUUID } from 'node:crypto';

export const SELECTION = 'https://zhjwxk.cic.tsinghua.edu.cn';
const SELECTION_SERVICE = '/xkBks.vxkBksXkbBs.do';
const VPN = 'https://webvpn.tsinghua.edu.cn';
const ID = 'https://id.tsinghua.edu.cn';
const LOGIN = `${ID}/do/off/ui/auth/login/check`;
const OTP = `${ID}/b/doubleAuth/login`;
const OAUTH = 'https://oauth.tsinghua.edu.cn';
const ORIGINS = new Set([SELECTION, VPN, ID, OAUTH]);
// Public WebVPN encoding of zhjwxk.cic.tsinghua.edu.cn. Its upstream uses HTTP.
const selectionMount = '77726476706e69737468656265737421eaff4b8b3f3b2653770bc7b88b5c2d320506b1aec738590a49ba';
const vpnSelection = `${VPN}/http/${selectionMount}`;
const vpnSelectionHttps = `${VPN}/https/${selectionMount}`;
const LOGIN_WINDOW = 10 * 60_000;
export const SESSION_WINDOW = 8 * 60 * 60_000;

type Fetch = typeof fetch;
type Method = 'wechat' | 'mobile' | 'totp';
const keyNode = (html: string) => DomUtils.findOne(el => el.attribs.id === 'sm2publicKey', parseDocument(html).children);

type Step = 'locked' | 'password' | 'verify' | 'ready';

export class HttpError extends Error {
  readonly status: number;
  readonly retryAfter?: string;
  constructor(status: number, message: string, retryAfter?: string) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function newSession(userId: string) {
  return {
    id: randomUUID(), userId, jar: new CookieJar(), expires: Date.now() + LOGIN_WINDOW,
    stage: 'vpn' as 'vpn' | 'selection', step: 'locked' as Step, finger: randomUUID(),
    challenge: null as { id: string; publicKey: string } | null,
    methods: [] as Method[], base: SELECTION, semester: '', authBusy: false, lastCodeAt: 0,
    pending: 0, nextRequestAt: 0, blockedUntil: 0,
  };
}
export type Session = ReturnType<typeof newSession>;

function campusURL(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (url.protocol === 'http:') url.protocol = 'https:';
  if (!ORIGINS.has(url.origin) || url.username || url.password) {
    throw new HttpError(502, '认证地址不在已知校园服务范围内。');
  }
  if (url.origin === VPN && url.pathname.startsWith(`/https/${selectionMount}/`)) {
    url.pathname = '/http/' + url.pathname.slice('/https/'.length);
  }
  return url;
}

function selectionBase(url: URL) {
  if (url.origin === SELECTION) return SELECTION;
  if (url.href.startsWith(vpnSelection + '/') || url.href.startsWith(vpnSelectionHttps + '/')) return vpnSelection;
  return null;
}

function selectionAuthPage(html: string) {
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  return /accessDenied|用户登[录陆]超时|id=['"]sm2publicKey['"]|<title[^>]*>[^<]*电子身份服务系统/i.test(markup);
}

function selectionHome(html: string) {
  return !selectionAuthPage(html) && /[?&]p_xnxq=|name=['"]p_xnxq['"]|(?:href|src|action)=['"][^'"]*xkBks\.|xk\/top\.html/i.test(html);
}

function selectionSemester(source: string) {
  const values = [...source.matchAll(/\b(\d{4})-(\d{4})-([123])\b/g)];
  return values.filter(match => Number(match[2]) === Number(match[1]) + 1).map(match => match[0]).sort().at(-1) ?? '';
}

function retryDelay(value: string | null) {
  if (!value) return 30_000;
  if (/^\d+$/.test(value)) return Math.max(1000, Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(1000, date - Date.now()) : 30_000;
}

export function createCampus(fetchUpstream: Fetch = fetch) {
  let inFlight = 0;
  let pausedUntil = 0;

  async function request(session: Session, input: string, init: RequestInit = {}) {
    const target = campusURL(input);
    const now = Date.now();
    const wait = Math.max(pausedUntil, session.blockedUntil) - now;
    if (wait > 0) throw new HttpError(429, '上游要求暂缓，请稍后再试。', String(Math.ceil(wait / 1000)));
    if (inFlight >= 12 || session.pending >= 5) throw new HttpError(503, '当前校园请求繁忙，请稍后再试。', '2');
    inFlight++;
    session.pending++;
    try {
      // Keep a modest burst budget per session. All redirects are checked before sending cookies.
      const start = Math.max(now, session.nextRequestAt);
      session.nextRequestAt = start + 85;
      if (start > now) await new Promise(resolve => setTimeout(resolve, start - now));
      if (Date.now() < Math.max(pausedUntil, session.blockedUntil)) {
        throw new HttpError(429, '上游要求暂缓，请稍后再试。', String(Math.ceil((Math.max(pausedUntil, session.blockedUntil) - Date.now()) / 1000)));
      }
      const headers = new Headers(init.headers);
      const cookie = session.jar.getCookieStringSync(target.href);
      if (cookie) headers.set('Cookie', cookie);
      headers.set('Accept-Language', 'zh-CN,zh;q=0.9');
      const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
      const response = await fetchUpstream(target, { ...init, headers, redirect: 'manual', signal });
      for (const entry of response.headers.getSetCookie()) {
        session.jar.setCookieSync(entry, target.href, { ignoreError: true });
      }
      if (response.status === 429) {
        pausedUntil = session.blockedUntil = Date.now() + retryDelay(response.headers.get('retry-after'));
        await response.body?.cancel();
        throw new HttpError(429, '校园服务限制了请求频率。', String(Math.ceil((pausedUntil - Date.now()) / 1000)));
      }
      const redirect = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null;
      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      if (redirect) {
        await response.body?.cancel();
        return { status: response.status, url: target.href, redirect: campusURL(redirect, target.href).href, contentType, body: Buffer.alloc(0) };
      }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) throw new HttpError(502, '校园服务响应超出读取范围。');
        parts.push(Buffer.from(chunk));
      }
      return { status: response.status, url: target.href, redirect, contentType, body: Buffer.concat(parts, size) };
    } finally {
      inFlight--;
      session.pending--;
    }
  }

  type Reply = Awaited<ReturnType<typeof request>>;
  function text(reply: Reply) {
    if (reply.status !== 200) throw new HttpError(502, `校园认证服务返回 HTTP ${reply.status}。`);
    const utf8 = reply.body.toString('utf8');
    return /charset\s*[="']*\s*(?:gbk|gb2312|gb18030)/i.test(`${reply.contentType}\n${utf8.slice(0, 2048)}`)
      ? new TextDecoder('gb18030').decode(reply.body) : utf8;
  }
  const post = (session: Session, url: string, fields: Record<string, string>) => request(session, url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
  });
  async function selectionRequest(session: Session, base: string, route: string, init: RequestInit = {}) {
    const original = new URL(base + route);
    const headers = new Headers(init.headers);
    headers.set('Referer', original.origin + original.pathname);
    let reply = await request(session, original.href, { ...init, headers });
    if (init.method && init.method !== 'GET') return reply;
    for (let n = 0; n < 4 && reply.redirect; n++) {
      const next = new URL(reply.redirect);
      if (next.origin !== original.origin || next.pathname !== original.pathname
        || next.searchParams.getAll('m').length > 1 || next.searchParams.get('m') !== original.searchParams.get('m')) break;
      reply = await request(session, next.href, { ...init, headers });
    }
    return reply;
  }
  async function follow(session: Session, url: string) {
    for (let hops = 0; hops < 12; hops++) {
      const reply = await request(session, url);
      if (!reply.redirect) return reply;
      url = reply.redirect;
    }
    throw new HttpError(502, '校园认证的跳转次数过多。');
  }
  function challenge(session: Session, html: string) {
    const node = keyNode(html);
    const key = node ? DomUtils.textContent(node).trim() : '';
    if (!/^(?:04)?[0-9a-f]{128}$/i.test(key)) throw new HttpError(502, '校园认证未返回有效公钥，请确认登录入口可访问。');
    session.challenge = { id: randomUUID(), publicKey: key };
    session.step = 'password';
  }
  async function start(session: Session) {
    try {
      await enterSelection(session, `${SELECTION}/xklogin.do`);
      return;
    } catch (error) {
      if (error instanceof HttpError && error.retryAfter) throw error;
      // A partial direct login can leave a pending CAS request. Start WebVPN with a fresh jar.
      session.jar = new CookieJar();
      session.stage = 'vpn';
    }
    const response = await follow(session, `${VPN}/login?oauth_login=true`);
    challenge(session, text(response));
  }
  async function requestMethods(session: Session) {
    const response = JSON.parse(text(await post(session, OTP, { action: 'FIND_APPROACHES' })));
    if (!response.object) throw new HttpError(502, '未能读取校园二次认证方式。');
    session.methods = [];
    if (response.object.hasWeChatBool) session.methods.push('wechat');
    if (response.object.phone) session.methods.push('mobile');
    if (response.object.hasTotp) session.methods.push('totp');
    if (!session.methods.length) throw new HttpError(401, '账号当前没有可用的二次认证方式。');
    session.lastCodeAt = 0;
    session.step = 'verify';
  }
  async function acceptSelection(session: Session, reply: Reply, html: string) {
    const base = selectionBase(campusURL(reply.url));
    if (!base || !selectionHome(html)) return false;
    const main = await selectionRequest(session, base, SELECTION_SERVICE + '?m=main');
    if (main.status !== 200) throw new HttpError(401, '选课主页仍要求登录，教务会话未建立。');
    const home = text(main);
    if (!selectionHome(home)) {
      throw new HttpError(401, '选课主页仍要求登录，教务会话未建立。');
    }
    const semester = selectionSemester(`${main.url}\n${home}\n${reply.url}\n${html}`);
    if (semester) {
      const courses = await selectionRequest(session, base, SELECTION_SERVICE + '?m=xkqkSearch&p_xnxq=' + semester);
      if (courses.status !== 200 || !courses.body.length || selectionAuthPage(text(courses))) {
        throw new HttpError(401, '已选课程接口仍要求登录，教务会话未建立。');
      }
    }
    session.base = base;
    session.semester = semester;
    session.step = 'ready';
    session.expires = Date.now() + SESSION_WINDOW;
    session.methods = [];
    return true;
  }
  function callbackTarget(session: Session, reply: Reply, html: string, successPage: boolean) {
    const nodes = parseDocument(html).children;
    const targets = DomUtils.findAll(el => el.name === 'a' && Boolean(el.attribs.href), nodes).map(el => el.attribs.href);
    const refresh = DomUtils.findOne(el => el.name === 'meta' && el.attribs['http-equiv']?.toLowerCase() === 'refresh', nodes);
    const refreshUrl = /;\s*url\s*=\s*['"]?([^'"]+)/i.exec(refresh?.attribs.content ?? '')?.[1];
    const scriptUrl = /(?:\blocation(?:\.href)?\s*=|\blocation\.replace\s*\()\s*['"]([^'"]+)/.exec(html)?.[1];
    if (refreshUrl) targets.push(refreshUrl);
    if (scriptUrl) targets.push(scriptUrl.replaceAll('&amp;', '&'));
    const callbacks: URL[] = [];
    for (const target of targets) {
      try {
        const url = campusURL(target, reply.url);
        if (successPage || url.searchParams.has('ticket')) callbacks.push(url);
      } catch { /* Skip unrelated links on identity pages. */ }
    }
    const selection = callbacks.find(url => selectionBase(url));
    if (session.stage === 'selection' || selection) return selection;
    return callbacks.find(url => (url.origin === VPN || url.origin === OAUTH) && /ticket|callback/i.test(url.href))
      ?? callbacks.find(url => url.origin === VPN || url.origin === OAUTH);
  }
  async function enterSelection(session: Session, entry: string) {
    const reply = await follow(session, entry);
    const html = text(reply);
    session.stage = 'selection';
    if (await acceptSelection(session, reply, html)) return;
    if (keyNode(html)) { challenge(session, html); return; }
    throw new HttpError(502, '教务未返回可用的登录页面。');
  }
  async function finishLogin(session: Session, reply: Reply, verified = false) {
    const html = text(reply);
    if (await acceptSelection(session, reply, html)) return;
    const successPage = /登录成功|正在重定向|login (?:was )?successful/i.test(html);
    if (!successPage && !verified && /二次认证|doubleAuth|双因素/i.test(html)) {
      await requestMethods(session);
      return;
    }
    const finalUrl = campusURL(reply.url);
    const atVpnPortal = finalUrl.origin === VPN && /WebVPN|资源站点/i.test(html);
    const callback = successPage || verified ? callbackTarget(session, reply, html, successPage) : undefined;
    if (!successPage && !atVpnPortal && !callback) {
      if (verified) throw new HttpError(502, '身份认证未返回可用的教务回跳地址，请重新登录。');
      throw new HttpError(401, '统一身份认证未通过，请核对账号、密码或官方提示。');
    }
    if (callback) {
      const landing = await follow(session, callback.href);
      if (await acceptSelection(session, landing, text(landing))) return;
    }
    if (session.stage === 'selection') {
      throw new HttpError(502, '清华身份已验证，但选课回跳未建立会话。');
    }
    try {
      await enterSelection(session, `${SELECTION}/xklogin.do`);
    } catch (error) {
      if (error instanceof HttpError && error.status === 429) throw error;
      await enterSelection(session, `${vpnSelection}/xklogin.do`);
    }
  }
  async function submitPassword(session: Session, id: string, ciphertext: string) {
    if (session.step !== 'password' || id !== session.challenge?.id) throw new HttpError(409, '该认证步骤已经失效，请重新登录。');
    if (!/^04[0-9a-f]{192,2048}$/i.test(ciphertext) || ciphertext.length % 2) throw new HttpError(400, '密码密文格式不正确。');
    session.challenge = null;
    session.step = 'locked';
    const fields = { i_user: session.userId, i_pass: ciphertext, fingerPrint: session.finger, fingerGenPrint: '', fingerGenPrint3: '', i_captcha: '' };
    const reply = await post(session, LOGIN, fields);
    await finishLogin(session, reply.redirect ? await follow(session, reply.redirect) : reply);
  }
  function verifyMethod(session: Session, value: unknown): Method {
    if (session.step !== 'verify' || typeof value !== 'string' || !session.methods.includes(value as Method)) {
      throw new HttpError(409, '请先选择有效的二次认证方式。');
    }
    return value as Method;
  }
  async function sendCode(session: Session, value: unknown) {
    const method = verifyMethod(session, value);
    if (method === 'totp') return;
    if (Date.now() - session.lastCodeAt < 60_000) throw new HttpError(429, '请等待一分钟后再发送验证码。', '60');
    session.lastCodeAt = Date.now();
    const result = JSON.parse(text(await post(session, OTP, { action: 'SEND_CODE', type: method })));
    if (result.result !== 'success') throw new HttpError(502, '校园服务未能发送验证码。');
  }
  async function verifyCode(session: Session, method: unknown, code: string) {
    const chosen = verifyMethod(session, method);
    const result = JSON.parse(text(await post(session, OTP, { action: chosen === 'totp' ? 'VERITY_TOTP_CODE' : 'VERITY_CODE', vericode: code })));
    if (result.result !== 'success') throw new HttpError(401, '验证码未通过，请核对后再试。');
    session.step = 'locked';
    try {
      if (typeof result.object?.redirectUrl !== 'string' || !result.object.redirectUrl.trim()) {
        throw new HttpError(502, '统一身份认证未提供回跳地址。');
      }
      await finishLogin(session, await follow(session, campusURL(result.object.redirectUrl, ID).href), true);
    } catch (error) {
      if (error instanceof HttpError && error.retryAfter) {
        throw new HttpError(error.status, `验证码已通过。下一步：${error.message}`, error.retryAfter);
      }
      throw new HttpError(502, `验证码已通过。${error instanceof HttpError ? error.message : '连接选课系统时断开，请重试。'}`);
    }
  }
  return { start, submitPassword, sendCode, verifyCode, request, selectionRequest };
}
