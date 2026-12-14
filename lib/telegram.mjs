// Reading public Telegram channels through their web preview (https://t.me/s/<channel>).
// No account or API key is needed, but only channel posts are visible there: comments live in
// linked discussion groups, which the web preview does not show.
//
// Pure functions: parsePreview(html) -> posts, classify(text) -> kind, parseForecast(text) -> schedule.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return ENTITIES[e] ?? m;
  });
}

/** Message HTML -> plain text: <br> become new lines, emoji images become their characters. */
export function htmlToText(html) {
  return decode(
    html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<i class="emoji"[^>]*><b>(.*?)<\/b><\/i>/g, '$1')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/**
 * Parses the t.me/s/<channel> page. Returns posts oldest first:
 * { id, channel, url, date (ISO), edited, text, photos: [url] }.
 */
export function parsePreview(html) {
  const posts = [];
  const parts = html.split('<div class="tgme_widget_message_wrap').slice(1);
  for (const part of parts) {
    const post = part.match(/data-post="([^"/]+)\/(\d+)"/);
    if (!post) continue;
    // Message text has no nested <div>, so it ends at the first </div>.
    const textMatch = part.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const date = part.match(/<time[^>]*datetime="([^"]+)"/);
    const photos = [...part.matchAll(/tgme_widget_message_photo_wrap[^"]*"[^>]*background-image:url\('([^']+)'\)/g)].map((m) => m[1]);
    posts.push({
      id: Number(post[2]),
      channel: post[1],
      url: `https://t.me/${post[1]}/${post[2]}`,
      date: date ? new Date(date[1]).toISOString() : null,
      edited: /tgme_widget_message_meta">\s*edited/.test(part),
      text: textMatch ? htmlToText(textMatch[1]) : '',
      photos,
    });
  }
  return posts.sort((a, b) => a.id - b.id);
}

const GROUP_RE = /\b([1-6])[.,]([12])\b/g;

/** Outage groups mentioned in a text ("3.2", "6,1"), in order of first mention. */
export function mentionedGroups(text) {
  const seen = new Set();
  for (const m of text.matchAll(GROUP_RE)) seen.add(`${m[1]}.${m[2]}`);
  return [...seen];
}

/**
 * What a post is about:
 *  emergency  аварійне відключення (unplanned)
 *  forecast   full schedule for a day ("Прогноз на 14 грудня")
 *  change     a change of the schedule or of the number of queues
 *  info       anything else about electricity
 *  null       not about electricity (filtered out for news channels)
 */
export function classify(text) {
  const t = text.toLowerCase();
  if (/аварійн|екстрен/.test(t)) return 'emergency';
  if (/прогноз на|графік[и]? на \d|розклад відключень/.test(t) && mentionedGroups(t).length >= 6) return 'forecast';
  if (/змін|оновлен|черг|вмика|вимика|вимкн|увімкн|відключ|застосовано|застосован|графік/.test(t)) return 'change';
  if (/світл|електро|енерг/.test(t)) return 'info';
  return null;
}

const MONTHS = ['січ', 'лют', 'берез', 'квіт', 'трав', 'черв', 'лип', 'серп', 'верес', 'жовт', 'листоп', 'груд'];

/** "Прогноз на 14 грудня" -> "2026-12-14" (year taken from the post date; handles New Year). */
export function forecastDate(text, postDateIso) {
  const m = text.match(/на\s+(\d{1,2})\s+([а-яіїєґ]+)/i);
  if (!m) return null;
  const mi = MONTHS.findIndex((p) => m[2].toLowerCase().startsWith(p));
  if (mi < 0) return null;
  const post = new Date(postDateIso || Date.now());
  let year = post.getUTCFullYear();
  if (mi === 0 && post.getUTCMonth() === 11) year += 1;
  return `${year}-${String(mi + 1).padStart(2, '0')}-${String(Number(m[1])).padStart(2, '0')}`;
}

/**
 * Parses an "ElectroNews"-style forecast: blocks "Групи 1.1 і 1.2" followed by lines
 * "⚫️09:00 відключення (1.1)" / "🟢13:30 увімкнення". Returns { "1.1": [48 x 'on'|'off'], ... }
 * for the groups it could read. A line with "(1.1)" applies to that group only.
 * The state before the first event is the opposite of that event.
 */
export function parseForecast(text) {
  const out = {};
  const blocks = text.split(/\n(?=\s*Груп[аи]\s+\d)/);
  for (const block of blocks) {
    const head = block.match(/^\s*Груп[аи]\s+([^\n]+)/);
    if (!head) continue;
    const groups = mentionedGroups(head[1]);
    if (!groups.length) continue;
    const events = Object.fromEntries(groups.map((g) => [g, []]));
    for (const line of block.split('\n').slice(1)) {
      // Full words or short forms: "відключення", "відкл.", "увімк.(4.1)", "увімкнення*".
      const m = line.match(/(\d{1,2}):(\d{2})\s*(відкл|вимк|увімк|вмик|включ)[а-яіїєґ']*\.?\*?\s*(?:\(([^)]*)\))?/i);
      if (!m) continue;
      const slot = Number(m[1]) * 2 + (Number(m[2]) >= 30 ? 1 : 0);
      const to = /^(відк|вимк)/i.test(m[3]) ? 'off' : 'on';
      const only = m[4] ? mentionedGroups(m[4]) : [];
      for (const g of only.length ? only.filter((x) => events[x]) : groups) events[g].push({ slot, to });
    }
    // A block that lists events (for the other group of the pair) or says "<без відключень>" means
    // that a group with no events of its own has power all day. An empty or cut block says nothing.
    const knownBlock = /без\s+відключень/i.test(block) || groups.some((g) => events[g].length);
    for (const g of groups) {
      const ev = events[g].sort((a, b) => a.slot - b.slot);
      if (!ev.length) {
        if (knownBlock) out[g] = Array(48).fill('on');
        continue;
      }
      let cur = ev[0].to === 'off' ? 'on' : 'off';
      const slots = [];
      let k = 0;
      for (let s = 0; s < 48; s++) {
        while (k < ev.length && ev[k].slot <= s) cur = ev[k++].to;
        slots.push(cur);
      }
      out[g] = slots;
    }
  }
  return out;
}

/** DTEK hour values ("yes", "no", "first", ...) -> 48 half-hour slots: on / off / maybe. */
const HOUR_TO_SLOTS = {
  yes: ['on', 'on'], no: ['off', 'off'], first: ['off', 'on'], second: ['on', 'off'],
  maybe: ['maybe', 'maybe'], mfirst: ['maybe', 'on'], msecond: ['on', 'maybe'],
};
export function dtekSlots(hours) {
  const slots = [];
  for (let h = 1; h <= 24; h++) slots.push(...(HOUR_TO_SLOTS[hours?.[String(h)]] || [null, null]));
  return slots;
}

const hhmm = (s) => `${String(Math.floor(s / 2)).padStart(2, '0')}:${s % 2 ? '30' : '00'}`;

/** Half-hour ranges where two slot lists disagree (maybe counts as off). [{from, to}] in HH:MM. */
export function differences(a, b) {
  const off = (v) => v === 'off' || v === 'maybe';
  const out = [];
  let start = -1;
  for (let s = 0; s <= 48; s++) {
    const diff = s < 48 && a[s] != null && b[s] != null && off(a[s]) !== off(b[s]);
    if (diff && start < 0) start = s;
    if (!diff && start >= 0) { out.push({ from: hhmm(start), to: hhmm(s) }); start = -1; }
  }
  return out;
}
