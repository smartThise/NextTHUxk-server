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
const secret = 'anonymous-fixture';
const keys = [sm.sm2.generateKeyPairHex(), sm.sm2.generateKeyPairHex()];
const response = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const keyPage = (stage: number) => response(`<span id="sm2publicKey">${keys[stage].publicKey}</span>`);
const landing = '<a href="?p_xnxq=2099-2100-1">本科生选课</a>';

async function fixture(fn: (origin: string, requests: URL[]) => Promise<void>) {
  const requests: URL[] = [];
  let stage = 0;
  let verified = false;
  let pause = false;
  const fetchUpstream: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push(url);
    const fields = new URLSearchParams(String(init?.body || ''));
    const headers = new Headers(init?.headers);
    if (url.origin === VPN && url.pathname === '/login') {
      return new Response(null, { status: 302, headers: { Location: OAUTH + '/start', 'set-cookie': 'vpn_only=mock; Secure; Path=/' } });
    }
    if (url.origin === OAUTH && url.pathname === '/start') {
      assert.doesNotMatch(headers.get('cookie') || '', /vpn_only=/);
      return new Response(null, { status: 302, headers: { Location: ID + '/form' } });
    }
    if (url.origin === ID && url.pathname === '/form') return keyPage(0);
    if (url.origin === ID && url.pathname.endsWith('/auth/login/check')) {
      assert.doesNotMatch(headers.get('cookie') || '', /vpn_only=/);
      assert.equal(fields.get('i_user'), 'fixture-user');
      const encrypted = fields.get('i_pass') || '';
      assert.notEqual(encrypted, secret);
      assert.equal(sm.sm2.doDecrypt(encrypted.slice(2), keys[stage].privateKey), secret);
      if (!stage) { stage++; return response('需要二次认证'); }
      verified = true;
      return response(`登录成功 <a href="${XK}/welcome">继续</a>`);
    }
    if (url.origin === ID && url.pathname === '/b/doubleAuth/login') {
      if (fields.get('action') === 'FIND_APPROACHES') return Response.json({ result: 'success', object: { hasTotp: true } });
      assert.equal(fields.get('action'), 'VERITY_TOTP_CODE');
      return fields.get('vericode') === '123456'
        ? Response.json({ result: 'success', object: { redirectUrl: '/after-otp' } })
        : Response.json({ result: 'failure' });
    }
    if (url.origin === ID && url.pathname === '/after-otp') return response(`登录成功 <a href="${VPN}/callback">继续</a>`);
    if (url.origin === VPN && url.pathname === '/callback') {
      assert.match(headers.get('cookie') || '', /vpn_only=mock/);
      return response('WebVPN fixture');
    }
    if (url.origin === XK && url.pathname === '/xklogin.do') return verified ? response(landing) : keyPage(1);
    if (url.origin === XK && url.pathname === '/welcome') return response(landing, { 'set-cookie': 'school_only=mock; Secure; Path=/' });
    if (url.origin === XK && url.pathname === '/xkBks.vxkBksXkbBs.do') {
      assert.match(headers.get('cookie') || '', /school_only=mock/);
      assert.doesNotMatch(headers.get('cookie') || '', /vpn_only=|nx_session=/);
      assert.equal(fields.get('m'), 'changeZY');
      return response('<script>showMsg("该修改志愿成功")</script><p>学分上限</p>');
    }
    if (url.origin === XK && url.pathname === '/xkBks.vxkBksJxjhBs.do') {
      if (pause) throw new Error('The application failed to respect Retry-After');
      if (url.searchParams.get('p_kcm') === 'pause') {
        pause = true;
        return new Response('too many requests', { status: 429, headers: { 'retry-after': '9' } });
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

test('fresh login and 2FA bind two encrypted challenges to an isolated session', async () => {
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
    const first = await post('/api/login/start', { userId: 'fixture-user' }).then(r => r.json());
    assert.equal(first.step, 'password');
    assert.equal(first.challenge.publicKey, keys[0].publicKey);
    const encrypted = (key: string) => '04' + sm.sm2.doEncrypt(secret, key);
    assert.equal((await post('/api/login', { challengeId: first.challenge.id, password: secret })).status, 400);
    const otp = await post('/api/login', { challengeId: first.challenge.id, ciphertext: encrypted(first.challenge.publicKey) }).then(r => r.json());
    assert.deepEqual(otp, { step: 'verify', challenge: null, methods: ['totp'] });
    assert.equal((await post('/api/2fa', { method: 'totp', code: '654321' })).status, 401);
    const second = await post('/api/2fa', { method: 'totp', code: '123456' }).then(r => r.json());
    assert.equal(second.step, 'password');
    assert.equal(second.challenge.publicKey, keys[1].publicKey);
    assert.equal((await post('/api/login', { challengeId: first.challenge.id, ciphertext: encrypted(second.challenge.publicKey) })).status, 409);
    const ready = await post('/api/login', { challengeId: second.challenge.id, ciphertext: encrypted(second.challenge.publicKey) }).then(r => r.json());
    assert.equal(ready.step, 'ready');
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
    assert.equal(requests.filter(url => url.pathname === '/xkBks.vxkBksXkbBs.do').length, 1);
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
