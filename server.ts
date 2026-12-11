import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canReconnectSelection, createCampus, HttpError, newSession, SELECTION, SESSION_WINDOW, type Session } from './campus.ts';

// This value only selects a browser storage namespace. The session cookie authorizes HTTP requests.
function storageScope(userId: string, secret?: string) {
  const hash = secret ? createHmac('sha256', secret) : createHash('sha256');
  return hash.update('nextthuxk-browser-storage-v1\0').update(userId.toLowerCase()).digest('hex');
}
const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.json': 'application/json; charset=utf-8', '.tgz': 'application/gzip',
};
const COOKIE = 'nx_session';
const DEPLOYED_ORIGIN = process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL;
const AUTH_ROUTES = new Set(['/api/login/start', '/api/login', '/api/2fa/send', '/api/2fa', '/api/selection/reconnect', '/api/logout']);
const ENTRIES = new Map<string, { get: string[]; post?: string[] }>([
  ['/xklogin.do', { get: ['', '1'] }],
  ['/', { get: [''] }],
  ['/jhBks.vjhBksPyfakcbBs.do', { get: ['showBksZxZdxjxjhXmxqkclist', 'grPyfabks', 'index2'] }],
  ['/js.vjsKcbBs.do', { get: ['showToXs'] }],
  ['/syxk.vsyxkKcapb.do', { get: ['ztkbSearch'] }],
  ['/xkBks.vxkBksJxjhBs.do', { get: ['kkxxSearch'], post: ['kkxxSearch', 'kylSearch'] }],
  ['/xkBks.xkBksZytjb.do', { get: ['tbzySearchBR', 'tbzySearchTy'], post: ['tbzySearchBR', 'tbzySearchTy'] }],
  ['/xkBks.vxkBksXkbBs.do', {
    get: ['', 'bxSearch', 'xxSearch', 'rxSearch', 'tySearch', 'yxSearchTab', 'dlSearch', 'dlSearchTab', 'kbSearch', 'xkqkSearch', 'selectBksDlCount'],
    post: ['bxSearch', 'xxSearch', 'rxSearch', 'tySearch', 'saveBxKc', 'saveXxKc', 'saveRxKc', 'saveTyKc', 'saveBksKcDl', 'deleteYxk', 'dlDelete', 'changeZY'],
  }],
]);

function json(res: http.ServerResponse, status: number, body: object) {
  res.writeHead(status, { 'Content-Type': MIME['.json'] });
  res.end(JSON.stringify(body));
}
async function readBody(req: http.IncomingMessage, type: string) {
  if (req.headers['content-type']?.split(';', 1)[0] !== type) throw new HttpError(415, '请求格式不正确。');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    const chunk = Buffer.from(part);
    size += chunk.length;
    if (size > 24 * 1024) throw new HttpError(413, '请求数据过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}
async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req, 'application/json');
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new HttpError(400, '请求格式不正确。'); }
}
async function readLocalAsset(filename: string) {
  const file = path.join(fileURLToPath(new URL('./public/', import.meta.url)), filename);
  if (!(await stat(file)).isFile()) throw new Error('Asset is not a file.');
  return readFile(file);
}

export type SessionStore = {
  sessions: Map<string, Session>;
  save(session: Session): void;
  delete(id: string): void;
};

export function createServer({
  fetchUpstream, publicOrigin = DEPLOYED_ORIGIN, scopeSecret = process.env.STORAGE_SCOPE_KEY,
  readAsset = readLocalAsset, store,
}: {
  fetchUpstream?: typeof fetch; publicOrigin?: string; scopeSecret?: string;
  readAsset?: (filename: string) => Promise<Uint8Array>; store?: SessionStore;
} = {}) {
  const campus = createCampus(fetchUpstream);
  const sessions = store?.sessions ?? new Map<string, Session>();
  function removeSession(id: string) {
    store?.delete(id);
    sessions.delete(id);
  }
  function saveSession(session: Session) {
    store?.save(session);
    sessions.set(session.id, session);
  }
  async function sendFile(res: http.ServerResponse, filename: string, type: string, head = false) {
    let content;
    try { content = await readAsset(filename); }
    catch { throw new HttpError(404, '文件不存在。'); }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': content.byteLength });
    res.end(head ? undefined : content);
  }
  const canonicalOrigin = publicOrigin ? new URL(publicOrigin).origin : null;
  if (canonicalOrigin && !canonicalOrigin.startsWith('https://')) throw new Error('PUBLIC_ORIGIN must use HTTPS.');
  const secure = Boolean(canonicalOrigin);
  const setCookie = (res: http.ServerResponse, id: string, expires: number) => {
    res.setHeader('Set-Cookie', `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${expires}${secure ? '; Secure' : ''}`);
  };
  function current(req: http.IncomingMessage) {
    const id = /(?:^|;\s*)nx_session=([0-9a-f-]{36})(?=;|$)/.exec(req.headers.cookie || '')?.[1];
    const session = id ? sessions.get(id) : undefined;
    if (session && session.expires <= Date.now()) { removeSession(session.id); return; }
    return session;
  }
  function sameOrigin(req: http.IncomingMessage) {
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') throw new HttpError(403, '请从本站页面操作。');
    const expected = canonicalOrigin || `http://${req.headers.host}`;
    if (req.headers.origin !== expected) throw new HttpError(403, '请求来源与本站不一致。');
  }
  const authState = (session?: Session) => ({
    step: session?.step ?? 'idle',
    challenge: session?.challenge ?? null,
    methods: session?.methods ?? [],
    ...(session?.step === 'password' || session?.step === 'verify' ? { service: session.stage } : {}),
    ...(session?.route === 'unified' && (session.step === 'password' || session.step === 'verify') ? { unified: true } : {}),
    ...(session?.step === 'ready' ? { storageScope: storageScope(session.userId, scopeSecret), semester: session.semester || null } : {}),
  });

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    let pathname = '';
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const method = req.method || 'GET';
      pathname = url.pathname;
      if (pathname !== '/app') {
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
      }
      if (pathname === '/health' && (method === 'GET' || method === 'HEAD')) {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'X-NextTHUxk-Auth': 'unified-status' });
        res.end(method === 'HEAD' ? undefined : 'OK'); return;
      }
      if (method === 'GET' || method === 'HEAD') {
        const publicFile = /^\/(?:assets|workbench)\/[a-z0-9/_.-]+$/i.test(pathname) && !pathname.split('/').some(part => part.startsWith('.'));
        const artifact = pathname === '/source/manifest.json' || pathname === '/source/nextthuxk-source.tgz';
        if (publicFile || artifact) {
          const type = MIME[path.extname(pathname)];
          if (!type) throw new HttpError(404, '文件不存在。');
          return await sendFile(res, pathname.slice(1), type, method === 'HEAD');
        }
        if (pathname === '/source' || pathname === '/source/') {
          return await sendFile(res, 'source.html', 'text/html; charset=utf-8', method === 'HEAD');
        }
      }
      let session = current(req);
      if (method === 'GET' && ['/app', '/', '/login'].includes(pathname)) {
        const ready = session?.step === 'ready';
        if ((pathname === '/app') !== ready) {
          res.writeHead(303, { Location: ready ? '/app' : '/login' }); res.end(); return;
        }
        return await sendFile(res, pathname === '/app' ? 'app.html' : 'login.html', 'text/html; charset=utf-8');
      }
      if (pathname === '/api/status' && method === 'GET') {
        const awaitingSelectionCode = session?.step === 'verify' && session.stage === 'selection';
        json(res, 200, {
          ...authState(session),
          ...(awaitingSelectionCode ? { webvpnVerified: session.base !== SELECTION } : {}),
          ...(canReconnectSelection(session) ? { reconnect: true } : {}),
          ...(session?.step === 'ready' ? { loginMode: session.route ?? 'existing', verifiedCode: session.verifiedCode === true } : {}),
        });
        return;
      }
      if (AUTH_ROUTES.has(pathname)) {
        if (method !== 'POST') throw new HttpError(405, '请求方法不正确。');
        sameOrigin(req);
        if (pathname === '/api/logout') {
          if (session) removeSession(session.id);
          setCookie(res, '', 0); json(res, 200, { step: 'idle' }); return;
        }
        const body = await readJson(req);
        if (pathname === '/api/login/start') {
          const { userId, route = 'direct', trustDevice = false, deviceId } = body;
          if (typeof userId !== 'string' || !/^[a-zA-Z0-9._-]{1,32}$/.test(userId)
            || Object.keys(body).some(key => !['userId', 'route', 'trustDevice', 'deviceId'].includes(key))) {
            throw new HttpError(400, '请输入有效的学号或账号。');
          }
          if (route !== 'direct' && route !== 'webvpn' && route !== 'unified') throw new HttpError(400, '登录方式不正确。');
          if (typeof trustDevice !== 'boolean' || (trustDevice && route !== 'unified')
            || (deviceId !== undefined && (!trustDevice || typeof deviceId !== 'string' || !/^[a-f0-9]{32}$/.test(deviceId)))) {
            throw new HttpError(400, '设备信任选项不正确。');
          }
          if (session?.authBusy) throw new HttpError(409, '上一条登录请求仍在处理。');
          if (session) removeSession(session.id);
          const now = Date.now();
          for (const [id, item] of sessions) if (item.expires <= now) removeSession(id);
          if (sessions.size >= 512) throw new HttpError(503, '会话已满，请稍后再试。', '30');
          const next = newSession(userId, route, trustDevice, typeof deviceId === 'string' ? deviceId : undefined);
          await campus.start(next);
          saveSession(next);
          setCookie(res, next.id, SESSION_WINDOW / 1000);
          json(res, 200, authState(next)); return;
        }
        if (!session) {
          json(res, 401, { error: '登录会话已过期，请重新开始。', restart: true }); return;
        }
        if (session.authBusy) throw new HttpError(409, '上一条登录请求仍在处理。');
        session.authBusy = true;
        try {
          if (pathname === '/api/login') {
            if (typeof body.challengeId !== 'string' || typeof body.ciphertext !== 'string' || Object.keys(body).length !== 2) {
              throw new HttpError(400, '只接受当前挑战绑定的密码密文。');
            }
            await campus.submitPassword(session, body.challengeId, body.ciphertext);
          } else if (pathname === '/api/2fa/send') {
            await campus.sendCode(session, body.method);
          } else if (pathname === '/api/selection/reconnect') {
            if (Object.keys(body).length) throw new HttpError(400, '重连无需提交账号或验证码。');
            await campus.reconnectSelection(session);
          } else {
            if (typeof body.code !== 'string' || !/^\d{4,12}$/.test(body.code)) throw new HttpError(400, '验证码格式不正确。');
            await campus.verifyCode(session, body.method, body.code);
          }
        } finally {
          session.authBusy = false;
          if (sessions.get(session.id) === session) saveSession(session);
        }
        json(res, 200, authState(session)); return;
      }
      if (pathname.startsWith('/campus/')) {
        if (session?.step !== 'ready') throw new HttpError(401, '选课会话已过期，请重新登录。');
        if (method !== 'GET' && method !== 'POST') throw new HttpError(405, '请求方法不正确。');
        const route = pathname.slice('/campus'.length);
        const operations = ENTRIES.get(route);
        if (!operations || (method === 'POST' && !operations.post)) throw new HttpError(404, '不支持该教务操作。');
        if (method === 'POST') sameOrigin(req);
        const body = method === 'POST' ? await readBody(req, 'application/x-www-form-urlencoded') : undefined;
        const params = body !== undefined ? new URLSearchParams(body) : url.searchParams;
        const operation = params.get('m') || '';
        const permitted = method === 'POST' ? operations.post : operations.get;
        if (!permitted?.includes(operation) || params.getAll('m').length > 1 || (body !== undefined && url.searchParams.has('m'))) {
          throw new HttpError(403, '不支持该教务操作。');
        }
        let reply;
        try {
          reply = await campus.selectionRequest(session, session.base, route + url.search, {
            method, ...(body === undefined ? {} : { body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
          });
          // Entry links sometimes redirect within the same authenticated WebVPN mount.
          if (method === 'GET' && (route === '/' || route === '/xklogin.do')) {
            for (let n = 0; n < 5 && reply.redirect?.startsWith(session.base + '/'); n++) {
              reply = await campus.request(session, reply.redirect);
            }
          }
        } finally {
          if (store && sessions.get(session.id) === session) store.save(session);
        }
        // Campus HTML is parsed as data. A school redirect never becomes a browser redirect here.
        if (reply.redirect || reply.status === 401) throw new HttpError(401, '教务会话失效，请重新登录选课系统。');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
        res.setHeader('Content-Disposition', 'attachment');
        const type = /^(?:text\/(?:html|plain)|application\/json)(?:;|$)/i.test(reply.contentType) ? reply.contentType : 'application/octet-stream';
        res.writeHead(reply.status, { 'Content-Type': type }); res.end(reply.body); return;
      }
      throw new HttpError(404, '页面不存在。');
    } catch (err: unknown) {
      if (res.headersSent) { res.end(); return; }
      const session = AUTH_ROUTES.has(pathname) ? current(req) : undefined;
      const recovery = canReconnectSelection(session) ? { reconnect: true } : session?.step === 'locked' ? { restart: true } : {};
      if (err instanceof HttpError) {
        if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
        json(res, err.status, { error: err.message, ...recovery }); return;
      }
      json(res, 502, { error: '暂时无法连接校园服务，请稍后再试。', ...recovery });
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3456);
  const host = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  if (host !== '127.0.0.1' && host !== 'localhost' && !DEPLOYED_ORIGIN) {
    throw new Error('Set PUBLIC_ORIGIN to the HTTPS deployment URL before opening the service to the network.');
  }
  createServer().listen(port, host, () => console.log(`NextTHUxk Server listening on ${host}:${port}`));
}
