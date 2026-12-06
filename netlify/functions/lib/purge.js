// Clears the CDN copies of the public lists after any change (Dec 2026 speed work).
// The public board, duties and reference lists are kept at Netlify's edge for up to an hour so
// people without a login get them in milliseconds; every save calls purge() so nobody sees an old copy.
// Netlify gives functions NETLIFY_PURGE_API_TOKEN and SITE_ID; without them (tests, local) it does nothing.
const TAGS = ['board', 'duties', 'reference'];

async function purge(tags = TAGS) {
  const token = process.env.NETLIFY_PURGE_API_TOKEN;
  const site = process.env.SITE_ID;
  if (!token || !site) return false;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2500);
    const res = await fetch('https://api.netlify.com/api/v1/purge', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ site_id: site, cache_tags: tags }),
      signal: ctl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) console.error('cache purge', res.status);
    return res.ok;
  } catch (e) { console.error('cache purge', e.message); return false; }
}

module.exports = { purge, TAGS };
