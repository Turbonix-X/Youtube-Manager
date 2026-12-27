// ===== YouTube Subscription Tracker — Cloudflare Worker =====
// 1) Lit les flux RSS de YouTube (gratuits, sans clé, sans quota) pour ton site.
// 2) Vérifie tes chaînes chaque minute et t'envoie des notifications push,
//    même quand le site est fermé.
//
// Réglages à faire une fois dans Cloudflare (voir Réglages du site) :
//   - Liaison KV nommée  MONFIL   (pour retenir tes abonnements aux notifs)
//   - Déclencheur Cron   * * * * * (toutes les minutes)
//   - Liaison Workers AI nommée  AI  (optionnel : pour le filtre IA)
//
// Notifications instantanées : le worker s'abonne au service de YouTube (WebSub, pubsubhubbub.appspot.com)
// qui le prévient dès qu'une vidéo sort. La lecture des flux chaque minute reste en secours.
//
// GET  ?ping                     -> test
// GET  ?resolve=@nom ou lien     -> infos d'une chaîne
// GET  ?channels=UC..,UC..       -> dernières vidéos (40 chaînes max par appel)
// GET  ?vapid                    -> clé publique pour les notifications
// POST ?subscribe / ?sync / ?unsubscribe / ?test / ?ai
// Synchro entre appareils : POST ?acctnew / ?acctsave / ?acctrevoke, GET ?acctget=CODE
//
// Compatibilité : le site (version du 26 déc. 2026 et après) demande ce worker en version 12 minimum.
// Ordre conseillé : recoller d'abord ce worker, puis rouvrir le site.

const VERSION = 13;          // le site vérifie ce numéro pour savoir si ton worker est à jour
const MAX_CHANNELS = 24;   // 2 lectures par chaîne (vidéos + lives) ; le plan gratuit autorise 50 requêtes sortantes par appel
const CRON_BATCH = 16;     // chaînes vérifiées par minute (on tourne si tu en as plus)
const MAX_PUSH = 6;        // notifications envoyées au maximum par minute
const MAX_AI = 4;          // appels à l'IA au maximum par minute (vérification automatique)
// le plus intelligent d'abord (70B), puis des modèles plus petits si celui-ci ne répond pas
const AI_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct-fast', '@cf/meta/llama-3.1-8b-instruct'];
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; MonFil/2.0)',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
  'Cookie': 'CONSENT=YES+1; SOCS=CAI',
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });
    const url = new URL(request.url);
    const q = url.searchParams;
    try {
      if (q.has('websub')) return await websub(request, env, q);
      if (env.MONFIL && (q.has('ping') || q.has('subscribe') || q.has('sync'))) await rememberSelf(env, url.origin);
      if (q.has('ping')) {
        let instant = 0;
        if (env.MONFIL) { const ws = await kvGet(env, 'websub', {}); instant = Object.values(ws).filter(t => t > Date.now() + 3600000).length; }
        return json({ ok: true, v: VERSION, push: !!env.MONFIL, ai: !!env.AI, cron: env.MONFIL ? await kvGet(env, 'cronSeen', 0) : 0, instant });
      }
      if (q.has('resolve')) return json(await resolveChannel(q.get('resolve')));
      if (q.has('channels')) {
        const ids = cleanIds(q.get('channels').split(',')).slice(0, MAX_CHANNELS);
        const out = {};
        const ws = env.MONFIL ? await kvGet(env, 'websub', {}) : {};
        await Promise.all(ids.map(async id => {
          try { out[id] = await fetchFeed(id, true, ws[id] > Date.now() + 3600000); } catch (e) { out[id] = { error: e.message }; }
        }));
        // ajoute les vidéos annoncées à l'instant par YouTube qui ne sont pas encore dans son flux
        if (env.MONFIL) {
          const inst = await kvGet(env, 'instant', {});
          for (const id of ids) if (inst[id] && out[id] && !out[id].error) {
            const have = new Set(out[id].videos.map(v => v.id));
            out[id].videos = [...inst[id].filter(v => !have.has(v.id)), ...out[id].videos];
          }
        }
        return json(out);
      }
      if (q.has('acctget')) {
        needKV(env);
        const code = cleanCode(q.get('acctget'));
        const acc = code && await kvGet(env, 'acc:' + code, null);
        if (!acc) fail('Code de synchro introuvable ou révoqué', 404);
        if (acc.data && 'apiKey' in acc.data) { delete acc.data.apiKey; await kvPut(env, 'acc:' + code, acc); }   // migration : la clé Google ne voyage plus
        return json({ data: acc.data, updated: acc.updated, rev: acc.rev || 0 });
      }
      if (q.has('vapid')) {
        needKV(env);
        return json({ key: (await ensureVapid(env)).pub });
      }
      if (request.method === 'POST') {
        if (!q.has('ai')) needKV(env);
        const body = await request.json().catch(() => ({}));
        if (q.has('subscribe')) return json(await subscribe(env, body));
        if (q.has('sync')) return json(await sync(env, body));
        if (q.has('unsubscribe')) return json(await unsubscribe(env, body));
        if (q.has('test')) return json(await testPush(env, body));
        if (q.has('acctnew')) return json(await acctNew(env, body));
        if (q.has('substatus')) {
          const sub = (await kvGet(env, 'subs', [])).find(x => x.endpoint === body.endpoint);
          return json({ known: !!sub, channels: sub ? sub.channels.length : 0, total: (await kvGet(env, 'subs', [])).length });
        }
        if (q.has('acctsave')) return json(await acctSave(env, body));
        if (q.has('acctrevoke')) {
          const code = cleanCode(body.code);
          if (!code || !(await env.MONFIL.get('acc:' + code))) fail('Code de synchro introuvable ou déjà révoqué', 404);
          await env.MONFIL.delete('acc:' + code);
          return json({ ok: true });
        }
        if (q.has('ai')) {
          if (!env.AI) fail('IA pas configurée : ajoute la liaison « Workers AI » nommée AI au worker', 501);
          return json({ ok: await aiJudge(env, body.rule, body.items) });
        }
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
  if (!env.MONFIL) fail('Stockage pas configuré : ajoute la liaison KV « MONFIL » au worker (voir le tutoriel Notifications du site)', 501);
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
    const link = (e.match(/<link rel="alternate" href="([^"]+)"/) || [])[1] || '';
    videos.push({
      id, title: tag(e, 'title'), date: tag(e, 'published'), thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
      type: link.includes('/shorts/') ? 'short' : 'video',
      desc: tag(e, 'media:description').slice(0, 500),
      views: (e.match(/<media:statistics views="(\d+)"/) || [])[1],
      likes: (e.match(/<media:starRating count="(\d+)"/) || [])[1],
    });
  }
  return { title: tag(parts[0], 'title'), videos };
}
// Petite mémoire dans le worker : on ne redemande pas le même flux à YouTube plusieurs fois par minute,
// et si YouTube répond « 429 » (trop de demandes), on renvoie la dernière version connue au lieu d'une erreur.
export const MEM = new Map();
let slowUntil = 0;   // après un 429, on laisse YouTube tranquille 2 minutes
async function getText(url, freshMs) {
  const c = MEM.get(url);
  if (c && Date.now() - c.t < freshMs) return { ok: true, text: c.text, at: c.t };
  if (Date.now() < slowUntil) { if (c) return { ok: true, text: c.text, stale: true, at: c.t }; return { ok: false, status: 429 }; }
  let r;
  try { r = await fetch(url, { headers: HEADERS, cf: { cacheTtl: Math.round(freshMs / 1000), cacheEverything: true } }); }
  catch (e) { if (c) return { ok: true, text: c.text, stale: true, at: c.t }; throw e; }
  if (r.ok) {
    const text = await r.text();
    MEM.set(url, { t: Date.now(), text });
    if (MEM.size > 3000) MEM.delete(MEM.keys().next().value);
    return { ok: true, text, at: Date.now() };
  }
  if (r.status === 429) slowUntil = Date.now() + 120000;
  if (c) return { ok: true, text: c.text, stale: true, at: c.t };
  return { ok: false, status: r.status };
}
// instant = la chaîne est branchée aux notifications instantanées : YouTube nous prévient lui-même des nouvelles vidéos,
// donc on peut relire son flux beaucoup moins souvent (10 min) et YouTube ne nous freine plus (429).
async function fetchFeed(id, withLives = true, instant = false) {
  const [r, rl] = await Promise.all([
    getText(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`, instant ? 10 * 60000 : 55000),
    withLives ? getText(`https://www.youtube.com/feeds/videos.xml?playlist_id=UULV${id.slice(2)}`, instant ? 30 * 60000 : 15 * 60000).catch(() => null) : null,
  ]);
  if (!r.ok) throw new Error(r.status === 429
    ? 'YouTube freine les demandes (429)'
    : 'YouTube a répondu ' + r.status);
  const feed = parseFeed(r.text);
  feed.at = r.at;                       // date à laquelle YouTube nous a donné ce flux (le site affiche l'ancienneté)
  if (r.stale) feed.stale = true;
  if (rl && rl.ok) {
    const lives = new Set(parseFeed(rl.text).videos.map(v => v.id));
    for (const v of feed.videos) if (lives.has(v.id)) v.type = 'live';
  }
  return feed;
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
  if (!info.title) { try { info.title = (await fetchFeed(info.id, false)).title; } catch (e) {} }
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
    filters: cleanFilters(body.filters),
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
  const f = cleanFilters(body.filters);
  if (ch.join() !== sub.channels.join() || JSON.stringify(f) !== JSON.stringify(sub.filters || null)) {
    sub.channels = ch; sub.filters = f; await kvPut(env, 'subs', subs);
  }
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

/* ---------- Synchro entre appareils (code à copier) ---------- */
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // sans 0/O, 1/I/L pour éviter les confusions
const cleanCode = c => { const x = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return x.length === 8 ? x.slice(0, 4) + '-' + x.slice(4) : null; };
function syncData(d) {
  d = { ...(d || {}) };
  delete d.apiKey;                       // la clé Google reste sur chaque appareil
  const str = JSON.stringify(d);
  if (str.length > 300000) fail('Trop de données à synchroniser', 413);
  return JSON.parse(str);
}
async function acctNew(env, body) {
  for (let i = 0; i < 5; i++) {
    const b = crypto.getRandomValues(new Uint8Array(8));
    const raw = [...b].map(x => CODE_CHARS[x % CODE_CHARS.length]).join('');
    const code = raw.slice(0, 4) + '-' + raw.slice(4);
    if (await env.MONFIL.get('acc:' + code)) continue;
    const acc = { data: syncData(body.data), updated: Date.now(), rev: 1 };
    await kvPut(env, 'acc:' + code, acc);
    return { code, updated: acc.updated, rev: 1 };
  }
  fail('Impossible de créer un code, réessaie', 500);
}
async function acctSave(env, body) {
  const code = cleanCode(body.code);
  const old = code && await kvGet(env, 'acc:' + code, null);
  if (!old) fail('Code de synchro introuvable ou révoqué', 404);
  // révision : si un autre appareil a écrit entre-temps, on renvoie sa version pour que le site fusionne les deux
  if (body.rev !== undefined && body.rev !== (old.rev || 0)) return { conflict: true, data: old.data, updated: old.updated, rev: old.rev || 0 };
  const data = syncData(body.data);
  // fusion des nouveautés de tous les appareils : on ne perd jamais un « Nouveau », et un « Vu » s'applique partout
  const lim = Date.now() - 30 * 86400000;
  const vu = {};
  for (const src of [old.data?.vu, data.vu]) for (const [k, t] of Object.entries(src || {})) if (t > lim && (!vu[k] || vu[k] < t)) vu[k] = t;
  const chans = new Set((data.channels || []).map(c => c.id));
  const inbox = new Map();
  for (const v of [...(old.data?.inbox || []), ...(data.inbox || [])]) if (v && v.id && !vu[v.id] && chans.has(v.ch)) inbox.set(v.id, v);
  data.vu = vu;
  // on garde les 400 nouveautés les plus RÉCENTES (par date de publication), dans un ordre stable
  data.inbox = [...inbox.values()].sort((a, b) => (+new Date(b.date) || 0) - (+new Date(a.date) || 0) || (a.id < b.id ? -1 : 1)).slice(0, 400);
  const acc = { data, updated: Date.now(), rev: (old.rev || 0) + 1 };
  await kvPut(env, 'acc:' + code, acc);
  return { ok: true, updated: acc.updated, rev: acc.rev };
}

/* ---------- Vérification chaque minute ---------- */
export async function runCron(env) {
  if (!env.MONFIL) return;
  // pour le diagnostic du site : on note (au plus une fois par heure) que le Cron tourne bien
  const seen = await kvGet(env, 'cronSeen', 0);
  if (Date.now() - seen > 3600000) await kvPut(env, 'cronSeen', Date.now());
  const [subs, vapid, last] = await Promise.all([kvGet(env, 'subs', []), kvGet(env, 'vapid', null), kvGet(env, 'last', {})]);
  if (!subs.length || !vapid) return;
  const all = [...new Set(subs.flatMap(s => s.channels))];
  if (!all.length) return;
  try { await renewWebsub(env, all); } catch (e) {}
  const wsOn = await kvGet(env, 'websub', {});
  const budget = { push: MAX_PUSH, ai: MAX_AI };
  try { await flushOutbox(env, subs, vapid, budget); } catch (e) {}
  try { await retryPending(env, subs, vapid, budget); } catch (e) {}

  const groups = Math.ceil(all.length / CRON_BATCH);
  const slot = Math.floor(Date.now() / 60000) % groups;
  const batch = all.slice(slot * CRON_BATCH, (slot + 1) * CRON_BATCH);

  const news = [];
  let changed = false;
  await Promise.all(batch.map(async id => {
    let feed;
    try { feed = await fetchFeed(id, true, wsOn[id] > Date.now() + 3600000); } catch (e) { return; }
    const ids = feed.videos.map(v => v.id);
    if (!ids.length) return;
    const prev = last[id];
    if (prev) {
      const known = new Set(prev);
      // une vidéo n'est « nouvelle » que si elle est sortie APRÈS la plus récente déjà connue
      // (sinon, une vieille vidéo qui réapparaît dans le flux déclencherait une fausse notif)
      const knownDates = feed.videos.filter(v => known.has(v.id)).map(v => +new Date(v.date));
      const newest = knownDates.length ? Math.max(...knownDates) : 0;
      for (const v of feed.videos) {
        const t = +new Date(v.date);
        if (!known.has(v.id) && t > newest && Date.now() - t < 3 * 86400000) news.push({ ...v, ch: id, chTitle: feed.title, full: true });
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
  await sendNews(env, subs, vapid, news, budget);
}

// envoie les notifications d'une liste de nouvelles vidéos (utilisé par le Cron et par WebSub)
// - une vidéo déjà notifiée (clé « sent:ID ») ne l'est jamais deux fois, même si le Cron et WebSub la voient en même temps
// - si un filtre ne peut pas encore être vérifié (description, type ou IA manquants), la vidéo attend dans « pending »
// - si l'envoi échoue ou si le budget de la minute est épuisé, le message attend dans « outbox » et repart la minute suivante
async function sendNews(env, subs, vapid, news, budget = { push: MAX_PUSH, ai: MAX_AI }, only = null) {
  news.sort((a, b) => new Date(b.date) - new Date(a.date));
  const fresh = [];
  for (const v of news) if (only || !(await env.MONFIL.get('sent:' + v.id))) fresh.push(v);
  if (!fresh.length) return;
  const outbox = await kvGet(env, 'outbox', {});
  const pending = await kvGet(env, 'pending', []);
  let outChanged = false, pendChanged = false;
  const dead = [];
  for (const sub of subs) {
    const targets = fresh.filter(v => sub.channels.includes(v.ch) && (!only || (only[v.id] || []).includes(sub.endpoint)));
    if (!targets.length) continue;
    const { pass, hold, unsure } = await applyFilters(env, sub.filters, targets, budget);
    for (const v of hold) {
      let p = pending.find(x => x.v.id === v.id);
      if (!p) { p = { v: slim(v), ends: [], t0: Date.now(), tries: 0 }; pending.push(p); }
      if (!p.ends.includes(sub.endpoint)) p.ends.push(sub.endpoint);
      pendChanged = true;
    }
    const msgs = pass.length <= 3
      ? pass.map(v => msgFor(v, unsure.has(v.id)))
      : [{ title: pass.length + ' nouvelles vidéos', body: pass.slice(0, 4).map(v => v.chTitle + ' : ' + v.title).join('\n'), url: sub.site, tag: 'groupe', silent: pass.every(v => unsure.has(v.id)) }];
    for (const m of msgs) {
      const res = budget.push-- > 0 ? await trySend(vapid, sub, m) : 'later';
      if (res === 'dead') { dead.push(sub.endpoint); break; }
      if (res === 'later') { (outbox[sub.endpoint] = outbox[sub.endpoint] || []).push({ m, tries: 0 }); outChanged = true; }
    }
  }
  // on note les vidéos traitées (gardé 3 jours) : WebSub et le Cron ne les renverront pas
  if (!only) await Promise.all(fresh.map(v => env.MONFIL.put('sent:' + v.id, '1', { expirationTtl: 3 * 86400 })));
  if (dead.length) {
    await kvPut(env, 'subs', subs.filter(s => !dead.includes(s.endpoint)));
    for (const e of dead) if (outbox[e]) { delete outbox[e]; outChanged = true; }
  }
  if (outChanged) await kvPut(env, 'outbox', outbox);
  if (pendChanged) await kvPut(env, 'pending', pending.slice(-60));
}
const slim = v => ({ id: v.id, ch: v.ch, chTitle: v.chTitle, title: v.title, date: v.date, type: v.type, desc: v.desc || '', thumb: v.thumb, full: !!v.full });
function msgFor(v, silent) {
  return { title: v.chTitle + ' a publié', body: (silent ? '(filtre non vérifié) ' : '') + v.title,
    url: (v.type === 'short' ? 'https://www.youtube.com/shorts/' : 'https://www.youtube.com/watch?v=') + v.id, icon: v.thumb, tag: v.id, silent: !!silent };
}
// 'ok' | 'later' (erreur passagère : on réessaiera) | 'dead' (abonnement disparu) | 'drop' (refus définitif)
async function trySend(vapid, sub, m) {
  try {
    const r = await sendPush(vapid, sub, m);
    if (r.ok) return 'ok';
    if (r.status === 404 || r.status === 410) return 'dead';
    if (r.status === 429 || r.status >= 500) return 'later';
    return 'drop';
  } catch (e) { return 'later'; }
}
// chaque minute : renvoie les messages en attente (jusqu'à 5 essais sur environ 1 h)
async function flushOutbox(env, subs, vapid, budget) {
  const outbox = await kvGet(env, 'outbox', {});
  const keys = Object.keys(outbox);
  if (!keys.length) return;
  for (const ep of keys) {
    const sub = subs.find(s => s.endpoint === ep);
    if (!sub) { delete outbox[ep]; continue; }
    const left = [];
    for (const item of outbox[ep]) {
      if (budget.push <= 0) { left.push(item); continue; }
      budget.push--;
      const res = await trySend(vapid, sub, item.m);
      if (res === 'dead') { left.length = 0; break; }
      if (res === 'later' && ++item.tries < 5) left.push(item);
    }
    if (left.length) outbox[ep] = left; else delete outbox[ep];
  }
  await kvPut(env, 'outbox', outbox);
}
// chaque minute : complète les vidéos en attente (description, type, IA) puis décide
async function retryPending(env, subs, vapid, budget) {
  const pending = await kvGet(env, 'pending', []);
  if (!pending.length) return;
  const now = Date.now(), keep = [];
  for (const p of pending.slice(0, 8)) {
    const v = p.v;
    if (!v.full) {
      try {
        const feed = await fetchFeed(v.ch, true, false);
        const f = feed.videos.find(x => x.id === v.id);
        if (f) Object.assign(v, { desc: f.desc, type: f.type, title: f.title || v.title, full: true });
      } catch (e) {}
    }
    p.tries++;
    const late = now - p.t0 > 45 * 60000;                         // après 45 min : on prévient quand même, sans son
    const subsLeft = subs.filter(s => p.ends.includes(s.endpoint));
    const stillHold = [];
    for (const sub of subsLeft) {
      const { pass, hold, unsure } = await applyFilters(env, sub.filters, [v], budget);
      if (pass.length) { if (budget.push-- > 0) await trySend(vapid, sub, msgFor(v, unsure.has(v.id))); else stillHold.push(sub.endpoint); }
      else if (hold.length) { if (late) { if (budget.push-- > 0) await trySend(vapid, sub, msgFor(v, true)); else stillHold.push(sub.endpoint); } else stillHold.push(sub.endpoint); }
    }
    if (stillHold.length) keep.push({ ...p, ends: stillHold });
  }
  await kvPut(env, 'pending', [...keep, ...pending.slice(8)]);
}

/* ---------- Notifications instantanées (WebSub de YouTube) ---------- */
const HUB = 'https://pubsubhubbub.appspot.com/subscribe';
const topicOf = id => 'https://www.youtube.com/xml/feeds/videos.xml?channel_id=' + id;
async function rememberSelf(env, origin) {
  if (!/^https:\/\//.test(origin)) return;
  if ((await kvGet(env, 'self', '')) !== origin) await kvPut(env, 'self', origin);
}
async function wsSecret(env) {
  let sec = await kvGet(env, 'wsSecret', '');
  if (!sec) { sec = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join(''); await kvPut(env, 'wsSecret', sec); }
  return sec;
}
// chaque minute : abonne (ou réabonne avant expiration) quelques chaînes au service de YouTube
async function renewWebsub(env, all) {
  const self = await kvGet(env, 'self', '');
  if (!self) return;
  const ws = await kvGet(env, 'websub', {});
  const due = all.filter(id => !ws[id] || ws[id] - Date.now() < 2 * 86400000).slice(0, 5);
  let changed = false;
  for (const id in ws) if (!all.includes(id)) { delete ws[id]; changed = true; }
  if (due.length) {
    const secret = await wsSecret(env);
    await Promise.all(due.map(async id => {
      const body = new URLSearchParams({ 'hub.callback': self + '/?websub=1', 'hub.topic': topicOf(id), 'hub.verify': 'async',
        'hub.mode': 'subscribe', 'hub.lease_seconds': '864000', 'hub.secret': secret });
      try { await fetch(HUB, { method: 'POST', body }); } catch (e) {}
      ws[id] = Date.now() + 3600000;   // en attente de confirmation : on ne redemande pas avant 1 h
    }));
    changed = true;
  }
  if (changed) await kvPut(env, 'websub', ws);
}
async function hmacSha1Hex(key, text) {
  const k = await crypto.subtle.importKey('raw', enc(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function websub(request, env, q) {
  if (!env.MONFIL) return new Response('', { status: 404 });
  // 1) YouTube confirme un abonnement : on renvoie le « challenge » et on note la date d'expiration
  if (request.method === 'GET') {
    const mode = q.get('hub.mode'), topic = q.get('hub.topic') || '', challenge = q.get('hub.challenge') || '';
    const id = (topic.match(/channel_id=(UC[\w-]{22})/) || [])[1];
    if (!id) return new Response('', { status: 404 });
    const ws = await kvGet(env, 'websub', {});
    if (mode === 'subscribe') {
      const subs = await kvGet(env, 'subs', []);
      if (!subs.some(s => s.channels.includes(id))) return new Response('', { status: 404 });
      ws[id] = Date.now() + (+q.get('hub.lease_seconds') || 432000) * 1000;
    } else if (mode === 'unsubscribe') delete ws[id];
    else return new Response('ok');
    await kvPut(env, 'websub', ws);
    return new Response(challenge, { headers: { 'Content-Type': 'text/plain' } });
  }
  // 2) YouTube annonce une vidéo : on vérifie la signature, puis on notifie tout de suite
  const text = await request.text();
  const sig = (request.headers.get('X-Hub-Signature') || '').replace(/^sha1=/, '');
  const secret = await kvGet(env, 'wsSecret', '');
  if (!secret || sig !== await hmacSha1Hex(secret, text)) return new Response('ok');
  const entries = text.split('<entry>').slice(1).map(e => e.split('</entry>')[0]).map(e => ({
    id: tag(e, 'yt:videoId'), ch: tag(e, 'yt:channelId'), title: tag(e, 'title'), date: tag(e, 'published'),
  })).filter(v => v.id && /^UC[\w-]{22}$/.test(v.ch));
  if (entries.length) await instantNews(env, entries);
  return new Response('ok');
}
export async function instantNews(env, entries) {
  const [subs, vapid, last] = await Promise.all([kvGet(env, 'subs', []), kvGet(env, 'vapid', null), kvGet(env, 'last', {})]);
  if (!vapid) return;
  const news = [];
  for (const v of entries) {
    const prev = last[v.ch];
    if (!prev || prev.includes(v.id)) continue;                        // chaîne pas encore suivie, ou vidéo déjà connue (simple mise à jour)
    if (!subs.some(s => s.channels.includes(v.ch))) continue;
    if (!v.date || Date.now() - new Date(v.date) > 2 * 86400000) continue;   // une vieille vidéo modifiée n'est pas nouvelle
    news.push(v);
    last[v.ch] = [v.id, ...prev].slice(0, 30);
  }
  if (!news.length) return;
  await kvPut(env, 'last', last);
  // Short ou vidéo ? youtube.com/shorts/ID répond directement pour un Short, et redirige pour une vidéo normale
  await Promise.all(news.map(async v => {
    // une vidéo qui n'est pas un Short peut encore être un live : tant qu'on ne sait pas, son type reste « video? »
    try { const r = await fetch('https://www.youtube.com/shorts/' + v.id, { method: 'HEAD', redirect: 'manual', headers: HEADERS }); v.type = r.status === 200 ? 'short' : 'video?'; }
    catch (e) { v.type = 'video?'; }
    if (v.type === 'video?') {
      try { const rl = await getText(`https://www.youtube.com/feeds/videos.xml?playlist_id=UULV${v.ch.slice(2)}`, 0); if (rl.ok && rl.text.includes(v.id)) v.type = 'live'; } catch (e) {}
    }
    v.full = false;                      // pas encore de description : les filtres qui en ont besoin attendront
    v.thumb = `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
    v.desc = '';
  }));
  // on garde ces vidéos 2 jours pour que le site les affiche tout de suite, sans attendre le flux de YouTube
  const inst = await kvGet(env, 'instant', {});
  const lim = Date.now() - 2 * 86400000;
  for (const v of news) inst[v.ch] = [{ id: v.id, title: v.title, date: v.date, type: v.type, thumb: v.thumb, desc: '', partial: true }, ...(inst[v.ch] || [])].filter(x => +new Date(x.date) > lim).slice(0, 10);
  for (const k in inst) if (!inst[k].length) delete inst[k];
  await kvPut(env, 'instant', inst);
  const titles = {};
  for (const v of news) titles[v.ch] = titles[v.ch] || (await fetchFeed(v.ch, false).catch(() => ({}))).title || 'Une chaîne';
  for (const v of news) v.chTitle = titles[v.ch];
  await sendNews(env, subs, vapid, news);
}

/* ---------- Filtres (mots-clés, types, IA) ---------- */
// Même logique que dans le site : un filtre global, un par catégorie, un par chaîne.
// Chaque filtre : { types:{video,short,live}, inc:'mots, séparés', exc:'mots', excIn:'title'|'desc'|'both', ai:'phrase' }
function cleanFilter(f) {
  if (!f || typeof f !== 'object') return null;
  const t = f.types || {};
  const o = {
    types: { video: t.video !== false, short: t.short !== false, live: t.live !== false },
    inc: String(f.inc || '').slice(0, 300), exc: String(f.exc || '').slice(0, 300), excIn: ['title', 'desc'].includes(f.excIn) ? f.excIn : 'both', ai: String(f.ai || '').slice(0, 300),
  };
  return (o.inc || o.exc || o.ai || !o.types.video || !o.types.short || !o.types.live) ? o : null;
}
export function cleanFilters(F) {
  if (!F || typeof F !== 'object') return null;
  const map = (obj, keyOk) => {
    const out = {};
    for (const k of Object.keys(obj || {}).slice(0, 500)) { const c = cleanFilter(obj[k]); if (c && keyOk(k)) out[k] = c; }
    return out;
  };
  const chanCat = {};
  for (const [k, v] of Object.entries(F.chanCat || {}).slice(0, 500)) if (/^UC[\w-]{22}$/.test(k) && typeof v === 'string') chanCat[k] = v.slice(0, 20);
  return { global: cleanFilter(F.global), cats: map(F.cats, k => k.length <= 20), chans: map(F.chans, k => /^UC[\w-]{22}$/.test(k)), chanCat };
}
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const words = s => norm(s).split(',').map(w => w.trim()).filter(Boolean);
// true = passe, false = masquée, null = on ne peut pas encore savoir (description ou type pas encore connus)
// (même logique que dans le site)
export function levelOk(f, v) {
  if (!f) return true;
  const descKnown = v.full !== false, ty = f.types || {};
  let unknown = false;
  if (v.type === 'video?') {
    if (ty.video === false && ty.live === false) return false;
    if ((ty.video === false) !== (ty.live === false)) unknown = true;
  } else if (ty[v.type || 'video'] === false) return false;
  const title = norm(v.title), desc = norm(v.desc || '');
  const inc = words(f.inc), exc = words(f.exc);
  if (inc.length && !inc.some(w => title.includes(w))) {
    if (!descKnown) unknown = true;
    else if (!inc.some(w => desc.includes(w))) return false;
  }
  // « Masquer si contient » : dans le titre, la description, ou les deux
  if (exc.length) {
    if (f.excIn !== 'desc' && exc.some(w => title.includes(w))) return false;
    if (f.excIn !== 'title') { if (!descKnown) unknown = true; else if (exc.some(w => desc.includes(w))) return false; }
  }
  return unknown ? null : true;
}
const levelsFor = (F, v) => F ? [F.global, F.cats?.[F.chanCat?.[v.ch]], F.chans?.[v.ch]].filter(Boolean) : [];
// renvoie { pass: à envoyer, hold: à garder en attente, unsure: ids envoyés sans pouvoir tout vérifier (pas d'IA sur le worker) }
export async function applyFilters(env, F, vids, budget) {
  const pass = [], hold = [], unsure = new Set(), needAI = [];
  for (const v of vids) {
    const res = levelsFor(F, v).map(l => levelOk(l, v));
    if (res.includes(false)) continue;
    if (res.includes(null)) { hold.push(v); continue; }
    if (levelsFor(F, v).some(l => l.ai)) needAI.push(v); else pass.push(v);
  }
  if (!needAI.length) return { pass, hold, unsure };
  if (!env.AI) { for (const v of needAI) { pass.push(v); unsure.add(v.id); } return { pass, hold, unsure }; }
  // l'IA trie par lots de 10 ; sans réponse fiable (erreur ou budget de la minute épuisé), la vidéo attend
  const verdict = new Map(needAI.map(v => [v.id, true]));
  const decided = new Set();
  const rules = new Map();
  for (const v of needAI) for (const l of levelsFor(F, v)) if (l.ai) { if (!rules.has(l.ai)) rules.set(l.ai, []); rules.get(l.ai).push(v); }
  const failed = new Set();
  for (const [rule, list] of rules) {
    for (let i = 0; i < list.length; i += 10) {
      const chunk = list.slice(i, i + 10);
      if (budget.ai-- <= 0) { chunk.forEach(v => failed.add(v.id)); continue; }
      try {
        const ok = new Set(await aiJudge(env, rule, chunk));
        for (const v of chunk) { if (!ok.has(v.id)) verdict.set(v.id, false); decided.add(v.id); }
      } catch (e) { chunk.forEach(v => failed.add(v.id)); }
    }
  }
  for (const v of needAI) {
    if (verdict.get(v.id) === false) continue;            // refusée par au moins une règle IA
    if (failed.has(v.id)) hold.push(v); else pass.push(v);
  }
  return { pass, hold, unsure };
}
// Mots de la règle qui comptent (« seulement les vidéos horreur » -> « horreur »)
const AI_STOP = new Set('seulement uniquement juste que qui les des une un le la de du et ou en avec pour sur dans videos video vidéos vidéo shorts short lives live chaine chaines contenu contenus parle parlent parlant sujet sujets theme themes type genre style garder garde montre montrer afficher affiche veux voudrais aime'.split(' '));
const AI_NEG = /\b(pas|sans|aucun|aucune|jamais|ni|sauf|except|exclu|exclure|masque|masquer|cache|cacher|enleve|enlever|retire|retirer|evite|eviter|no|not|without|hide)\b/;
const stem = w => w.length > 5 ? w.slice(0, w.length - 2) : w;      // horreur/horreurs, gaming/game…
export function ruleKeywords(rule) {
  const n = norm(rule);
  if (AI_NEG.test(n)) return [];                                       // règle négative : pas de raccourci, l'IA décide
  return [...new Set(n.split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !AI_STOP.has(w)).map(stem))];
}
export async function aiJudge(env, rule, items) {
  rule = String(rule || '').slice(0, 300);
  items = (Array.isArray(items) ? items : []).slice(0, 10).map(v => ({ id: String(v.id || ''), title: String(v.title || '').slice(0, 200), desc: String(v.desc || '') }));
  if (!rule || !items.length) return [];
  // 1) raccourci sûr : si le titre ou la description contient un mot important de la règle (ex. « horreur »), la vidéo correspond
  const keys = ruleKeywords(rule);
  const sure = new Set(keys.length ? items.filter(v => { const t = norm(v.title + ' ' + v.desc); return keys.some(k => t.includes(k)); }).map(v => v.id) : []);
  const rest = items.filter(v => !sure.has(v.id));
  if (!rest.length) return [...sure];
  // 2) les autres : on demande à l'IA, une réponse OUI/NON par vidéo
  const list = rest.map((v, i) => `${i + 1}. Titre : ${v.title}\n   Description : ${v.desc.replace(/\s+/g, ' ').slice(0, 500) || '(aucune)'}`).join('\n');
  const messages = [
    { role: 'system', content: "Tu aides à trier des vidéos YouTube selon le souhait de l'utilisateur. Pour CHAQUE vidéo, décide si elle correspond au critère en te basant sur le titre, la description, les mots-clés, les hashtags et le genre évident de la vidéo. Un mot du critère (ou un synonyme, ou sa traduction anglaise) présent dans le titre ou la description veut dire OUI. En cas de doute, réponds OUI. Réponds uniquement avec une ligne par vidéo, au format « numéro: OUI » ou « numéro: NON », sans rien d'autre." },
    { role: 'user', content: `Critère de l'utilisateur : « ${rule} »\n\nVidéos :\n${list}` },
  ];
  let out, last;
  for (const m of AI_MODELS) {
    try { out = await env.AI.run(m, { messages, max_tokens: 20 + rest.length * 8, temperature: 0 }); if (out) break; } catch (e) { last = e; }
  }
  if (!out) throw last || new Error('IA indisponible');
  const txt = String(out.response ?? out.result?.response ?? '');
  const no = new Set(), yes = new Set();
  for (const m of txt.matchAll(/(\d+)\s*[:.)-]\s*(oui|non|yes|no)/gi)) (/^(non|no)$/i.test(m[2]) ? no : yes).add(+m[1]);
  // une vidéo sans réponse claire est gardée (on préfère montrer une vidéo de trop que rater la bonne)
  return [...sure, ...rest.filter((v, i) => !no.has(i + 1)).map(v => v.id)];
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
      'Urgency': payload.silent ? 'normal' : 'high',
      'Topic': String(payload.tag || 'sub').replace(/[^\w-]/g, '').slice(0, 32) || 'sub',   // le service push remplace un doublon encore en attente
    },
    body,
  });
}
