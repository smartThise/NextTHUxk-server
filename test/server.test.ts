import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { test } from 'node:test';
import sm from 'sm-crypto';
import { createServer } from '../server.ts';

const VPN = 'https://webvpn.tsinghua.edu.cn';
const ID = 'https://id.tsinghua.edu.cn';
const OAUTH = 'https://oauth.tsinghua.edu.cn';
const XK = 'https://zhjwxk.cic.tsinghua.edu.cn';
const XK_ID_FORM = '/do/off/ui/auth/login/form/8172c6fdda6516b4d31be37189ecf88b/1';
const XK_MOUNT = '/http/77726476706e69737468656265737421eaff4b8b3f3b2653770bc7b88b5c2d320506b1aec738590a49ba';
const ID_MOUNT = '/https/77726476706e69737468656265737421f9f30f8834396657761d88e29d51367bcfe7';
const secret = 'anonymous-fixture';
const keys = [sm.sm2.generateKeyPairHex(), sm.sm2.generateKeyPairHex()];
const response = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const landing = '<a href="?p_xnxq=2099-2100-1">本科生选课</a>';

async function fixture(fn: (origin: string, requests: URL[]) => Promise<void>, handoff = 'anchor') {
  const requests: URL[] = [];
  let stage = 0;
  let verified = false;
  let codeAccepted = false;
  let pause = false;
  let selectionOpened = 0;
  let selectedChecked = 0;
  const unified = handoff.startsWith('unified-');
  const trusted = unified && handoff !== 'unified-no-consent';
  const fetchUpstream: typeof fetch = async (input, init) => {
    const wire = new URL(String(input));
    requests.push(wire);
    const wrappedXk = wire.origin === VPN && wire.pathname.startsWith(XK_MOUNT + '/');
    const wrappedId = wire.origin === VPN && wire.pathname.startsWith(ID_MOUNT + '/');
    const mount = wrappedXk ? XK_MOUNT : wrappedId ? ID_MOUNT : '';
    const url = mount ? new URL((wrappedXk ? XK : ID) + wire.pathname.slice(mount.length) + wire.search) : wire;
    const fields = new URLSearchParams(String(init?.body || ''));
    const headers = new Headers(init?.headers);
    if (url.origin === VPN && url.pathname === '/login') {
      if (!unified && !['anchor', 'sso-recovery'].includes(handoff)) return new Response('Unavailable', { status: 503 });
      return new Response(null, { status: 302, headers: { Location: OAUTH + '/start', 'set-cookie': 'vpn_only=mock; Secure; Path=/' } });
    }
    if (url.origin === OAUTH && url.pathname === '/start') {
      assert.doesNotMatch(headers.get('cookie') || '', /vpn_only=/);
      return new Response(null, { status: 302, headers: { Location: ID + (handoff === 'sso-recovery' ? '/gateway-sso' : '/form') } });
    }
    if (url.origin === ID && (url.pathname === '/gateway-sso' || url.pathname === XK_ID_FORM)) {
      if (handoff === 'anchor') return response(`<span id="sm2publicKey">${keys[1].publicKey}</span>`);
      if (!['sso-recovery', 'direct-ticket-recovery', 'unified-ticket'].includes(handoff)) {
        return response(`<span id="sm2publicKey">${keys[0].publicKey}</span>`);
      }
      assert.match(headers.get('cookie') || '', /direct_id_only=mock/);
      assert.doesNotMatch(headers.get('cookie') || '', /vpn_only=/);
      const purpose = url.pathname === XK_ID_FORM ? 'selection' : 'gateway';
      return response('<form action="/do/off/ui/auth/login/checkSingle">'
        + `<input type="hidden" name="purpose" value="${purpose}">`
        + '<input type="hidden" name="i_rememberme" value="on"></form>');
    }
    if (url.origin === ID && url.pathname.endsWith('/auth/login/checkSingle')) {
      assert.ok(['sso-recovery', 'direct-ticket-recovery', 'unified-ticket'].includes(handoff));
      assert.match(headers.get('cookie') || '', /direct_id_only=mock/);
      assert.equal(headers.get('origin'), ID);
      assert.ok(fields.get('fingerPrint'));
      assert.ok(!fields.has('i_pass'));
      if (trusted) {
        assert.equal(fields.get('i_rememberme'), 'on');
        assert.equal(fields.get('fingerGenPrint'), 'fixture-trust');
      } else {
        for (const field of ['i_rememberme', 'fingerGenPrint']) assert.ok(!fields.has(field));
      }
      if (fields.get('purpose') === 'gateway') return Response.redirect(VPN + '/callback');
      assert.equal(fields.get('purpose'), 'selection');
      return Response.redirect(XK + '/welcome?ticket=fixture');
    }
    if (url.origin === ID && ['/form', '/selection-form'].includes(url.pathname)) {
      if (wrappedId) assert.doesNotMatch(headers.get('cookie') || '', /direct_id_only=/);
      return response(
        `<form id="theform" action="/do/off/ui/auth/login/check"><span id="sm2publicKey">${keys[wrappedId ? 1 : 0].publicKey}</span>`
        + '<input type="hidden" name="_csrf" value="fixture-csrf"><input type="hidden" name="singleLogin" value="true"></form>',
        { 'set-cookie': `${wrappedId ? 'wrapped' : 'direct'}_id_only=mock; Secure; Path=${mount}/` },
      );
    }
    if (url.origin === ID && url.pathname.endsWith('/auth/login/check')) {
      if (!wrappedId) assert.doesNotMatch(headers.get('cookie') || '', /vpn_only=/);
      assert.equal(fields.get('i_user'), 'fixture-user');
      const encrypted = fields.get('i_pass') || '';
      assert.notEqual(encrypted, secret);
      assert.equal(fields.get('sm2pass'), encrypted);
      assert.equal(headers.get('origin'), wire.origin);
      assert.equal(fields.get('_csrf'), 'fixture-csrf');
      assert.equal(fields.get('singleLogin'), trusted && !stage ? 'on' : null);
      assert.match(headers.get('referer') || '', /\/form$|\/selection-form$/);
      assert.equal(sm.sm2.doDecrypt(encrypted.slice(2), keys[stage].privateKey), secret);
      if (handoff === 'rejected-password') {
        return response('<form id="theform"><span id="msg_note">账号或密码错误</span></form><script src="/doubleAuth.bundle.js"></script>');
      }
      if (!stage) { stage++; return response('需要二次认证'); }
      verified = true;
      if (handoff === 'unified-password') {
        assert.equal(fields.get('fingerGenPrint'), 'fixture-trust');
        assert.equal(fields.get('fingerGenPrint3'), 'fixture-trust');
        return response(`登录成功 <a href="${XK}/welcome?ticket=fixture">继续选课</a>`);
      }
      return response('需要二次认证');
    }
    if (url.origin === ID && url.pathname === '/b/doubleAuth/personal/saveFinger') {
      assert.ok(trusted && codeAccepted && !wrappedId);
      assert.equal(fields.get('radioVal'), '是');
      assert.equal(fields.get('singleLogin'), 'on');
      assert.equal(fields.get('fingerprint'), '1234567890abcdef1234567890abcdef');
      return Response.json({ result: 'success', object: 'fixture-trust' });
    }
    if (url.origin === ID && url.pathname === '/b/doubleAuth/login') {
      assert.equal(headers.get('origin'), wire.origin);
      assert.equal(headers.get('x-requested-with'), 'XMLHttpRequest');
      assert.match(headers.get('referer') || '', /\/auth\/login\/check$/);
      assert.match(headers.get('cookie') || '', new RegExp(`${wrappedId ? 'wrapped' : 'direct'}_id_only=mock`));
      if (fields.get('action') === 'FIND_APPROACHES') {
        if (handoff === 'expired-methods') return Response.json({ result: 'error', msg: '未知异常', object: null });
        const object = handoff === 'selection' ? [{ type: 'totp' }] : { hasTotp: true };
        return Response.json({ result: 'success', object });
      }
      assert.equal(fields.get('action'), 'VERITY_TOTP_CODE');
      const type = wrappedId || ['self-return', 'invalid-self-return'].includes(handoff) ? 'self' : 'third';
      const redirectUrl = handoff === 'invalid-self-return' ? XK + '/unexpected-form' : '/after-otp';
      codeAccepted = fields.get('vericode') === '123456';
      return fields.get('vericode') === '123456'
        ? Response.json({ result: 'success', object: { redirectUrl, type } })
        : Response.json({ result: 'failure' });
    }
    if (url.origin === ID && url.pathname === '/after-otp') {
      const self = wrappedId || handoff === 'self-return';
      assert.equal(init?.method || 'GET', self ? 'POST' : 'GET');
      if (self) {
        assert.equal(fields.size, 0);
        assert.equal(headers.get('origin'), wire.origin);
      }
      if (['selection', 'self-return', 'expired', 'homepage-redirect', 'recoverable', 'recoverable-existing', 'sso-recovery', 'direct-ticket-recovery'].includes(handoff)) return Response.redirect(XK + '/welcome');
      if (handoff === 'blank-landing') return Response.redirect(XK + '/welcome?ticket=fixture');
      if (handoff === 'indirect-ticket') {
        const service = encodeURIComponent(XK + '/welcome');
        return response(`<p>登录成功</p><a href="${OAUTH}/exchange?ticket=fixture&amp;service=${service}">继续</a>`);
      }
      if (handoff === 'incomplete') return response('<p>电子身份服务系统</p>');
      if (verified) return response(`登录成功 <a href="${OAUTH}/unrelated">其他服务</a> <a href="${XK}/welcome">继续选课</a>`);
      return response(`登录成功 <a href="${XK}/welcome?ticket=unrelated">旧链接</a> <a href="${VPN}/callback">继续</a>`);
    }
    if (url.origin === OAUTH && url.pathname === '/exchange' && handoff === 'indirect-ticket') {
      assert.doesNotMatch(headers.get('cookie') || '', /id_only=/);
      return response(`<meta http-equiv="refresh" content="0;url=${XK}/welcome?ticket=fixture">`);
    }
    if (url.origin === VPN && url.pathname === '/callback') {
      assert.match(headers.get('cookie') || '', /vpn_only=mock/);
      return response('WebVPN fixture');
    }
    if (url.origin === VPN && url.pathname === '/wengine-vpn/cookie') {
      assert.equal(url.searchParams.get('method'), 'get');
      assert.equal(url.searchParams.get('host'), new URL(XK).hostname);
      assert.equal(url.searchParams.get('scheme'), 'http');
      assert.equal(url.searchParams.get('path'), '/xklogin.do');
      assert.match(headers.get('cookie') || '', /vpn_only=mock/);
      return new Response('app_init=mock');
    }
    if (url.origin === XK && url.pathname === '/xklogin.do') {
      selectionOpened++;
      if (handoff === 'direct-unavailable') return new Response('Unavailable', { status: 503 });
      if (handoff === 'recoverable' && selectionOpened > 1) return Response.redirect(XK + '/welcome');
      if (handoff !== 'anchor' && !unified) return Response.redirect(ID + '/selection-form');
      assert.ok(wrappedXk);
      if (!headers.get('cookie')?.includes('app_init=mock')) {
        return response('<script>var __vpn_hostname_data="webvpn.tsinghua.edu.cn", __vpn_app_hostname_data="fixture";</script>');
      }
      return Response.redirect(VPN + ID_MOUNT + '/selection-form');
    }
    if (url.origin === XK && url.pathname === '/welcome') {
      const page = handoff === 'blank-landing' || handoff === 'indirect-ticket' ? '<title>选课系统</title>' : landing;
      if (handoff === 'anchor') assert.ok(wrappedXk);
      return response(page, { 'set-cookie': `school_only=${url.searchParams.has('ticket') ? 'ticket' : 'mock'}; Secure; Path=${mount}/` });
    }
    if (url.origin === XK && url.pathname === '/xkBks.vxkBksXkbBs.do') {
      assert.match(headers.get('cookie') || '', /school_only=(?:mock|ticket)/);
      assert.doesNotMatch(headers.get('cookie') || '', /(?:direct|wrapped)_id_only=|nx_session=/);
      if (!wrappedXk) assert.doesNotMatch(headers.get('cookie') || '', /vpn_only=/);
      assert.equal(headers.get('referer'), wire.origin + wire.pathname);
      const needsRecovery = (handoff === 'recoverable' && selectionOpened === 1) || (handoff === 'sso-recovery' && !wrappedXk)
        || (handoff === 'direct-ticket-recovery' && !headers.get('cookie')?.includes('school_only=ticket'));
      if (url.searchParams.get('m') === 'main') {
        return needsRecovery || ['expired', 'homepage-redirect'].includes(handoff) ? Response.redirect(XK + '/') : response(landing);
      }
      if (url.searchParams.get('m') === 'xkqkSearch') return response('<title>提示信息</title><p>余量和排队查询暂未开放</p>');
      if (url.searchParams.get('m') === 'yxSearchTab') {
        selectedChecked++;
        assert.equal(url.searchParams.get('tokenPriFlag'), 'yx');
        if (needsRecovery || handoff === 'expired') return Response.redirect(XK + '/');
        if (handoff === 'recoverable-existing' && selectedChecked === 1) {
          return response('<title>提示信息</title><p>尚未开放</p>');
        }
        if (handoff === 'homepage-redirect') {
          return response('<table><tr><th>课号</th><th>课程名称</th></tr></table>');
        }
        return response('<table><tr class="trr2"><td><input name="p_del_id" value="2099-2100-1;12345678;01;"></td></tr></table>');
      }
      assert.equal(fields.get('m'), 'changeZY');
      return response('<script>showMsg("该修改志愿成功")</script><p>学分上限</p>');
    }
    if (url.origin === XK && url.pathname === '/xkBks.vxkBksJxjhBs.do') {
      if (pause) throw new Error('The application failed to respect Retry-After');
      if (url.searchParams.get('p_kcm') === 'pause') {
        pause = true;
        return new Response('too many requests', { status: 429, headers: { 'retry-after': '9' } });
      }
      if (!url.searchParams.has('canonical')) {
        const canonical = new URL(wire);
        canonical.searchParams.set('canonical', '1');
        return Response.redirect(canonical);
      }
      return response('<table><tr><td>fixture-course</td></tr></table>');
    }
    throw new Error('Unexpected fixture request');
  };
  const app = createServer({ fetchUpstream });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  try {
    const address = app.address();
    assert.ok(address && typeof address !== 'string');
    await fn(`http://127.0.0.1:${address.port}`, requests);
  } finally { await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve())); }
}

const planPath = '/campus/xkBks.vxkBksJxjhBs.do?m=kkxxSearch';
const changePath = '/campus/xkBks.vxkBksXkbBs.do';

test('source download matches the displayed checksum and the served plugin scripts', async () => {
  await fixture(async (origin, requests) => {
    const page = await fetch(origin + '/source');
    assert.match(await page.text(), /下载当前版本源码/);
    const meta = await fetch(origin + '/source/manifest.json').then(r => r.json());
    assert.equal(meta.plugin.version, '2.4.0');
    assert.match(meta.plugin.revision, /^[0-9a-f]{40}$/);
    assert.ok(meta.files['campus.ts'] && meta.files['server.ts'] && meta.files['package-lock.json']);
    assert.ok(!Object.keys(meta.files).some(path => path.startsWith('.env') || path.includes('node_modules/')));
    const tgz = Buffer.from(await fetch(origin + '/source/nextthuxk-source.tgz').then(r => r.arrayBuffer()));
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(tgz), meta.archiveSha256);
    const data = Buffer.from(await fetch(origin + '/workbench/src/data.js').then(r => r.arrayBuffer()));
    assert.equal(hash(data), meta.files['public/workbench/src/data.js']);
    assert.equal(hash(await readFile(new URL('../server.ts', import.meta.url))), meta.files['server.ts']);
    assert.deepEqual(requests, []);
  });
});

test('explicit WebVPN login binds each encrypted challenge to its session', async () => {
  await fixture(async (origin, requests) => {
    let cookie = '';
    const post = async (path: string, body: object, suppliedOrigin = origin) => {
      const reply = await fetch(origin + path, {
        method: 'POST', headers: { Origin: suppliedOrigin, 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
      });
      const setCookie = reply.headers.get('set-cookie');
      if (setCookie) {
        assert.match(setCookie, /HttpOnly; SameSite=Strict/);
        cookie = setCookie.split(';', 1)[0];
        assert.match(cookie, /^nx_session=(?:[0-9a-f-]{36})?$/);
      }
      return reply;
    };
    assert.equal((await fetch(origin + planPath)).status, 401);
    assert.equal((await post('/api/login/start', { userId: 'fixture-user' }, 'https://unrelated.example')).status, 403);
    assert.equal(requests.length, 0);
    assert.equal((await post('/api/login/start', { userId: 'fixture-user', route: 'invalid' })).status, 400);
    const first = await post('/api/login/start', { userId: 'fixture-user', route: 'webvpn' }).then(r => r.json());
    assert.equal(first.step, 'password');
    assert.equal(requests[0].href, VPN + '/login?oauth_login=true');
    assert.equal(first.challenge.publicKey, keys[0].publicKey);
    const encrypted = (key: string) => '04' + sm.sm2.doEncrypt(secret, key);
    assert.equal((await post('/api/login', { challengeId: first.challenge.id, password: secret })).status, 400);
    const otp = await post('/api/login', { challengeId: first.challenge.id, ciphertext: encrypted(first.challenge.publicKey) }).then(r => r.json());
    assert.deepEqual(otp, { step: 'verify', challenge: null, methods: ['totp'], service: 'vpn' });
    assert.equal((await post('/api/2fa', { method: 'totp', code: '654321' })).status, 401);
    const second = await post('/api/2fa', { method: 'totp', code: '123456' }).then(r => r.json());
    assert.equal(second.step, 'password');
    assert.equal(second.service, 'selection');
    assert.equal(second.challenge.publicKey, keys[1].publicKey);
    assert.equal((await post('/api/login', { challengeId: first.challenge.id, ciphertext: encrypted(second.challenge.publicKey) })).status, 409);
    const selectionOtp = await post('/api/login', { challengeId: second.challenge.id, ciphertext: encrypted(second.challenge.publicKey) }).then(r => r.json());
    assert.deepEqual(selectionOtp, { step: 'verify', challenge: null, methods: ['totp'], service: 'selection' });
    const resumed = await fetch(origin + '/api/status', { headers: { Cookie: cookie } }).then(r => r.json());
    assert.deepEqual(resumed, { ...selectionOtp, webvpnVerified: true });
    const ready = await post('/api/2fa', { method: 'totp', code: '123456' }).then(r => r.json());
    assert.equal(ready.step, 'ready');
    assert.equal(ready.semester, '2099-2100-1');
    assert.ok(requests.some(url => url.searchParams.get('m') === 'yxSearchTab'));
    assert.ok(!requests.some(url => url.searchParams.get('m') === 'xkqkSearch'));
    assert.match(ready.storageScope, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(ready), /school_only|fixture-user|anonymous-fixture/);

    assert.equal((await fetch(origin + '/app', { redirect: 'manual' })).status, 303);
    const page = await fetch(origin + '/app', { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /workbench\.js/);
    const read = await fetch(origin + planPath, { headers: { Cookie: cookie } });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('content-disposition'), 'attachment');
    assert.match(await read.text(), /fixture-course/);
    const form = new URLSearchParams({ m: 'changeZY', token: 'fixture', jhzy_zy: '2' });
    const sendChange = (changeOrigin: string) => fetch(origin + changePath, {
      method: 'POST', headers: { Cookie: cookie, Origin: changeOrigin }, body: form,
    });
    assert.equal((await sendChange('https://unrelated.example')).status, 403);
    const write = await sendChange(origin);
    assert.equal(write.status, 200);
    assert.match(await write.text(), /修改志愿成功/);
    assert.equal(requests.filter(url => url.pathname === XK_MOUNT + '/xkBks.vxkBksXkbBs.do' && !url.searchParams.has('m')).length, 1);
    assert.ok(!requests.some(url => url.origin === XK));
    assert.equal(requests.filter(url => url.pathname === '/wengine-vpn/cookie').length, 1);
    assert.equal((await fetch(origin + '/campus/anything.do?m=kkxxSearch', { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(origin + planPath + '&m=changeZY', { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await fetch(origin + '/api/init', { headers: { Cookie: cookie } })).status, 404);
    const paused = await fetch(origin + planPath + '&p_kcm=pause', { headers: { Cookie: cookie } });
    assert.equal(paused.status, 429);
    assert.equal(paused.headers.get('retry-after'), '9');
    const count = requests.length;
    assert.equal((await fetch(origin + planPath, { headers: { Cookie: cookie } })).status, 429);
    assert.equal(requests.length, count);
    const activeCookie = cookie;
    assert.equal((await post('/api/logout', {})).status, 200);
    assert.equal((await fetch(origin + planPath, { headers: { Cookie: activeCookie } })).status, 401);
  });
});

for (const handoff of ['unified-ticket', 'unified-password', 'unified-no-consent']) {
  test(`unified login uses at most one verification with ${handoff}`, async () => {
    await fixture(async (origin, requests) => {
      let cookie = '';
      async function post(path: string, body: object) {
        const reply = await fetch(origin + path, {
          method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
        });
        const next = reply.headers.get('set-cookie');
        if (next) cookie = next.split(';', 1)[0];
        return { status: reply.status, data: await reply.json() };
      }
      const trustDevice = handoff !== 'unified-no-consent';
      assert.equal((await post('/api/login/start', { userId: 'fixture-user', route: 'webvpn', trustDevice: true })).status, 400);
      const options = trustDevice ? { trustDevice, deviceId: '1234567890abcdef1234567890abcdef' } : {};
      const first = await post('/api/login/start', { userId: 'fixture-user', route: 'unified', ...options });
      assert.equal(first.data.unified, true);
      const password = (challenge: { id: string; publicKey: string }) => post('/api/login', {
        challengeId: challenge.id, ciphertext: '04' + sm.sm2.doEncrypt(secret, challenge.publicKey),
      });
      const waiting = await password(first.data.challenge);
      assert.equal(waiting.data.step, 'verify');
      const verified = await post('/api/2fa', { method: 'totp', code: '123456' });
      const final = verified.data.step === 'password' ? await password(verified.data.challenge) : verified;
      assert.equal(requests.filter(url => url.pathname.endsWith('/b/doubleAuth/login')).length, 2);
      assert.equal(requests.filter(url => url.pathname.endsWith('/b/doubleAuth/personal/saveFinger')).length, trustDevice ? 1 : 0);
      assert.doesNotMatch(JSON.stringify(final.data), /fixture-trust/);
      if (trustDevice) {
        assert.equal(final.status, 200, final.data.error);
        assert.equal(final.data.step, 'ready');
        assert.equal((await fetch(origin + '/app', { headers: { Cookie: cookie }, redirect: 'manual' })).status, 200);
        const status = await fetch(origin + '/api/status', { headers: { Cookie: cookie } }).then(r => r.json());
        assert.equal(status.loginMode, 'unified');
        assert.equal(status.verifiedCode, true);
        assert.doesNotMatch(JSON.stringify(status), /fixture-trust|fixture-user/);
      } else {
        assert.equal(final.status, 401);
        assert.match(final.data.error, /仍要求教务独立认证/);
        assert.equal((await fetch(origin + '/app', { headers: { Cookie: cookie }, redirect: 'manual' })).status, 303);
      }
    }, handoff);
  });
}

test('an unavailable direct login does not start WebVPN without explicit selection', async () => {
  await fixture(async (origin, requests) => {
    const response = await fetch(origin + '/api/login/start', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'fixture-user' }),
    });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /教务直连登录/);
    assert.deepEqual(requests.map(url => url.href), [XK + '/xklogin.do']);
  }, 'direct-unavailable');
});

for (const handoff of ['selection', 'self-return', 'invalid-self-return', 'blank-landing', 'indirect-ticket', 'homepage-redirect', 'recoverable', 'recoverable-existing', 'sso-recovery', 'direct-ticket-recovery', 'incomplete', 'expired', 'rejected-password', 'expired-methods']) {
  test(`handles the ${handoff} authentication response`, async () => {
    await fixture(async (origin, requests) => {
      let cookie = '';
      const post = async (path: string, body: object) => {
        const response = await fetch(origin + path, {
          method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
        });
        const next = response.headers.get('set-cookie');
        if (next) cookie = next.split(';', 1)[0];
        return response;
      };
      const start = await post('/api/login/start', { userId: 'fixture-user' }).then(response => response.json());
      assert.equal(start.service, 'selection');
      assert.doesNotMatch(JSON.stringify(start), /fixture-csrf/);
      const passwordResponse = await post('/api/login', {
        challengeId: start.challenge.id,
        ciphertext: '04' + sm.sm2.doEncrypt(secret, start.challenge.publicKey),
      });
      const verify = await passwordResponse.json();
      if (handoff === 'rejected-password' || handoff === 'expired-methods') {
        assert.equal(passwordResponse.status, 401);
        assert.equal(verify.restart, true);
        if (handoff === 'rejected-password') {
          assert.match(verify.error, /账号密码校验/);
          assert.ok(!requests.some(url => url.pathname === '/b/doubleAuth/login'));
        } else {
          assert.match(verify.error, /二次认证会话不可用/);
        }
        return;
      }
      assert.equal(verify.step, 'verify');
      assert.equal(verify.service, 'selection');
      const resumed = await fetch(origin + '/api/status', { headers: { Cookie: cookie } }).then(r => r.json());
      assert.deepEqual(resumed, { ...verify, webvpnVerified: false });
      const response = await post('/api/2fa', { method: 'totp', code: '123456' });
      const result = await response.json();
      if (handoff === 'sso-recovery' || handoff === 'direct-ticket-recovery') {
        assert.equal(response.status, 200, result.error);
        assert.equal(result.step, 'ready');
        assert.equal(requests.filter(url => url.pathname === '/b/doubleAuth/login').length, 2);
        assert.equal(requests.filter(url => url.pathname.endsWith('/auth/login/check')).length, 1);
        const viaWebVPN = handoff === 'sso-recovery';
        assert.equal(requests.filter(url => url.pathname.endsWith('/auth/login/checkSingle')).length, viaWebVPN ? 3 : 1);
        assert.ok(requests.some(url => url.pathname === (viaWebVPN ? XK_MOUNT : '') + '/welcome' && url.searchParams.get('ticket') === 'fixture'));
        if (!viaWebVPN) assert.ok(!requests.some(url => url.origin === VPN));
      } else if (['selection', 'self-return', 'blank-landing', 'indirect-ticket', 'homepage-redirect'].includes(handoff)) {
        assert.equal(response.status, 200);
        assert.equal(result.step, 'ready');
        assert.equal(result.semester, '2099-2100-1');
        assert.equal(requests.filter(url => url.pathname === '/welcome').length, 1);
        assert.equal(requests.filter(url => url.pathname === '/xklogin.do').length, 1);
        assert.ok(!requests.some(url => url.origin === VPN));
        assert.equal(requests.filter(url => url.pathname === '/b/doubleAuth/login').length, 2);
        assert.equal(requests.filter(url => url.origin === OAUTH).length, handoff === 'indirect-ticket' ? 1 : 0);
      } else {
        assert.equal(response.status, 502);
        assert.equal(result.reconnect, true);
        assert.match(result.error, /^验证码已通过/);
        if (handoff === 'invalid-self-return') {
          assert.match(result.error, /提交地址与当前会话不一致/);
          assert.ok(!requests.some(url => url.pathname === '/unexpected-form'));
        }
        if (handoff === 'expired' || handoff === 'recoverable') assert.match(result.error, /教务将已选课程请求重定向了/);
        const app = await fetch(origin + '/app', { headers: { Cookie: cookie }, redirect: 'manual' });
        assert.equal(app.status, 303);
        if (handoff === 'recoverable' || handoff === 'recoverable-existing') {
          const status = await fetch(origin + '/api/status', { headers: { Cookie: cookie } }).then(r => r.json());
          assert.equal(status.reconnect, true);
          const otpRequests = requests.filter(url => url.pathname === '/b/doubleAuth/login').length;
          const recovery = await post('/api/selection/reconnect', {});
          assert.equal(recovery.status, 200);
          assert.equal((await recovery.json()).step, 'ready');
          assert.equal(requests.filter(url => url.pathname === '/b/doubleAuth/login').length, otpRequests);
          assert.equal(requests.filter(url => url.pathname === '/xklogin.do').length, handoff === 'recoverable-existing' ? 1 : 2);
          assert.equal((await post('/api/selection/reconnect', {})).status, 409);
        }
      }
    }, handoff);
  });
}
