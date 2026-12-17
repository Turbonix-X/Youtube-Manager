// ===== YouTube Subscription Tracker — Cloudflare Worker =====
// 1) Lit les flux RSS de YouTube (gratuits, sans clé, sans quota) pour ton site.
// 2) Vérifie tes chaînes chaque minute et t'envoie des notifications push,
//    même quand le site est fermé.
//
// Réglages à faire une fois dans Cloudflare (voir Réglages du site) :
//   - Liaison KV nommée  MONFIL   (pour retenir tes abonnements aux notifs)
//   - Déclencheur Cron   * * * * * (toutes les minutes)
//
// GET  ?ping                     -> test
// GET  ?resolve=@nom ou lien     -> infos d'une chaîne
// GET  ?channels=UC..,UC..       -> dernières vidéos (40 chaînes max par appel)
// GET  ?vapid                    -> clé publique pour les notifications
// POST ?subscribe / ?sync / ?unsubscribe / ?test

const MAX_CHANNELS = 40;   // limite du plan gratuit : 50 requêtes sortantes par appel
const CRON_BATCH = 30;     // chaînes vérifiées par minute (on tourne si tu en as plus)
const MAX_PUSH = 12;       // notifications envoyées au maximum par minute
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; MonFil/2.0)',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
  'Cookie': 'CONSENT=YES+1; SOCS=CAI',
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });
    const q = new URL(request.url).searchParams;
    try {
      if (q.has('ping')) return json({ ok: true, push: !!env.MONFIL });
      if (q.has('resolve')) return json(await resolveChannel(q.get('resolve')));
      if (q.has('channels')) {
        const ids = cleanIds(q.get('channels').split(',')).slice(0, MAX_CHANNELS);
        const out = {};
        await Promise.all(ids.map(async id => {
          try { out[id] = await fetchFeed(id); } catch (e) { out[id] = { error: e.message }; }
        }));
        return json(out);
      }
      if (q.has('vapid')) {
        needKV(env);
        return json({ key: (await ensureVapid(env)).pub });
      }
      if (request.method === 'POST') {
        needKV(env);
        const body = await request.json().catch(() => ({}));
        if (q.has('subscribe')) return json(await subscribe(env, body));
        if (q.has('sync')) return json(await sync(env, body));
        if (q.has('unsubscribe')) return json(await unsubscribe(env, body));
        if (q.has('test')) return json(await testPush(env, body));
      }
      return json({ error: 'Requête inconnue' }, 400);
    } catch (e) {
      return json({ error: e.message }, e.status || 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env));
  },
};

/* ---------- Outils ---------- */
function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
function fail(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }
function needKV(env) {
  if (!env.MONFIL) fail('Notifications pas configurées : ajoute la liaison KV « MONFIL » au worker (voir Réglages du site)', 501);
}
const cleanIds = list => [...new Set((list || []).map(s => String(s).trim()).filter(s => /^UC[\w-]{22}$/.test(s)))].slice(0, 500);
const enc = s => new TextEncoder().encode(s);
function concat(...parts) {
  const arrs = parts.map(p => p instanceof Uint8Array ? p : new Uint8Array(p));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
function b64u(bytes) {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  s += '='.repeat((4 - s.length % 4) % 4);
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
async function kvGet(env, key, def) { return (await env.MONFIL.get(key, 'json')) ?? def; }
async function kvPut(env, key, val) { await env.MONFIL.put(key, JSON.stringify(val)); }

/* ---------- YouTube (RSS) ---------- */
function decode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)); return m ? decode(m[1]).trim() : ''; };

export function parseFeed(xml) {
  const parts = xml.split('<entry>');
  const videos = [];
  for (const part of parts.slice(1)) {
    const e = part.split('</entry>')[0];
    const id = tag(e, 'yt:videoId');
    if (!id) continue;
    videos.push({ id, title: tag(e, 'title'), date: tag(e, 'published'), thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` });
  }
  return { title: tag(parts[0], 'title'), videos };
}
async function fetchFeed(id) {
  const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}&_=${Date.now()}`, { headers: HEADERS });
  if (!r.ok) throw new Error('YouTube a répondu ' + r.status);
  return parseFeed(await r.text());
}
export function channelFromPage(html) {
  const id = (html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/) ||
              html.match(/"externalId":"(UC[\w-]{22})"/) ||
              html.match(/"channelId":"(UC[\w-]{22})"/) || [])[1];
  const title = (html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1];
  const thumb = (html.match(/<meta property="og:image" content="([^"]*)"/) || [])[1];
  return { id, title: title ? decode(title) : '', thumb: thumb ? decode(thumb) : '' };
}
async function resolveChannel(input) {
  input = (input || '').trim();
  const id = (input.match(/(UC[\w-]{22})/) || [])[1];
  let info = { id, title: '', thumb: '' };
  if (!id) {
    const m = input.match(/youtube\.com\/((?:@|c\/|user\/)[^\/?#\s]+)/);
    const path = m ? m[1] : '@' + input.replace(/^@/, '');
    const r = await fetch('https://www.youtube.com/' + path, { headers: HEADERS });
    if (r.status === 404) fail('Chaîne introuvable', 404);
    if (!r.ok) fail('YouTube a répondu ' + r.status, 502);
    info = channelFromPage(await r.text());
    if (!info.id) fail('Chaîne introuvable', 404);
  }
  if (!info.title) { try { info.title = (await fetchFeed(info.id)).title; } catch (e) {} }
  if (!info.title) fail('Chaîne introuvable', 404);
  return info;
}

/* ---------- Abonnements aux notifications ---------- */
async function ensureVapid(env) {
  let v = await kvGet(env, 'vapid', null);
  if (v) return v;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  v = {
    pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))),
    jwk: await crypto.subtle.exportKey('jwk', kp.privateKey),
  };
  await kvPut(env, 'vapid', v);
  return v;
}
async function subscribe(env, body) {
  const s = body.subscription || {};
  if (!/^https:\/\//.test(s.endpoint || '') || !s.keys?.p256dh || !s.keys?.auth) fail('Abonnement invalide');
  const subs = (await kvGet(env, 'subs', [])).filter(x => x.endpoint !== s.endpoint);
  subs.push({
    endpoint: s.endpoint,
    keys: { p256dh: s.keys.p256dh, auth: s.keys.auth },
    channels: cleanIds(body.channels),
    site: /^https:\/\//.test(body.site || '') ? body.site : '',
  });
  await kvPut(env, 'subs', subs.slice(-20));
  return { ok: true };
}
async function sync(env, body) {
  const subs = await kvGet(env, 'subs', []);
  const sub = subs.find(x => x.endpoint === body.endpoint);
  if (!sub) fail('Abonnement introuvable : réactive les notifications', 404);
  const ch = cleanIds(body.channels);
  if (ch.join() !== sub.channels.join()) { sub.channels = ch; await kvPut(env, 'subs', subs); }
  return { ok: true };
}
async function unsubscribe(env, body) {
  const subs = await kvGet(env, 'subs', []);
  const left = subs.filter(x => x.endpoint !== body.endpoint);
  if (left.length !== subs.length) await kvPut(env, 'subs', left);
  return { ok: true };
}
async function testPush(env, body) {
  const [subs, vapid] = await Promise.all([kvGet(env, 'subs', []), kvGet(env, 'vapid', null)]);
  const sub = subs.find(x => x.endpoint === body.endpoint);
  if (!sub || !vapid) fail('Abonnement introuvable : réactive les notifications', 404);
  const r = await sendPush(vapid, sub, { title: 'Sub Tracker 🔔', body: 'Les notifications marchent !', url: sub.site, tag: 'test' });
  if (!r.ok) fail('Le service de notifications a refusé (' + r.status + ') : ' + (await r.text()).slice(0, 120), 502);
  return { ok: true };
}

/* ---------- Vérification chaque minute ---------- */
export async function runCron(env) {
  if (!env.MONFIL) return;
  const [subs, vapid, last] = await Promise.all([kvGet(env, 'subs', []), kvGet(env, 'vapid', null), kvGet(env, 'last', {})]);
  if (!subs.length || !vapid) return;
  const all = [...new Set(subs.flatMap(s => s.channels))];
  if (!all.length) return;

  const groups = Math.ceil(all.length / CRON_BATCH);
  const slot = Math.floor(Date.now() / 60000) % groups;
  const batch = all.slice(slot * CRON_BATCH, (slot + 1) * CRON_BATCH);

  const news = [];
  let changed = false;
  await Promise.all(batch.map(async id => {
    let feed;
    try { feed = await fetchFeed(id); } catch (e) { return; }
    const ids = feed.videos.map(v => v.id);
    if (!ids.length) return;
    const prev = last[id];
    if (prev) {
      const known = new Set(prev);
      for (const v of feed.videos) {
        if (!known.has(v.id) && Date.now() - new Date(v.date) < 3 * 86400000) news.push({ ...v, ch: id, chTitle: feed.title });
      }
    }
    const merged = [...new Set([...ids, ...(prev || [])])].slice(0, 30);
    if (!prev || merged.join() !== prev.join()) { last[id] = merged; changed = true; }
  }));

  if (changed) {
    for (const id in last) if (!all.includes(id)) delete last[id];
    await kvPut(env, 'last', last);
  }
  if (!news.length) return;
  news.sort((a, b) => new Date(b.date) - new Date(a.date));

  let budget = MAX_PUSH;
  const dead = [];
  for (const sub of subs) {
    const mine = news.filter(v => sub.channels.includes(v.ch));
    if (!mine.length || budget <= 0) continue;
    const msgs = mine.length <= 3
      ? mine.map(v => ({ title: v.chTitle + ' a publié', body: v.title, url: 'https://www.youtube.com/watch?v=' + v.id, icon: v.thumb, tag: v.id }))
      : [{ title: mine.length + ' nouvelles vidéos', body: mine.slice(0, 4).map(v => v.chTitle + ' : ' + v.title).join('\n'), url: sub.site, tag: 'groupe' }];
    for (const m of msgs) {
      if (budget-- <= 0) break;
      try {
        const r = await sendPush(vapid, sub, m);
        if (r.status === 404 || r.status === 410) { dead.push(sub.endpoint); break; }
      } catch (e) {}
    }
  }
  if (dead.length) await kvPut(env, 'subs', subs.filter(s => !dead.includes(s.endpoint)));
}

/* ---------- Web Push (VAPID + chiffrement aes128gcm) ---------- */
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
export async function vapidJwt(vapid, aud, site) {
  const header = b64u(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const sub = /^https:\/\//.test(site || '') ? new URL(site).origin : 'mailto:monfil@example.com';
  const claims = b64u(enc(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })));
  const key = await crypto.subtle.importKey('jwk', vapid.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(header + '.' + claims)));
  return header + '.' + claims + '.' + b64u(sig);
}
export async function encryptPayload(keys, plaintext) {
  const uaPub = unb64u(keys.p256dh);
  const auth = unb64u(keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat(enc('WebPush: info\0'), uaPub, asPub, [1]));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc('Content-Encoding: aes128gcm\0'), [1]))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc('Content-Encoding: nonce\0'), [1]))).slice(0, 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, [2])));
  const header = new Uint8Array(86);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPub, 21);
  return concat(header, ct);
}
async function sendPush(vapid, sub, payload) {
  const jwt = await vapidJwt(vapid, new URL(sub.endpoint).origin, sub.site);
  const body = await encryptPayload(sub.keys, enc(JSON.stringify(payload)));
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `vapid t=${jwt}, k=${vapid.pub}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '86400',
      'Urgency': 'high',
    },
    body,
  });
}
