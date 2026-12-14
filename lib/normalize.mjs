// Normalization of street names and house numbers so that DTEK addresses
// ("вул. Камінського Сергія", "107-А") match OpenStreetMap ones
// ("вулиця Сергія Камінського", "107а"). Pure functions, work in Node and in the browser.

const TYPE_WORDS = [
  ['вул', ['вулиця', 'вул']],
  ['пров', ['провулок', 'пров']],
  ['просп', ['проспект', 'просп']],
  ['бульв', ['бульвар', 'бульв']],
  ['пл', ['площа', 'пл', 'майдан']],
  ['туп', ['тупик', 'туп']],
  ['проїзд', ['проїзд']],
  ['узвіз', ['узвіз']],
  ['шосе', ['шосе']],
  ['масив', ['масив', 'мкр', 'мікрорайон', 'житловий', 'жм']],
  ['набер', ['набережна']],
  ['алея', ['алея']],
  ['вʼїзд', ['вʼїзд', 'візд']],
  ['лінія', ['лінія']],
];
const TYPE_LOOKUP = new Map();
for (const [canon, words] of TYPE_WORDS) for (const w of words) TYPE_LOOKUP.set(w, canon);

function clean(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[’'ʼ`"«»]/g, 'ʼ')
    .replace(/ё/g, 'е')
    .replace(/\./g, ' ')
    .replace(/(\p{L})-(\p{L})/gu, '$1 $2') // "Байди-Вишневецького" = "Байди Вишневецького"
    .replace(/[,()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Returns {type, tokens} for a street name. Type is '' when the name has none. */
export function parseStreet(name) {
  const words = clean(name).split(' ').filter(Boolean);
  let type = '';
  const tokens = [];
  for (const w of words) {
    const t = TYPE_LOOKUP.get(w);
    if (t && (!type || t === type)) { type = t; continue; } // also drops a repeated "пров. пров."
    tokens.push(w.replace(/^(\d+)-?\p{L}{0,3}$/u, '$1')); // "2-га", "2-а", "2" -> "2"
  }
  tokens.sort();
  return { type, tokens };
}

/** Full key (type + sorted words) and a loose key (words only). */
export function streetKeys(name) {
  const { type, tokens } = parseStreet(name);
  const loose = tokens.join(' ');
  return { full: `${type}|${loose}`, loose };
}

const LAT2CYR = { a: 'а', b: 'б', v: 'в', g: 'г', d: 'д', e: 'е', k: 'к', m: 'м', h: 'н', o: 'о', p: 'р', c: 'с', t: 'т', x: 'х', i: 'і', y: 'у' };

/** "107-А" -> "107а", "12 корп. 2" -> "12к2", "47/100" stays. */
export function houseKey(h) {
  let s = String(h || '').toLowerCase().trim();
  s = s.replace(/корп(ус)?\.?/g, 'к').replace(/буд(инок)?\.?/g, '');
  s = s.replace(/[a-z]/g, (c) => LAT2CYR[c] || c);
  s = s.replace(/[\s\-–"'.]/g, '');
  return s;
}

/** Leading integer of a house number, or null. "107а" -> 107. */
export function houseNumber(h) {
  const m = String(h || '').match(/^\s*(\d+)/);
  return m ? Number(m[1]) : null;
}
