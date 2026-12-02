import { createHash, randomUUID } from 'node:crypto';
import {drainCollectionDeliveries} from './collections/delivery.mjs';
import { buildWecomCard, buildWecomTestCard, cleanMeetingTitle, sendWecom, validateWecomWebhook } from './wecom.mjs';

const validUrl = (value, allowLocalHttp = true) => {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(allowLocalHttp && local && url.protocol === 'http:')) return null;
    if (url.username || url.password || url.hash) return null;
    return url.toString();
  } catch { return null; }
};

export function publicBaseUrl(value) {
  const normalized = validUrl(value, true);
  if (!normalized || new URL(normalized).search) throw new Error('invalid_public_base_url');
  return normalized.replace(/\/$/, '');
}

export function reserveWecomSlot(db, callbackUrl, now) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid');
  const digest = createHash('sha256').update(callbackUrl).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare('SELECT next_allowed_at FROM wecom_rate_limits WHERE webhook_hash=?').get(digest)?.next_allowed_at ?? 0;
    if (now < current) {
      db.exec('COMMIT');
      return { ok: false, retryAt: current };
    }
    db.prepare('INSERT INTO wecom_rate_limits(webhook_hash,next_allowed_at) VALUES(?,?) ON CONFLICT(webhook_hash) DO UPDATE SET next_allowed_at=excluded.next_allowed_at').run(digest, now + 3);
    db.exec('COMMIT');
    return { ok: true, reservedAt: now };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

export async function testWecom({ db, callbackUrl, baseUrl, fetchImpl = fetch, now = Math.floor(Date.now() / 1000) }) {
  let normalized;
  try { normalized = validateWecomWebhook(callbackUrl); } catch { return { status: 400, body: { ok: false, error: 'invalid' } }; }
  let normalizedBaseUrl;
  try { normalizedBaseUrl = publicBaseUrl(baseUrl); } catch { return { status: 400, body: { ok: false, error: 'invalid' } }; }
  const slot = reserveWecomSlot(db, normalized, now);
  if (!slot.ok) return { status: 429, body: { ok: false, error: 'rate_limited' } };
  const result = await sendWecom({ callbackUrl: normalized, payload: buildWecomTestCard({ baseUrl: normalizedBaseUrl }), fetchImpl });
  return result.ok ? { status: 200, body: { ok: true } } : { status: 502, body: { ok: false, error: result.code } };
}

const shareConfig = ({ days = 7, includeTranscript = false, allowDownload = false } = {}) => {
  if (!Number.isSafeInteger(days) || days < 1 || days > 365 || typeof includeTranscript !== 'boolean' || typeof allowDownload !== 'boolean') throw new Error('invalid');
  return { days, includeTranscript, allowDownload };
};

export function initializeSubscriptions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS meeting_subscriptions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    callback_token TEXT,
    status TEXT NOT NULL CHECK(status IN ('pending','approved','revoked')),
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS subscription_deliveries (
    event_id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES meeting_subscriptions(id),
    meeting_id TEXT NOT NULL REFERENCES meetings(id),
    meeting_generation INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    last_error TEXT,
    UNIQUE(subscription_id,meeting_id,meeting_generation)
  );`);
  const columns = new Set(db.prepare('PRAGMA table_info(meeting_subscriptions)').all().map(column => column.name));
  if (!columns.has('share_days')) db.exec('ALTER TABLE meeting_subscriptions ADD COLUMN share_days INTEGER NOT NULL DEFAULT 7 CHECK(share_days BETWEEN 1 AND 365)');
  if (!columns.has('include_transcript')) db.exec('ALTER TABLE meeting_subscriptions ADD COLUMN include_transcript INTEGER NOT NULL DEFAULT 0 CHECK(include_transcript IN (0,1))');
  if (!columns.has('allow_download')) db.exec('ALTER TABLE meeting_subscriptions ADD COLUMN allow_download INTEGER NOT NULL DEFAULT 0 CHECK(allow_download IN (0,1))');
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='meeting_subscriptions'").get();
  const marker = db.prepare("SELECT value FROM service_metadata WHERE key='subscription_schema'").get()?.value;
  const subscriptionColumns = () => new Set(db.prepare('PRAGMA table_info(meeting_subscriptions)').all().map(column => column.name));
  const expectedChannel = "channel TEXT NOT NULL DEFAULT 'webhook' CHECK(channel IN ('webhook','wecom'))".replace(/\s+/g, '');
  const normalizedTableSql = table?.sql?.replace(/\s+/g, '');
  const validChannelDefinition = ['(', ','].some(prefix => [',', ')'].some(suffix => normalizedTableSql?.includes(`${prefix}${expectedChannel}${suffix}`)));
  const hasChannel = subscriptionColumns().has('channel');
  if (marker !== undefined && marker !== '1') throw new Error('invalid_subscription_state');
  if (marker === undefined && hasChannel) throw new Error('invalid_subscription_state');
  if (marker === '1' && (!hasChannel || !validChannelDefinition ||
      db.prepare("SELECT 1 FROM meeting_subscriptions WHERE channel IS NULL OR channel NOT IN ('webhook','wecom') LIMIT 1").get())) throw new Error('invalid_subscription_state');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!hasChannel) db.exec("ALTER TABLE meeting_subscriptions ADD COLUMN channel TEXT NOT NULL DEFAULT 'webhook' CHECK(channel IN ('webhook','wecom'))");
    db.exec(`CREATE TABLE IF NOT EXISTS wecom_rate_limits(webhook_hash TEXT PRIMARY KEY,next_allowed_at INTEGER NOT NULL CHECK(next_allowed_at>=0));
      INSERT INTO service_metadata(key,value) VALUES('subscription_schema','1') ON CONFLICT(key) DO UPDATE SET value='1';`);
    const deliveryColumns = new Set(db.prepare('PRAGMA table_info(subscription_deliveries)').all().map(column => column.name));
    const preFreezeRetryMigration = marker === undefined && !deliveryColumns.has('payload_json') && !deliveryColumns.has('share_expires_at');
    for (const [name, definition] of [['payload_json', 'TEXT'], ['share_expires_at', 'INTEGER'], ['failed_at', 'INTEGER']]) {
      if (!deliveryColumns.has(name)) db.exec(`ALTER TABLE subscription_deliveries ADD COLUMN ${name} ${definition}`);
    }
    if (preFreezeRetryMigration) db.prepare(`UPDATE subscription_deliveries SET attempts=0,next_attempt_at=0,last_error=NULL,payload_json=NULL,share_expires_at=NULL
      WHERE delivered_at IS NULL AND failed_at IS NULL AND attempts>0 AND payload_json IS NULL`).run();
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

export class SubscriptionStore {
  constructor(db) { this.db = db; }
  apply(name, callbackUrl, callbackToken = null, now = Math.floor(Date.now() / 1000)) {
    const url = validUrl(callbackUrl);
    if (typeof name !== 'string' || !name.trim() || name.length > 100 || !url ||
        (callbackToken !== null && (typeof callbackToken !== 'string' || callbackToken.length < 16 || callbackToken.length > 512 || /\s/.test(callbackToken))) ||
        !Number.isSafeInteger(now) || now < 0) throw new Error('invalid');
    const id = randomUUID();
    this.db.prepare("INSERT INTO meeting_subscriptions(id,name,callback_url,callback_token,status,created_at) VALUES(?,?,?,?,'pending',?)")
      .run(id, name.trim(), url, callbackToken, now);
    return { id, status: 'pending' };
  }
  createWecom({ name, callbackUrl, days = 7, includeTranscript = false, allowDownload = false, mode = 'legacy', now = Math.floor(Date.now() / 1000) }) {
    if(!['legacy','collections'].includes(mode)||(mode==='legacy'&&this.db.prepare("SELECT value FROM service_metadata WHERE key='collections_mode'").get()?.value==='on'))throw Error('configure_collection_wecom_required');
    const url = validateWecomWebhook(callbackUrl), share = shareConfig({ days, includeTranscript, allowDownload });
    if (typeof name !== 'string' || !name.trim() || name.length > 100 || !Number.isSafeInteger(now) || now < 0) throw new Error('invalid');
    const id = randomUUID();
    this.db.prepare("INSERT INTO meeting_subscriptions(id,name,callback_url,status,created_at,reviewed_at,share_days,include_transcript,allow_download,channel) VALUES(?,?,?,'approved',?,?,?,?,?,'wecom')")
      .run(id, name.trim(), url, now, now, share.days, share.includeTranscript ? 1 : 0, share.allowDownload ? 1 : 0);
    if(mode==='collections')this.db.prepare("UPDATE meeting_subscriptions SET collection_mode='collections',collection_capability=1 WHERE id=?").run(id);
    return { id, status: 'approved', channel: 'wecom', ...share };
  }
  wecomTarget(id) {
    const row = this.db.prepare("SELECT id,callback_url AS callbackUrl FROM meeting_subscriptions WHERE id=? AND channel='wecom' AND status='approved'").get(id);
    if (!row) throw new Error('not_found');
    return row;
  }
  list() {
    return this.db.prepare('SELECT id,name,callback_url AS callbackUrl,status,channel,collection_mode AS mode,collection_capability AS capabilityConfirmed,share_days AS days,include_transcript AS includeTranscript,allow_download AS allowDownload,created_at AS createdAt,reviewed_at AS reviewedAt FROM meeting_subscriptions ORDER BY created_at,rowid').all()
      .map(row => ({ ...row, callbackUrl: row.channel === 'wecom' ? 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send' : row.callbackUrl, includeTranscript: Boolean(row.includeTranscript), allowDownload: Boolean(row.allowDownload) }));
  }
  review(id, approve, now = Math.floor(Date.now() / 1000), config = {}) {
    if (typeof id !== 'string' || !Number.isSafeInteger(now) || now < 0) throw new Error('invalid');
    const share = shareConfig(config), status = approve ? 'approved' : 'revoked';
    if(approve&&this.db.prepare("SELECT value FROM service_metadata WHERE key='collections_mode'").get()?.value==='on'&&!this.db.prepare("SELECT 1 FROM meeting_subscriptions WHERE id=? AND collection_mode='collections' AND collection_capability=1").get(id))throw Error('capability_required');
    const result = this.db.prepare("UPDATE meeting_subscriptions SET status=?,reviewed_at=?,share_days=?,include_transcript=?,allow_download=? WHERE id=? AND status='pending'")
      .run(status, now, share.days, share.includeTranscript ? 1 : 0, share.allowDownload ? 1 : 0, id);
    if (!result.changes) throw new Error('not_found');
    if (!approve) this.db.prepare('DELETE FROM subscription_deliveries WHERE subscription_id=? AND delivered_at IS NULL AND failed_at IS NULL').run(id);
    return { id, status, ...share };
  }
  updateShareConfig(id, config) {
    if (typeof id !== 'string') throw new Error('invalid');
    const current = this.db.prepare("SELECT share_days AS days,include_transcript AS includeTranscript,allow_download AS allowDownload FROM meeting_subscriptions WHERE id=? AND status='approved'").get(id);
    if (!current) throw new Error('not_found');
    const share = shareConfig({ days: current.days, includeTranscript: Boolean(current.includeTranscript), allowDownload: Boolean(current.allowDownload), ...config });
    this.db.prepare("UPDATE meeting_subscriptions SET share_days=?,include_transcript=?,allow_download=? WHERE id=?")
      .run(share.days, share.includeTranscript ? 1 : 0, share.allowDownload ? 1 : 0, id);
    return { id, status: 'approved', ...share };
  }
  revoke(id, now = Math.floor(Date.now() / 1000)) {
    if (typeof id !== 'string' || !Number.isSafeInteger(now) || now < 0) throw new Error('invalid');
    const result = this.db.prepare("UPDATE meeting_subscriptions SET status='revoked',reviewed_at=? WHERE id=? AND status='approved'").run(now, id);
    if (!result.changes) throw new Error('not_found');
    this.db.prepare('DELETE FROM subscription_deliveries WHERE subscription_id=? AND delivered_at IS NULL AND failed_at IS NULL').run(id);
    return { id, status: 'revoked' };
  }
  deliveries() {
    return this.db.prepare('SELECT event_id AS eventId,subscription_id AS subscriptionId,meeting_id AS meetingId,meeting_generation AS meetingGeneration,attempts,delivered_at AS deliveredAt,failed_at AS failedAt,last_error AS lastError FROM subscription_deliveries ORDER BY created_at,event_id').all();
  }
}

export function queueSubscriptionDeliveries(db, meetingId, generation, now = Math.floor(Date.now() / 1000)) {
  if(db.prepare('SELECT 1 FROM superseded_recordings WHERE recording_id=?').get(meetingId))return;
  const subscriptions = db.prepare("SELECT id FROM meeting_subscriptions WHERE status='approved'").all();
  for (const subscription of subscriptions) {
    db.prepare(`INSERT OR IGNORE INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at)
      VALUES(?,?,?,?,?)`).run(randomUUID(), subscription.id, meetingId, generation, now);
  }
}

function materializeDelivery(store, row, baseUrl, now) {
  return store.live([row.meeting_id],() => {
    const existing = store.db.prepare('SELECT payload_json,share_expires_at FROM subscription_deliveries WHERE event_id=?').get(row.event_id);
    const subscription = store.db.prepare("SELECT * FROM meeting_subscriptions WHERE id=? AND status='approved'").get(row.subscription_id);
    if (!subscription) return null;
    store.db.prepare("INSERT OR IGNORE INTO delivered_sources(subscription_id,source_type,source_id) VALUES(?,'recording',?)").run(row.subscription_id,row.meeting_id);
    if (existing?.payload_json) {
      const saved = JSON.parse(existing.payload_json);
      return { channel: subscription.channel, callbackUrl: subscription.callback_url, headers: saved.headers, body: saved.body, shareExpiresAt: existing.share_expires_at };
    }
    const share = store.createShareInTransaction(row.meeting_id, Boolean(subscription.include_transcript), subscription.share_days, now, Boolean(subscription.allow_download));
    const shareUrl = `${baseUrl}/share#${share.token}`;
    const meeting = store.db.prepare("SELECT completed_at,CASE WHEN json_valid(minutes) AND json_type(minutes,'$.meeting.topic')='text' THEN json_extract(minutes,'$.meeting.topic') ELSE NULL END AS title FROM meetings WHERE id=?").get(row.meeting_id);
    const completedAt = meeting.completed_at ?? now;
    let payload, headers = { 'content-type': 'application/json' };
    if (subscription.channel === 'wecom') {
      payload = buildWecomCard({ title: meeting.title, meetingId: row.meeting_id, completedAt, shareUrl, shareExpiresAt: share.expiresAt });
    } else {
      payload = { event: 'meeting.minutes.completed', eventId: row.event_id, meetingId: row.meeting_id, title: cleanMeetingTitle(meeting.title, row.meeting_id), completedAt, shareUrl, shareExpiresAt: share.expiresAt };
      if (subscription.allow_download) payload.downloadUrls = { minutes: `${baseUrl}/share/download/minutes`, transcript: `${baseUrl}/share/download/transcript` };
      if (subscription.callback_token) headers.authorization = `Bearer ${subscription.callback_token}`;
    }
    const frozen = { headers, body: JSON.stringify(payload) };
    store.db.prepare('UPDATE subscription_deliveries SET payload_json=?,share_expires_at=? WHERE event_id=?').run(JSON.stringify(frozen), share.expiresAt, row.event_id);
    return { channel: subscription.channel, callbackUrl: subscription.callback_url, ...frozen, shareExpiresAt: share.expiresAt };
  });
}

async function sendMaterialized(materialized, fetchImpl, timeoutMs) {
  if (materialized.channel === 'wecom') return sendWecom({ callbackUrl: materialized.callbackUrl, payload: JSON.parse(materialized.body), fetchImpl, timeoutMs });
  try {
    const response = await fetchImpl(materialized.callbackUrl, { method: 'POST', headers: materialized.headers, body: materialized.body, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    return response.ok ? { ok: true } : { ok: false, code: `http_${response.status}`, retryable: response.status === 408 || response.status === 429 || response.status >= 500 };
  } catch (error) {
    return { ok: false, code: error?.name === 'AbortError' ? 'timeout' : 'network_error', retryable: true };
  }
}

async function deliver(store, baseUrl, row, fetchImpl, timeoutMs, now) {
  let delivery;try{delivery=materializeDelivery(store,row,baseUrl,now())}catch(e){if(['content_unavailable','not_found'].includes(e.code))return;throw e}
  if (!delivery) {
    store.db.prepare('DELETE FROM subscription_deliveries WHERE event_id=?').run(row.event_id);
    return;
  }
  if (now() >= delivery.shareExpiresAt) {
    store.db.prepare("UPDATE subscription_deliveries SET failed_at=?,last_error='share_expired',payload_json=NULL WHERE event_id=?").run(now(), row.event_id);
    return;
  }
  if (delivery.channel === 'wecom' && !reserveWecomSlot(store.db, delivery.callbackUrl, now()).ok) return;
  const result = await sendMaterialized(delivery, fetchImpl, timeoutMs);
  if (result.ok) {
    store.db.prepare('UPDATE subscription_deliveries SET delivered_at=?,last_error=NULL,payload_json=NULL WHERE event_id=?').run(now(), row.event_id);
  } else if (!result.retryable) {
    store.db.prepare('UPDATE subscription_deliveries SET attempts=?,failed_at=?,last_error=?,payload_json=NULL WHERE event_id=?').run(row.attempts + 1, now(), result.code, row.event_id);
  } else {
    const attempts = row.attempts + 1;
    store.db.prepare('UPDATE subscription_deliveries SET attempts=?,next_attempt_at=?+?,last_error=? WHERE event_id=?')
      .run(attempts, now(), Math.min(300, 5 * 2 ** Math.min(attempts - 1, 6)), result.code, row.event_id);
  }
}

export async function drainSubscriptions(store, { baseUrl, fetchImpl = fetch, timeoutMs = 10000, limit = 20, now = () => Math.floor(Date.now() / 1000) } = {}) {
  if(!baseUrl)return drainCollectionDeliveries(store,{baseUrl:null,fetchImpl,timeoutMs,limit,now});
  const normalized = publicBaseUrl(baseUrl);
  const rows = store.db.prepare(`SELECT d.event_id,d.subscription_id,d.meeting_id,d.attempts
    FROM subscription_deliveries d JOIN meeting_subscriptions s ON s.id=d.subscription_id
    JOIN meetings m ON m.id=d.meeting_id
    WHERE d.delivered_at IS NULL AND d.failed_at IS NULL AND d.next_attempt_at<=?
      AND s.status='approved' AND m.state='completed' AND m.minutes IS NOT NULL
    ORDER BY d.created_at,d.event_id LIMIT ?`).all(now(), limit);
  for (const row of rows) await deliver(store, normalized, row, fetchImpl, timeoutMs, now);
  return rows.length + await drainCollectionDeliveries(store,{baseUrl:normalized,fetchImpl,timeoutMs,limit,now});
}

export function startSubscriptionWorker(store, { baseUrl = null, intervalMs = 3000, onError = () => {}, ...options } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new Error('invalid_interval');
  let active = false, stopped = false;
  const tick = async () => {
    if (active || stopped) return;
    active = true;
    try { await drainSubscriptions(store, { baseUrl, ...options }); }
    catch { onError('subscription_delivery_failed'); }
    finally { active = false; }
  };
  void tick();
  const timer = setInterval(tick, intervalMs);
  return async () => { stopped = true; clearInterval(timer); while (active) await new Promise(resolve => setTimeout(resolve, 5)); };
}
