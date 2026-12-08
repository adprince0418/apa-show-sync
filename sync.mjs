// APA Coins: sync upcoming Whatnot shows into Shopify "APA Show" metaobjects.
// Runs as a Render cron job. Node 20+, no dependencies.
//
// Env:
//   WHATNOT_API_KEY      Whatnot Seller API key (required)
//   SHOPIFY_CLIENT_ID    Client ID of the Dev Dashboard app installed on the store
//   SHOPIFY_CLIENT_SECRET  Client secret of that app (a fresh token is requested each run)
//   SHOPIFY_TOKEN        Alternative: a fixed Admin API access token (older admin-made custom apps)
//   SHOPIFY_STORE        e.g. rh7utr-kt.myshopify.com
//   DRY_RUN              "1" = only read and log what would change (default "1")
//   WHATNOT_API_BASE     default https://api.whatnot.com/seller-api/rest/v2
//   SHOPIFY_API_VERSION  default 2026-10
//   DEFAULT_DURATION_HOURS  default 8 (the entry is removed within one run of Whatnot marking the show ended)
//   MAX_SHOWS            how many of the nearest shows to keep (default 5: hero shows 3, shows section 4, +1 spare)
//
// Rules:
//   - Only entries whose handle starts with "wn-" are managed. Entries you make by hand are never touched.
//   - A poster you set yourself is kept. The sync only fills an empty poster or replaces one it uploaded
//     (its uploads carry alt text starting with "whatnot-sync:").
//   - A synced show that is still in the future but no longer listed (or listed as cancelled) on Whatnot is removed.
//   - Past entries are left alone.

const env = process.env;
const WN_KEY = env.WHATNOT_API_KEY;
let SH_TOKEN = env.SHOPIFY_TOKEN;
const STORE = env.SHOPIFY_STORE || 'rh7utr-kt.myshopify.com';
const DRY = (env.DRY_RUN ?? '1') !== '0';
const WN_BASE = (env.WHATNOT_API_BASE || 'https://api.whatnot.com/seller-api/rest/v2').replace(/\/$/, '');
const SH_VER = env.SHOPIFY_API_VERSION || '2026-10';
const DEF_HRS = parseInt(env.DEFAULT_DURATION_HOURS || '8', 10); // generous: the entry is removed once Whatnot marks the show ended
const MAX_SHOWS = parseInt(env.MAX_SHOWS || '5', 10); // only the nearest N shows are kept on the site
const TYPE = 'apa_show';
const ALT_PREFIX = 'whatnot-sync:';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const die = (m) => { console.error('ERROR', m); process.exit(1); };

if (!WN_KEY) die('WHATNOT_API_KEY is not set. Add it in Render > this cron job > Environment.');
if (!SH_TOKEN && !(env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET))
  die('SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET are not set. Add them in Render > this cron job > Environment.');

// ---------- Whatnot ----------
async function wn(pathOrUrl) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : WN_BASE + pathOrUrl;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${WN_KEY}`, 'Content-Type': 'application/json' } });
  const text = await r.text();
  if (!r.ok) die(`Whatnot ${r.status} on ${url}: ${text.slice(0, 500)}`);
  try { return JSON.parse(text); } catch { die(`Whatnot returned non-JSON on ${url}`); }
}

const pick = (o, paths) => {
  for (const p of paths) {
    const v = p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
};

function listOf(body) {
  if (Array.isArray(body)) return body;
  return pick(body, ['data', 'shows', 'items', 'results', 'data.shows', 'data.items']) || [];
}
function nextOf(body) {
  if (Array.isArray(body)) return null;
  const hasMore = pick(body, ['has_more', 'hasMore', 'pagination.has_more', 'page_info.has_next_page', 'pageInfo.hasNextPage']);
  const next = pick(body, ['next', 'next_url', 'links.next', 'pagination.next']);
  if (typeof next === 'string' && next.startsWith('http')) return next;
  const cursor = pick(body, ['next_cursor', 'nextCursor', 'cursor', 'pagination.next_cursor', 'page_info.end_cursor', 'pageInfo.endCursor']);
  if (cursor && hasMore !== false) return `/shows?cursor=${encodeURIComponent(cursor)}`;
  return null;
}

function normalize(s) {
  const id = String(pick(s, ['id', 'show_id', 'uuid']) ?? '');
  const startRaw = pick(s, ['scheduled_start_time', 'scheduled_start_at', 'scheduled_at', 'start_time', 'starts_at', 'start_at', 'startTime', 'scheduledStartTime']);
  const start = startRaw == null ? null : new Date(typeof startRaw === 'number' && startRaw < 1e12 ? startRaw * 1000 : startRaw);
  const status = String(pick(s, ['status', 'state']) ?? '').toLowerCase();
  return {
    id,
    title: String(pick(s, ['title', 'name']) ?? 'Live show').slice(0, 250),
    start: start && !isNaN(start) ? start : null,
    status,
    image: (() => { const v = pick(s, ['thumbnail.url', 'thumbnail_url', 'image.url', 'image_url', 'cover_image.url', 'cover_image_url']); return typeof v === 'string' ? v : undefined; })(),
    imageKey: String(pick(s, ['thumbnail.id', 'image.id', 'cover_image.id']) ?? pick(s, ['thumbnail.url', 'thumbnail_url', 'image_url']) ?? ''),
    // Whatnot's "url" is the seller dashboard edit page; shoppers need the public show page.
    url: (() => { const u = pick(s, ['share_url', 'public_url', 'web_url', 'url']); return (typeof u === 'string' && !u.includes('/dashboard/')) ? u : (id ? `https://www.whatnot.com/live/${id}` : null); })(),
    visibility: String(pick(s, ['visibility']) ?? 'public').toLowerCase(),
    ended: !!pick(s, ['ended_at']),
    raw: s,
  };
}
const CANCELLED = /cancel|delet|remov/;

async function fetchShows() {
  let body = await wn('/shows');
  const first = listOf(body);
  if (first[0]) log('Sample Whatnot show (fields):', JSON.stringify(first[0]).slice(0, 1500));
  let all = [...first];
  let next = nextOf(body), pages = 1;
  while (next && pages < 30) { body = await wn(next); all.push(...listOf(body)); next = nextOf(body); pages++; }
  return all.map(normalize);
}

// ---------- Shopify ----------
async function gql(query, variables = {}) {
  const r = await fetch(`https://${STORE}/admin/api/${SH_VER}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': SH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) die(`Shopify ${r.status}: ${JSON.stringify(j.errors || j).slice(0, 800)}`);
  return j.data;
}

async function existingEntries() {
  const out = [];
  let after = null;
  do {
    const d = await gql(`query($after:String){ metaobjects(type:"${TYPE}", first:100, after:$after){
      nodes{ id handle fields{ key value reference{ ... on MediaImage { id alt } } } }
      pageInfo{ hasNextPage endCursor } } }`, { after });
    out.push(...d.metaobjects.nodes);
    after = d.metaobjects.pageInfo.hasNextPage ? d.metaobjects.pageInfo.endCursor : null;
  } while (after);
  return out;
}

async function uploadPoster(src, show) {
  const alt = `${ALT_PREFIX}${show.id}:${show.imageKey}`.slice(0, 512);
  const d = await gql(`mutation($files:[FileCreateInput!]!){ fileCreate(files:$files){ files{ id fileStatus } userErrors{ field message } } }`,
    { files: [{ originalSource: src, contentType: 'IMAGE', alt }] });
  const ue = d.fileCreate.userErrors;
  if (ue.length) { log('Poster upload failed for', show.id, JSON.stringify(ue)); return null; }
  const id = d.fileCreate.files[0].id;
  for (let i = 0; i < 15; i++) { // wait up to ~30s for Shopify to fetch the image
    const s = await gql(`query($id:ID!){ node(id:$id){ ... on MediaImage { fileStatus } } }`, { id });
    const st = s.node?.fileStatus;
    if (st === 'READY') return id;
    if (st === 'FAILED') { log('Shopify could not fetch poster for', show.id, src); return null; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return id;
}

async function shopifyToken() {
  if (SH_TOKEN) return;
  const r = await fetch(`https://${STORE}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) die(`Shopify token request failed (${r.status}): ${JSON.stringify(j).slice(0, 300)}. Check the app is installed on ${STORE} and the ID/secret are right.`);
  SH_TOKEN = j.access_token;
  log('Shopify scopes:', j.scope);
}

// ---------- main ----------
await shopifyToken();
const now = Date.now();
const shows = (await fetchShows()).filter((s) => s.id);
log(`Whatnot returned ${shows.length} show(s).`);
const upcoming = shows
  .filter((s) => s.start && !s.ended && s.visibility === 'public' && !CANCELLED.test(s.status) && s.start.getTime() > now - 24 * 3600e3)
  .sort((a, b) => a.start - b.start)
  .slice(0, MAX_SHOWS);
log(`${upcoming.length} upcoming or current show(s).`, DRY ? '[DRY RUN: no changes will be made]' : '');
if (shows.length && !upcoming.length) log('Note: none had a usable start time. Check the sample above for the field names.');

const existing = await existingEntries();
const byHandle = new Map(existing.map((e) => [e.handle, e]));
const field = (e, k) => e?.fields.find((f) => f.key === k);

let created = 0, updated = 0, removed = 0, posters = 0;
for (const s of upcoming) {
  const handle = `wn-${s.id}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 250);
  const cur = byHandle.get(handle);
  const fields = [
    { key: 'title', value: s.title },
    { key: 'starts_at', value: s.start.toISOString() },
  ];
  if (s.url) fields.push({ key: 'whatnot_url', value: s.url });
  if (!cur) fields.push({ key: 'duration_hours', value: String(DEF_HRS) });

  // Poster: fill if empty, replace only our own upload when the Whatnot image changed.
  const pf = field(cur, 'poster');
  const curAlt = pf?.reference?.alt || '';
  const ours = curAlt.startsWith(ALT_PREFIX);
  const sameSrc = ours && curAlt === `${ALT_PREFIX}${s.id}:${s.imageKey}`.slice(0, 512);
  const needPoster = s.image && (!pf?.value || (ours && !sameSrc));

  const changed = !cur
    || field(cur, 'title')?.value !== s.title
    || new Date(field(cur, 'starts_at')?.value || 0).getTime() !== s.start.getTime()
    || (s.url && field(cur, 'whatnot_url')?.value !== s.url)
    || needPoster;
  if (!changed) continue;

  log(`${cur ? 'Update' : 'Create'} ${handle}: "${s.title}" at ${s.start.toISOString()}${needPoster ? ' + poster' : ''}${s.image ? '' : ' (no image from Whatnot)'}`);
  if (DRY) { cur ? updated++ : created++; continue; }

  if (needPoster) {
    const fid = await uploadPoster(s.image, s);
    if (fid) { fields.push({ key: 'poster', value: fid }); posters++; }
  }
  const d = await gql(`mutation($h:MetaobjectHandleInput!,$m:MetaobjectUpsertInput!){ metaobjectUpsert(handle:$h, metaobject:$m){ metaobject{ id } userErrors{ field message } } }`,
    { h: { type: TYPE, handle }, m: { fields, capabilities: { publishable: { status: 'ACTIVE' } } } });
  if (d.metaobjectUpsert.userErrors.length) {
    // Retry without capabilities in case the definition isn't publishable.
    const d2 = await gql(`mutation($h:MetaobjectHandleInput!,$m:MetaobjectUpsertInput!){ metaobjectUpsert(handle:$h, metaobject:$m){ metaobject{ id } userErrors{ field message } } }`,
      { h: { type: TYPE, handle }, m: { fields } });
    if (d2.metaobjectUpsert.userErrors.length) { log('Save failed for', handle, JSON.stringify(d2.metaobjectUpsert.userErrors)); continue; }
  }
  cur ? updated++ : created++;
}

// Remove synced shows that are cancelled, ended, or no longer among the nearest MAX_SHOWS.
// Only when the Whatnot fetch worked, and only for shows from the last 24h onward (older ones are left alone).
if (shows.length) {
  const keep = new Set(upcoming.map((s) => `wn-${s.id}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 250)));
  for (const e of existing) {
    if (!e.handle.startsWith('wn-') || keep.has(e.handle)) continue;
    const st = new Date(field(e, 'starts_at')?.value || 0).getTime();
    if (st > now - 24 * 3600e3) {
      log(`Remove ${e.handle} (ended, cancelled, or not among the nearest ${MAX_SHOWS})`);
      if (DRY) { removed++; continue; }
      const d = await gql(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{ message } } }`, { id: e.id });
      if (!d.metaobjectDelete.userErrors.length) removed++;
    }
  }
}

log(`Done. created=${created} updated=${updated} removed=${removed} posters=${posters}${DRY ? ' (dry run)' : ''}`);
