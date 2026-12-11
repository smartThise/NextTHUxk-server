import { DomUtils, parseDocument } from 'htmlparser2';
import { CookieJar } from 'tough-cookie';
import { randomUUID } from 'node:crypto';

export const SELECTION = 'https://zhjwxk.cic.tsinghua.edu.cn';
const SELECTION_SERVICE = '/xkBks.vxkBksXkbBs.do';
const VPN = 'https://webvpn.tsinghua.edu.cn';
const ID = 'https://id.tsinghua.edu.cn';
const LOGIN = `${ID}/do/off/ui/auth/login/check`;
const ID_CONFIRM_PATH = '/do/off/ui/auth/login/checkSingle';
const ID_SAVE_FINGER_PATH = '/b/doubleAuth/personal/saveFinger';
const DEVICE_NAME = 'NextTHUxk 网页';
const SELECTION_ID_FORM = `${ID}/do/off/ui/auth/login/form/8172c6fdda6516b4d31be37189ecf88b/1`;
const VPN_LOGIN = `${VPN}/login?oauth_login=true`;
const OAUTH = 'https://oauth.tsinghua.edu.cn';
const ORIGINS = new Set([SELECTION, VPN, ID, OAUTH]);
// Public WebVPN encoding of zhjwxk.cic.tsinghua.edu.cn. Its upstream uses HTTP.
const selectionMount = '77726476706e69737468656265737421eaff4b8b3f3b2653770bc7b88b5c2d320506b1aec738590a49ba';
const vpnSelection = `${VPN}/http/${selectionMount}`;
const identityMount = '77726476706e69737468656265737421f9f30f8834396657761d88e29d51367bcfe7';
const vpnIdentity = `${VPN}/https/${identityMount}`;
const LOGIN_WINDOW = 10 * 60_000;
export const SESSION_WINDOW = 8 * 60 * 60_000;

type Fetch = typeof fetch;
type Method = 'wechat' | 'mobile' | 'totp';
type LoginRoute = 'direct' | 'webvpn' | 'unified';
type AuthForm = { action: string; referer: string; fields: Record<string, string> };
type DoubleAuthResult = { result?: string; msg?: string; object?: unknown };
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

export function newSession(userId: string, route: LoginRoute = 'direct', trustDevice = false, deviceId?: string) {
  return {
    id: randomUUID(), userId, jar: new CookieJar(), expires: Date.now() + LOGIN_WINDOW,
    stage: 'vpn' as 'vpn' | 'selection', step: 'locked' as Step, finger: deviceId || randomUUID().replaceAll('-', ''),
    route, trustDevice, trustAttempted: false, trustedFinger: '', verifiedCode: false,
    challenge: null as { id: string; publicKey: string } | null,
    authForm: null as AuthForm | null, otpReferer: '',
    selectionRecovery: false, directTicketRecoveryTried: false,
    methods: [] as Method[], base: SELECTION, semester: '', authBusy: false, lastCodeAt: 0,
    pending: 0, nextRequestAt: 0, blockedUntil: 0,
  };
}
export type Session = ReturnType<typeof newSession>;

export function canReconnectSelection(session?: Session): boolean {
  if (!session || session.stage !== 'selection' || session.step !== 'locked') return false;
  // One upgrade attempt for sessions created before the direct ticket retry was available.
  if (session.directTicketRecoveryTried === undefined && session.base === SELECTION && session.otpReferer) return true;
  return session.selectionRecovery ?? Boolean(session.otpReferer);
}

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
  if (url.href.startsWith(vpnSelection + '/')) return vpnSelection;
  return null;
}

function identityBase(url: URL) {
  if (url.origin === ID) return ID;
  if (url.href.startsWith(vpnIdentity + '/')) return vpnIdentity;
  return null;
}

function selectionURL(session: Session, url: URL) {
  return session.base === vpnSelection && url.origin === SELECTION
    ? new URL(vpnSelection + url.pathname + url.search) : url;
}

function identityURL(value: string, base: string, referer: string) {
  const url = campusURL(value, value.startsWith('/') && !value.startsWith('//') ? ID : referer);
  return base === vpnIdentity && url.origin === ID ? new URL(base + url.pathname + url.search) : url;
}

function selectionCallbackBase(url: URL) {
  const direct = selectionBase(url);
  if (direct) return direct;
  if (url.origin !== ID && url.origin !== OAUTH && url.origin !== VPN) return null;
  for (const field of ['service', 'redirect_uri', 'redirectUrl', 'returnUrl', 'target', 'url']) {
    const target = url.searchParams.get(field);
    if (!target) continue;
    try {
      const application = selectionBase(campusURL(target));
      if (application) return application;
    } catch { /* The callback must explicitly name a known selection application. */ }
  }
  return null;
}

function selectionAuthPage(html: string) {
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  return /accessDenied|用户登[录陆]超时|访问内容不存在|id=['"]sm2publicKey['"]|<title[^>]*>[^<]*(?:电子身份服务系统|WebVPN)|\/auth\/login\/checkSingle/i.test(markup);
}

function selectionHome(html: string) {
  return !selectionAuthPage(html) && /[?&]p_xnxq=|name=['"]p_xnxq['"]|(?:href|src|action)=['"][^'"]*xkBks\.|xk\/top\.html/i.test(html);
}

function selectionSemester(source: string) {
  const values = [...source.matchAll(/\b(\d{4})-(\d{4})-([123])\b/g)];
  return values.filter(match => Number(match[2]) === Number(match[1]) + 1).map(match => match[0]).sort().at(-1) ?? '';
}

function currentSemester(now = new Date(Date.now() + 8 * 60 * 60_000)) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  if (month >= 8) return `${year}-${year + 1}-1`;
  return `${year - 1}-${year}-${month === 1 ? 1 : 2}`;
}

function isSelectedCourses(html: string) {
  if (selectionAuthPage(html)) return false;
  const nodes = parseDocument(html).children;
  const selectedRow = DomUtils.findOne(el => el.name === 'input' && el.attribs.name?.toLowerCase() === 'p_del_id'
    && /^\d{4}-\d{4}-[123];[A-Za-z0-9]+;\d+;?$/i.test(el.attribs.value ?? ''), nodes);
  if (selectedRow) return true;
  return DomUtils.findAll(el => el.name === 'tr', nodes).some(row => {
    const labels = row.children.filter(child => child.type === 'tag' && (child.name === 'th' || child.name === 'td'))
      .map(cell => DomUtils.textContent(cell).replace(/\s+/g, ''));
    return labels.some(label => /^(?:课程?代码|课号|课程号|course(?:id|code|no\.?))$/i.test(label))
      && labels.some(label => /^(?:课程名称|课程名|课名|course(?:title|name))$/i.test(label));
  });
}

function webvpnGuide(html: string) {
  return html.length < 4000 && html.includes('__vpn_hostname_data') && html.includes('__vpn_app_hostname_data');
}

function servletPath(url: URL) {
  return url.pathname.replace(/;jsessionid=[A-Za-z0-9._~-]+(?=\/|$)/gi, '');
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
    const target = selectionURL(session, campusURL(input));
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
        return { status: response.status, url: target.href, redirect: selectionURL(session, campusURL(redirect, target.href)).href, contentType, body: Buffer.alloc(0) };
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
    if (!utf8.includes('\uFFFD') && !/charset\s*[="']*\s*(?:gbk|gb2312|gb18030)/i.test(`${reply.contentType}\n${utf8.slice(0, 2048)}`)) return utf8;
    try { return new TextDecoder('gb18030').decode(reply.body); }
    catch { return utf8; }
  }
  const post = (session: Session, url: string, fields: Record<string, string>, headers: Record<string, string> = {}) => request(session, url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', ...headers }, body: new URLSearchParams(fields),
  });
  async function webvpnPage(session: Session, input: string, init: RequestInit = {}) {
    const reply = await request(session, input, init);
    if (reply.status !== 200 || reply.body.length > 4096) return reply;
    const target = new URL(reply.url);
    const mount = [vpnSelection, vpnIdentity].find(base => target.href.startsWith(base + '/'));
    if (!mount) return reply;
    const html = text(reply);
    const markup = html.replace(/<!--[^]*?-->|<script\b[^>]*>[^]*?<\/script\s*>/gi, '');
    if (!webvpnGuide(html)
      || /<(?:a|form|input|table|iframe|frame|frameset)\b|登录成功|电子身份服务系统/i.test(markup)) return reply;

    // The gateway normally performs this cookie exchange in the browser.
    const path = new URL(mount).pathname + '/';
    const selection = mount === vpnSelection;
    const hostname = new URL(selection ? SELECTION : ID).hostname;
    const announcedHost = /__vpn_app_hostname_data["']?\s*[:=]\s*["']([^"']+)["']/.exec(html)?.[1];
    const encodedHost = selection ? selectionMount : identityMount;
    const hosts = announcedHost === encodedHost ? [encodedHost, hostname] : [hostname];
    for (const host of hosts) {
      const params = new URLSearchParams({ method: 'get', host, scheme: selection ? 'http' : 'https',
        path: target.pathname.slice(path.length - 1) + target.search, vpn_timestamp: String(Date.now()) });
      const before = session.jar.getCookieStringSync(target.href);
      const cookies = await request(session, `${VPN}/wengine-vpn/cookie?${params}`, { headers: { Referer: target.origin + target.pathname } });
      if (cookies.status !== 200 || cookies.body.length > 8192) continue;
      let merged = false;
      for (const pair of text(cookies).split(/[;\n]/).map(value => value.trim())) {
        if (!/^[\w.%-]+=(?:[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*|"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*")$/.test(pair)
          || /^(?:domain|path|expires|max-age|secure|httponly|samesite|partitioned|refresh|heartbeat|wengine_vpn_ticket|show_[^=]+)=/i.test(pair)) continue;
        if (session.jar.setCookieSync(`${pair}; Secure; Path=${path}`, target.href, { ignoreError: true })) merged = true;
      }
      if (merged || before !== session.jar.getCookieStringSync(target.href)) {
        session.jar.setCookieSync('refresh=0; Secure; Path=/', VPN);
        return request(session, input, init);
      }
    }
    return reply;
  }
  async function selectionRequest(session: Session, base: string, route: string, init: RequestInit = {}) {
    const original = new URL(base + route);
    const headers = new Headers(init.headers);
    headers.set('Referer', original.origin + original.pathname);
    if (init.method && init.method !== 'GET') return request(session, original.href, { ...init, headers });
    let reply = await webvpnPage(session, original.href, { ...init, headers });
    for (let n = 0; n < 4 && reply.redirect; n++) {
      const next = new URL(reply.redirect);
      if (next.origin !== original.origin || servletPath(next) !== servletPath(original)
        || next.searchParams.getAll('m').length > 1 || next.searchParams.get('m') !== original.searchParams.get('m')) break;
      reply = await webvpnPage(session, next.href, { ...init, headers });
    }
    return reply;
  }
  async function follow(session: Session, url: string, previous?: string) {
    for (let hops = 0; hops < 12; hops++) {
      const referer = previous ? campusURL(previous) : null;
      const reply = await webvpnPage(session, url, referer ? { headers: { Referer: referer.origin + servletPath(referer) } } : {});
      if (!reply.redirect) return reply;
      previous = reply.url;
      url = reply.redirect;
    }
    throw new HttpError(502, '校园认证的跳转次数过多。');
  }
  function challenge(session: Session, reply: Reply, html = text(reply)) {
    const node = keyNode(html);
    const key = node ? DomUtils.textContent(node).trim() : '';
    if (!/^(?:04)?[0-9a-f]{128}$/i.test(key)) throw new HttpError(502, '校园认证未返回有效公钥，请确认登录入口可访问。');
    session.authForm = null;
    const base = identityBase(new URL(reply.url));
    if (base) {
      const nodes = parseDocument(html).children;
      const form = DomUtils.findOne(el => el.name === 'form' && el.attribs.id === 'theform', nodes);
      const action = identityURL(form?.attribs.action || LOGIN, base, reply.url);
      if (action.origin + action.pathname !== base + new URL(LOGIN).pathname) {
        throw new HttpError(502, '校园身份认证表单地址发生变化，请稍后重试。');
      }
      const inputs = DomUtils.findAll(el => el.name === 'input' && el.attribs.type === 'hidden'
        && Boolean(el.attribs.name) && !['singlelogin', 'devicename', 'i_rememberme', 'radioval'].includes(el.attribs.name.toLowerCase()), form?.children ?? []);
      const fields = Object.fromEntries(inputs.map(el => [el.attribs.name, el.attribs.value ?? '']));
      session.authForm = { action: action.href, referer: reply.url, fields };
    }
    session.challenge = { id: randomUUID(), publicKey: key };
    session.step = 'password';
  }
  async function start(session: Session) {
    if (session.route !== 'direct') {
      challenge(session, await follow(session, VPN_LOGIN));
      return;
    }
    try {
      await enterSelection(session, SELECTION);
    } catch (error) {
      if (error instanceof HttpError && error.retryAfter) throw error;
      throw new HttpError(502, '暂时无法打开教务直连登录，可选择经 WebVPN 登录。');
    }
  }
  async function doubleAuth(session: Session, fields: Record<string, string>) {
    const base = (session.otpReferer && identityBase(new URL(session.otpReferer))) || ID;
    const reply = await post(session, base + '/b/doubleAuth/login', fields, {
      Accept: 'application/json, text/plain, */*',
      Origin: new URL(base).origin,
      ...(session.otpReferer ? { Referer: session.otpReferer } : {}),
      'X-Requested-With': 'XMLHttpRequest',
    });
    if (reply.redirect || reply.status === 401) {
      session.step = 'locked';
      throw new HttpError(401, '清华二次认证会话已失效，请重新登录。');
    }
    const body = text(reply);
    try { return JSON.parse(body) as DoubleAuthResult; }
    catch {
      if (selectionAuthPage(body)) {
        session.step = 'locked';
        throw new HttpError(401, '清华二次认证会话已失效，请重新登录。');
      }
      throw new HttpError(502, '清华二次认证接口返回了无法识别的响应。');
    }
  }
  async function requestMethods(session: Session, referer: string) {
    if (session.route === 'unified' && session.verifiedCode) {
      throw new HttpError(401, '清华这次仍要求教务独立认证，本次统一登录未能接续教务。');
    }
    session.otpReferer = identityBase(new URL(referer)) ? referer : '';
    const response = await doubleAuth(session, { action: 'FIND_APPROACHES' });
    if (response?.result !== 'success') {
      if (/未知异常/.test(response?.msg ?? '')) {
        throw new HttpError(401, '清华二次认证会话不可用（校方返回“未知异常”），请重新登录。');
      }
      if (/重新登录|会话|未登录|登录状态/.test(response?.msg ?? '')) {
        throw new HttpError(401, '清华二次认证会话已失效，请重新登录。');
      }
      throw new HttpError(502, '清华认证服务拒绝返回二次认证方式，请重新登录。');
    }
    const methods: Method[] = [];
    const supported = (value: unknown): value is Method => value === 'wechat' || value === 'mobile' || value === 'totp';
    if (Array.isArray(response.object)) {
      for (const option of response.object) {
        const type = typeof option === 'string' ? option : option?.type ?? option?.name;
        if (supported(type) && !methods.includes(type)) methods.push(type);
      }
    } else if (response.object && typeof response.object === 'object') {
      const flags = response.object as Record<string, unknown>;
      if (flags.hasWeChatBool) methods.push('wechat');
      if (flags.phone) methods.push('mobile');
      if (flags.hasTotp) methods.push('totp');
    }
    session.methods = methods;
    if (!session.methods.length) throw new HttpError(401, '账号当前没有可用的二次认证方式。');
    session.lastCodeAt = 0;
    session.step = 'verify';
  }
  async function confirmSelection(session: Session, base: string, reply?: Reply, html = '') {
    const main = await selectionRequest(session, base, SELECTION_SERVICE + '?m=main');
    const home = main.status === 200 ? text(main) : '';
    const semester = selectionSemester(`${main.url}\n${home}\n${reply?.url ?? ''}\n${html}`) || session.semester || currentSemester();
    session.semester = semester;
    const courses = await selectionRequest(session, base, SELECTION_SERVICE + '?m=yxSearchTab&p_xnxq=' + semester + '&tokenPriFlag=yx');
    const selected = courses.status === 200 ? text(courses) : '';
    if (!isSelectedCourses(selected)) {
      const next = courses.redirect ? campusURL(courses.redirect) : null;
      const reason = next?.origin === VPN && next.pathname === '/login' ? 'WebVPN 将请求送回了登录页'
        : next ? '教务将已选课程请求重定向了' : courses.status !== 200 ? `已选课程接口返回 HTTP ${courses.status}`
          : selectionAuthPage(selected) ? '已选课程接口返回了身份验证页'
            : webvpnGuide(selected) ? '已选课程接口返回了 WebVPN 引导页'
              : /(?:提示信息|尚未开放|未开放|不在选课阶段|选课尚未开始)/.test(selected) ? '已选课程接口返回了教务提示页'
                : selected.trim() ? '已选课程接口返回了未识别的页面' : '已选课程接口返回了空页面';
      const mainResult = selectionHome(home) ? '选课主页正常' : main.redirect ? '选课主页发生重定向'
        : main.status !== 200 ? `选课主页返回 HTTP ${main.status}` : selectionAuthPage(home) ? '选课主页要求验证' : '选课主页未确认';
      throw new HttpError(401, `${reason}（${mainResult}），暂时无法建立教务会话。`);
    }
    session.base = base;
    session.step = 'ready';
    session.expires = Date.now() + SESSION_WINDOW;
    session.methods = [];
    session.otpReferer = '';
    session.selectionRecovery = false;
    session.trustedFinger = '';
  }
  async function acceptSelection(session: Session, reply: Reply, html: string) {
    const base = selectionBase(campusURL(reply.url));
    if (!base || !selectionHome(html)) return false;
    await confirmSelection(session, base, reply, html);
    return true;
  }
  function callbackTarget(session: Session, reply: Reply, html: string, successPage: boolean, service = session.stage) {
    const nodes = parseDocument(html).children;
    const targets = DomUtils.findAll(el => el.name === 'a' && Boolean(el.attribs.href), nodes).map(el => el.attribs.href);
    const refresh = DomUtils.findOne(el => el.name === 'meta' && el.attribs['http-equiv']?.toLowerCase() === 'refresh', nodes);
    const refreshUrl = /;\s*url\s*=\s*['"]?([^'"]+)/i.exec(refresh?.attribs.content ?? '')?.[1];
    const scriptUrl = /(?:\blocation(?:\.href)?\s*=|\blocation\.(?:replace|assign)\s*\()\s*['"]([^'"]+)/.exec(html)?.[1];
    if (refreshUrl) targets.push(refreshUrl);
    if (scriptUrl) targets.push(scriptUrl.replaceAll('&amp;', '&'));
    const callbacks: URL[] = [];
    for (const target of targets) {
      try {
        const url = selectionURL(session, campusURL(target, reply.url));
        if (successPage || url.searchParams.has('ticket') || selectionCallbackBase(url)) callbacks.push(url);
      } catch { /* Skip unrelated links on identity pages. */ }
    }
    const selectionTargets = callbacks.filter(url => selectionCallbackBase(url));
    const selection = selectionTargets.find(url => url.searchParams.has('ticket'))
      ?? selectionTargets.find(url => !url.pathname.endsWith('/xklogin.do'))
      ?? (successPage ? selectionTargets[0] : undefined);
    if (service === 'selection') return selection;
    const gateway = callbacks.filter(url => (url.origin === VPN || url.origin === OAUTH) && !selectionCallbackBase(url));
    return gateway.find(url => /ticket|callback/i.test(url.href)) ?? gateway[0];
  }
  const identitySuccess = (html: string) => /登录成功|正在重定向|login (?:was )?successful/i.test(html);

  async function continueIdentitySession(session: Session, reply: Reply) {
    const base = identityBase(new URL(reply.url));
    if (!base || reply.status !== 200) return reply;
    const html = text(reply);
    if (keyNode(html)) return reply;
    const nodes = parseDocument(html).children;
    const form = DomUtils.findOne(el => el.name === 'form'
      && Boolean(el.attribs.action?.includes(ID_CONFIRM_PATH)), nodes);
    if (!form) return reply;
    const action = identityURL(form.attribs.action, base, reply.url);
    if (action.origin + action.pathname !== base + ID_CONFIRM_PATH) return reply;
    const ignored = new Set(['i_user', 'i_pass', 'sm2pass', 'password', 'singlelogin', 'devicename', 'i_rememberme', 'radioval', 'fingergenprint', 'fingergenprint3']);
    const inputs = DomUtils.findAll(el => el.name === 'input' && el.attribs.type?.toLowerCase() === 'hidden'
      && Boolean(el.attribs.name) && !ignored.has(el.attribs.name.toLowerCase()), form.children);
    const fields = Object.fromEntries(inputs.map(el => [el.attribs.name, el.attribs.value ?? '']));
    fields.fingerPrint = session.finger;
    if (session.trustedFinger) {
      fields.i_rememberme = 'on';
      fields.fingerGenPrint = fields.fingerGenPrint3 = session.trustedFinger;
    }
    const confirmed = await post(session, action.href, fields, { Origin: action.origin, Referer: reply.url });
    return confirmed.redirect ? follow(session, confirmed.redirect, confirmed.url) : confirmed;
  }

  function isVpnPortal(reply: Reply, html: string) {
    const url = new URL(reply.url);
    return url.origin === VPN && !identityBase(url) && !selectionBase(url)
      && url.pathname !== '/login' && /WebVPN|资源站点/i.test(html) && !keyNode(html);
  }

  async function resumeWebvpn(session: Session) {
    const result = await continueIdentitySession(session, await follow(session, VPN_LOGIN));
    const html = text(result);
    if (isVpnPortal(result, html)) return;
    const callback = callbackTarget(session, result, html, identitySuccess(html), 'vpn');
    if (callback && !keyNode(html)) {
      const portal = await follow(session, callback.href, result.url);
      if (isVpnPortal(portal, text(portal))) return;
    }
    throw new HttpError(401, '清华暂未把现有身份会话接入 WebVPN。');
  }

  async function resumeSelectionWithSso(session: Session, base: string) {
    const previousBase = session.base;
    session.base = base;
    try {
      // Keep ID on its public host so the just-verified identity cookies stay in scope.
      const entry = await continueIdentitySession(session, await follow(session, SELECTION_ID_FORM));
      const html = text(entry);
      const callback = callbackTarget(session, entry, html, identitySuccess(html), 'selection');
      if (!selectionBase(new URL(entry.url)) && !callback) {
        throw new HttpError(401, '清华未向当前会话签发教务回跳。');
      }
      await completeSelection(session, entry, html, callback);
    } finally {
      if (session.step !== 'ready') session.base = previousBase;
    }
  }
  async function recoverDirectSelection(session: Session) {
    let directFailure: HttpError | undefined;
    if (!session.directTicketRecoveryTried) {
      session.directTicketRecoveryTried = true;
      try {
        await resumeSelectionWithSso(session, SELECTION);
        return;
      } catch (error) {
        if (!(error instanceof HttpError) || error.retryAfter) throw error;
        directFailure = error;
      }
    }
    try {
      await resumeWebvpn(session);
      await resumeSelectionWithSso(session, vpnSelection);
    } catch (error) {
      if (directFailure && error instanceof HttpError && !error.retryAfter) {
        throw new HttpError(error.status, `${directFailure.message} ${error.message}`);
      }
      throw error;
    }
  }
  async function enterSelection(session: Session, base: string) {
    session.stage = 'selection';
    session.base = base;
    const reply = await follow(session, base + '/xklogin.do');
    const html = text(reply);
    if (await acceptSelection(session, reply, html)) return;
    if (keyNode(html)) { challenge(session, reply, html); return; }
    throw new HttpError(502, '教务未返回可用的登录页面。');
  }
  async function completeSelection(session: Session, reply: Reply, html: string, target?: URL) {
    let landing = reply;
    let page = html;
    let base = selectionBase(campusURL(reply.url)) ?? session.base;
    const visited = new Set([reply.url]);
    for (let n = 0; n < 3 && target && !selectionHome(page) && !visited.has(target.href); n++) {
      visited.add(target.href);
      landing = await follow(session, target.href, landing.url);
      page = text(landing);
      base = selectionBase(campusURL(landing.url)) ?? base;
      if (selectionHome(page)) break;
      target = callbackTarget(session, landing, page, identitySuccess(page), 'selection');
    }
    await confirmSelection(session, base, landing, page);
  }
  async function reconnectSelection(session: Session) {
    if (!canReconnectSelection(session)) throw new HttpError(409, '没有可重连的教务会话，请重新登录。');
    session.selectionRecovery = false;
    try {
      let ssoFailure: HttpError | undefined;
      try {
        await confirmSelection(session, session.base);
        return;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 401) throw error;
      }
      if (session.base === SELECTION) {
        try {
          await recoverDirectSelection(session);
          return;
        } catch (error) {
          if (!(error instanceof HttpError) || error.retryAfter) throw error;
          ssoFailure = error;
        }
      }
      try {
        const landing = await continueIdentitySession(session, await follow(session, session.base + '/xklogin.do'));
        const html = text(landing);
        const callback = callbackTarget(session, landing, html, identitySuccess(html));
        await completeSelection(session, landing, html, callback);
      } catch (error) {
        if (ssoFailure && error instanceof HttpError && !error.retryAfter) {
          throw new HttpError(error.status, `${error.message} ${ssoFailure.message}`);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof HttpError && error.retryAfter) session.selectionRecovery = true;
      throw error;
    }
  }
  async function finishLogin(session: Session, reply: Reply, verified = false) {
    const html = text(reply);
    if (await acceptSelection(session, reply, html)) return;
    const successPage = identitySuccess(html);
    if (!successPage && !verified) {
      const nodes = parseDocument(html).children;
      const note = DomUtils.findOne(el => el.attribs.id === 'msg_note', nodes);
      const reason = note ? DomUtils.textContent(note).trim() : '';
      if (/锁定|冻结/.test(reason)) throw new HttpError(401, '清华身份认证提示账号已锁定或冻结，请在官方入口查看。');
      if (/图形验证码|图片验证码|验证码.{0,5}(?:错误|不正确|无效)/.test(reason)) {
        throw new HttpError(401, '清华身份认证要求图形验证码，请在官方入口完成验证后再试。');
      }
      if (/账号|帐号|密码|用户名/.test(reason)) {
        throw new HttpError(401, '清华未通过账号密码校验，请核对后重新登录。');
      }
      if (reason || DomUtils.findOne(el => el.name === 'form' && el.attribs.id === 'theform', nodes)) {
        throw new HttpError(401, '清华返回了登录页面，尚未进入二次认证，请重新登录。');
      }
    }
    if (!successPage && !verified && /二次认证|doubleAuth|双因素/i.test(html)) {
      await requestMethods(session, reply.url);
      return;
    }
    const finalUrl = campusURL(reply.url);
    const atVpnPortal = isVpnPortal(reply, html);
    const callback = successPage || verified ? callbackTarget(session, reply, html, successPage) : undefined;
    const landedInSelection = Boolean(selectionBase(finalUrl));
    if (!successPage && !atVpnPortal && !callback && !(verified && landedInSelection)) {
      if (verified) throw new HttpError(502, '身份认证未返回可用的教务回跳地址，请重新登录。');
      throw new HttpError(401, '统一身份认证未通过，请核对账号、密码或官方提示。');
    }
    if (session.stage === 'selection') {
      await completeSelection(session, reply, html, callback);
      return;
    }
    if (callback) {
      const landing = await follow(session, callback.href, reply.url);
      if (await acceptSelection(session, landing, text(landing))) return;
    } else if (!atVpnPortal) throw new HttpError(502, '身份认证未返回可用的 WebVPN 回跳地址。');
    try {
      await resumeSelectionWithSso(session, vpnSelection);
      return;
    } catch (error) {
      if (!(error instanceof HttpError) || error.retryAfter) throw error;
    }
    await enterSelection(session, vpnSelection);
  }
  async function submitPassword(session: Session, id: string, ciphertext: string) {
    if (session.step !== 'password' || id !== session.challenge?.id) throw new HttpError(409, '该认证步骤已经失效，请重新登录。');
    if (!/^04[0-9a-f]{192,2048}$/i.test(ciphertext) || ciphertext.length % 2) throw new HttpError(400, '密码密文格式不正确。');
    const form = session.authForm;
    session.authForm = null;
    session.challenge = null;
    session.step = 'locked';
    const fields = {
      ...form?.fields, i_user: session.userId, i_pass: ciphertext, sm2pass: ciphertext,
      fingerPrint: session.finger, fingerGenPrint: session.trustedFinger || '', fingerGenPrint3: session.trustedFinger || '', i_captcha: '',
      ...(session.route === 'unified' && session.trustDevice && session.stage === 'vpn' ? { singleLogin: 'on', deviceName: DEVICE_NAME } : {}),
    };
    const action = form?.action || LOGIN;
    const reply = await post(session, action, fields, { Origin: new URL(action).origin, ...(form?.referer ? { Referer: form.referer } : {}) });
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
    const result = await doubleAuth(session, { action: 'SEND_CODE', type: method });
    if (result?.result !== 'success') throw new HttpError(502, '校园服务未能发送验证码。');
  }
  async function registerTrustedDevice(session: Session, base: string, referer: string) {
    if (session.route !== 'unified' || !session.trustDevice || session.trustAttempted) return;
    session.trustAttempted = true;
    try {
      const result = await post(session, base + ID_SAVE_FINGER_PATH, {
        fingerprint: session.finger, deviceName: DEVICE_NAME, radioVal: '是',
        singleLogin: session.stage === 'vpn' ? 'on' : '',
      }, { Origin: new URL(base).origin, Referer: referer, 'X-Requested-With': 'XMLHttpRequest' });
      if (result.status !== 200) return;
      const data: DoubleAuthResult = JSON.parse(text(result));
      if (data.result === 'success' && typeof data.object === 'string'
        && data.object.length > 0 && data.object.length <= 8192 && !/[\u0000-\u001f\u007f]/.test(data.object)) {
        session.trustedFinger = data.object;
      }
    } catch (error) {
      if (error instanceof HttpError && error.retryAfter) throw error;
      // Registration is optional. Continue the verified return even if it fails.
    }
  }
  async function verifyCode(session: Session, method: unknown, code: string) {
    const chosen = verifyMethod(session, method);
    const result = await doubleAuth(session, { action: chosen === 'totp' ? 'VERITY_TOTP_CODE' : 'VERITY_CODE', vericode: code });
    if (result?.result !== 'success') throw new HttpError(401, '验证码未通过，请核对后再试。');
    session.step = 'locked';
    session.verifiedCode = true;
    session.expires = Date.now() + LOGIN_WINDOW;
    session.selectionRecovery = session.stage === 'selection' || session.route === 'unified';
    try {
      const redirectUrl = (result.object as { redirectUrl?: unknown } | null)?.redirectUrl;
      if (typeof redirectUrl !== 'string' || !redirectUrl.trim()) {
        throw new HttpError(502, '统一身份认证未提供回跳地址。');
      }
      const referer = session.otpReferer || ID;
      const base = identityBase(new URL(referer)) || ID;
      const target = identityURL(redirectUrl, base, referer);
      const type = (result.object as { type?: unknown }).type;
      if (type !== undefined && type !== 'third' && type !== 'self') {
        throw new HttpError(502, '统一身份认证返回了未知的回跳方式。');
      }
      // The school submits an empty form for self-service returns and navigates
      // for third-party returns. A GET does not complete a self-service return.
      if (type === 'self' && identityBase(target) !== base) {
        throw new HttpError(502, '统一身份认证的提交地址与当前会话不一致。');
      }
      await registerTrustedDevice(session, base, referer);
      try {
        const landing = type === 'self'
          ? await post(session, target.href, {}, { Origin: target.origin, Referer: new URL(referer).origin + servletPath(new URL(referer)) })
          : await follow(session, target.href, referer);
        await finishLogin(session, landing.redirect ? await follow(session, landing.redirect, landing.url) : landing, true);
      } catch (error) {
        if (!(error instanceof HttpError) || error.retryAfter || session.stage !== 'selection' || session.base !== SELECTION) throw error;
        try { await recoverDirectSelection(session); }
        catch (ssoError) {
          if (!(ssoError instanceof HttpError) || ssoError.retryAfter) throw ssoError;
          throw new HttpError(error.status, `${error.message} ${ssoError.message}`);
        }
      }
    } catch (error) {
      if (error instanceof HttpError && error.retryAfter) {
        throw new HttpError(error.status, `验证码已通过。下一步：${error.message}`, error.retryAfter);
      }
      throw new HttpError(502, `验证码已通过。${error instanceof HttpError ? error.message : '连接选课系统时断开，请重试。'}`);
    }
  }
  return { start, submitPassword, sendCode, verifyCode, reconnectSelection, request, selectionRequest };
}
