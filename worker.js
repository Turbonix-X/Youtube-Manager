// ===== Mon Fil — Cloudflare Worker =====
// Va lire les flux RSS de YouTube (gratuits, sans clé, sans quota)
// et les renvoie à ton site en JSON.
//
//   ?ping                    -> test : {ok:true}
//   ?resolve=@nom ou lien    -> infos d'une chaîne {id, title, thumb}
//   ?channels=UC..,UC..      -> dernières vidéos de plusieurs chaînes (40 max)

const MAX_CHANNELS = 40; // le plan gratuit autorise 50 requêtes sortantes par appel
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; MonFil/1.0)',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
  'Cookie': 'CONSENT=YES+1; SOCS=CAI', // évite la page "accepter les cookies" de YouTube
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });
    const url = new URL(request.url);
    try {
      if (url.searchParams.has('ping')) return json({ ok: true });
      if (url.searchParams.has('resolve')) return json(await resolveChannel(url.searchParams.get('resolve')));
      if (url.searchParams.has('channels')) {
        const ids = url.searchParams.get('channels').split(',')
          .map(s => s.trim()).filter(s => /^UC[\w-]{22}$/.test(s)).slice(0, MAX_CHANNELS);
        const out = {};
        await Promise.all(ids.map(async id => {
          try { out[id] = await fetchFeed(id); } catch (e) { out[id] = { error: e.message }; }
        }));
        return json(out);
      }
      return json({ error: 'Paramètre manquant (ping, resolve ou channels)' }, 400);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  },
};

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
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
  const head = xml.split('<entry>')[0];
  const videos = [];
  for (const part of xml.split('<entry>').slice(1)) {
    const e = part.split('</entry>')[0];
    const id = tag(e, 'yt:videoId');
    if (!id) continue;
    videos.push({
      id,
      title: tag(e, 'title'),
      date: tag(e, 'published'),
      thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    });
  }
  return { title: tag(head, 'title'), videos };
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
  let id = (input.match(/(UC[\w-]{22})/) || [])[1];
  let info = { id, title: '', thumb: '' };
  if (!id) {
    let path;
    let m = input.match(/youtube\.com\/((?:@|c\/|user\/)[^\/?#\s]+)/);
    if (m) path = m[1];
    else path = '@' + input.replace(/^@/, '');
    const r = await fetch('https://www.youtube.com/' + path, { headers: HEADERS });
    if (r.status === 404) throw new Error('Chaîne introuvable');
    if (!r.ok) throw new Error('YouTube a répondu ' + r.status);
    info = channelFromPage(await r.text());
    if (!info.id) throw new Error('Chaîne introuvable');
  }
  if (!info.title) {
    try { info.title = (await fetchFeed(info.id)).title; } catch (e) {}
  }
  if (!info.title) throw new Error('Chaîne introuvable');
  return info;
}
