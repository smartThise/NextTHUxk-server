import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { CookieJar } from 'tough-cookie';
import type { Session } from './campus.ts';
import { createServer } from './server.ts';

interface Env {
  ASSETS: Fetcher;
  SESSIONS: DurableObjectNamespace<SelectionSessions>;
  CAMPUS_STATE_KEY: string;
  PUBLIC_ORIGIN?: string;
}

type SavedSession = Omit<Session, 'authBusy' | 'pending' | 'jar'> & {
  jar: ReturnType<CookieJar['serializeSync']>;
};

const CLEANUP_INTERVAL = 5 * 60_000;

export class SelectionSessions extends DurableObject<Env> {
  private readonly sessions = new Map<string, Session>();
  private readonly key: Buffer;
  private readonly handler: ReturnType<typeof httpServerHandler>;
  private cleanupScheduled = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.key = Buffer.from(env.CAMPUS_STATE_KEY ?? '', 'base64');
    if (this.key.byteLength !== 32) throw new Error('CAMPUS_STATE_KEY must be a base64-encoded 32-byte secret.');

    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT NOT NULL)');
    sql.exec('DELETE FROM sessions WHERE expires <= ?', Date.now());
    for (const row of sql.exec<{ id: string; payload: string }>('SELECT id, payload FROM sessions')) {
      try { this.sessions.set(row.id, this.restore(row.id, row.payload)); }
      catch { /* An unreadable session fails closed and remains eligible for expiration. */ }
    }

    this.handler = httpServerHandler(createServer({
      publicOrigin: env.PUBLIC_ORIGIN,
      scopeSecret: env.CAMPUS_STATE_KEY,
      readAsset: async filename => {
        const asset = await env.ASSETS.fetch(new Request('https://assets.invalid/' + filename));
        if (!asset.ok) throw new Error('Asset not found.');
        return new Uint8Array(await asset.arrayBuffer());
      },
      store: {
        sessions: this.sessions,
        save: session => sql.exec(
          'INSERT INTO sessions (id, expires, payload) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET expires = excluded.expires, payload = excluded.payload',
          session.id, session.expires, this.seal(session),
        ),
        delete: id => sql.exec('DELETE FROM sessions WHERE id = ?', id),
      },
    }));
  }

  private seal(session: Session) {
    const { authBusy, pending, jar, ...state } = session;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(session.id));
    const saved: SavedSession = { ...state, jar: jar.serializeSync() };
    const payload = Buffer.concat([cipher.update(JSON.stringify(saved), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), payload]).toString('base64');
  }

  private restore(id: string, sealed: string): Session {
    const bytes = Buffer.from(sealed, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const content = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    const saved = JSON.parse(content.toString('utf8')) as SavedSession;
    return { ...saved, jar: CookieJar.deserializeSync(saved.jar), authBusy: false, pending: 0 };
  }

  private async scheduleCleanup() {
    if (this.cleanupScheduled || !this.sessions.size) return;
    this.cleanupScheduled = true;
    try { await this.ctx.storage.setAlarm(Date.now() + CLEANUP_INTERVAL); }
    catch (error) {
      this.cleanupScheduled = false;
      throw error;
    }
  }

  async fetch(request: Request) {
    const response = await this.handler.fetch!(request, this.env, this.ctx);
    await this.scheduleCleanup();
    return response;
  }

  async alarm() {
    const now = Date.now();
    this.ctx.storage.sql.exec('DELETE FROM sessions WHERE expires <= ?', now);
    for (const [id, session] of this.sessions) if (session.expires <= now) this.sessions.delete(id);
    this.cleanupScheduled = false;
    await this.scheduleCleanup();
  }
}

export default {
  fetch(request: Request, env: Env) {
    return env.SESSIONS.getByName('selection').fetch(request);
  },
};
