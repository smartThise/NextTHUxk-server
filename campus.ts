import { DomUtils, parseDocument } from 'htmlparser2';
import { CookieJar } from 'tough-cookie';
import { randomUUID } from 'node:crypto';

export const SELECTION = 'https://zhjwxk.cic.tsinghua.edu.cn';
const VPN = 'https://webvpn.tsinghua.edu.cn';
const ID = 'https://id.tsinghua.edu.cn';
const LOGIN = `${ID}/do/off/ui/auth/login/check`;
const OTP = `${ID}/b/doubleAuth/login`;
const ORIGINS = new Set([SELECTION, VPN, ID, 'https://oauth.tsinghua.edu.cn']);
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
    methods: [] as Method[], base: SELECTION, authBusy: false, lastCodeAt: 0,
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
  return url;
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
  function recognizeSelection(session: Session, reply: Reply, html: string) {
    if (!/[?&]p_xnxq=|name=['"]p_xnxq['"]|(?:href|src|action)=['"][^'"]*xkBks\./i.test(html)
      || /accessDenied|用户登陆超时|电子身份服务系统/i.test(html)) {
      throw new HttpError(502, '尚未确认教务会话，请从官方入口检查是否可登录。');
    }
    const final = campusURL(reply.url);
    const prefix = final.pathname.match(/^\/(?:http|https)\/[0-9a-f]{32,}(?=\/|$)/i)?.[0];
    if (final.origin === SELECTION) session.base = SELECTION;
    else if (final.origin === VPN && prefix) session.base = VPN + prefix;
    else throw new HttpError(502, '认证没有返回选课系统。');
    session.step = 'ready';
    session.expires = Date.now() + SESSION_WINDOW;
    session.methods = [];
  }
  async function finishLogin(session: Session, reply: Reply) {
    const html = text(reply);
    if (/二次认证|doubleAuth/i.test(html) && !html.includes('登录成功')) {
      await requestMethods(session);
      return;
    }
    if (!html.includes('登录成功') && !/login (?:was )?successful/i.test(html)) {
      throw new HttpError(401, '统一身份认证未通过，请核对账号、密码或官方提示。');
    }
    const link = DomUtils.findOne(el => el.name === 'a' && Boolean(el.attribs.href), parseDocument(html).children)?.attribs.href;
    if (!link) throw new HttpError(502, '统一身份认证未提供回跳地址。');
    const landing = await follow(session, campusURL(link, reply.url).href);
    const enter = session.stage === 'vpn' ? await follow(session, `${SELECTION}/xklogin.do`) : landing;
    const page = text(enter);
    session.stage = 'selection';
    if (keyNode(page)) challenge(session, page);
    else recognizeSelection(session, enter, page);
  }
  async function submitPassword(session: Session, id: string, ciphertext: string) {
    if (session.step !== 'password' || id !== session.challenge?.id) throw new HttpError(409, '该认证步骤已经失效，请重新登录。');
    if (!/^04[0-9a-f]{192,2048}$/i.test(ciphertext) || ciphertext.length % 2) throw new HttpError(400, '密码密文格式不正确。');
    session.challenge = null;
    session.step = 'locked';
    const fields = { i_user: session.userId, i_pass: ciphertext, fingerPrint: session.finger, fingerGenPrint: '', i_captcha: '' };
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
    if (typeof result.object?.redirectUrl !== 'string') throw new HttpError(502, '统一身份认证未提供验证后的回跳地址。');
    session.step = 'locked';
    await finishLogin(session, await follow(session, campusURL(result.object.redirectUrl, ID).href));
  }
  return { start, submitPassword, sendCode, verifyCode, request };
}
