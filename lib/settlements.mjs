// Settlements of the Boryspil hromada: the city and its 18 villages.
// `dtek` is the settlement's name in the DTEK KREM street list, `name` its name in OpenStreetMap.
// Village streets are stored with the village in front ("с. Іванків, вул. Зелена"), so street names
// stay unique across the hromada (every village has its own "вул. Шевченка").

export const CITY = 'м. Бориспіль';

// DTEK lists all villages of one name in the region under one name: these lists are several times bigger
// than the village (Тарасівка: 178 streets for ~170 people) and mix groups on one street. Their houses
// are not drawn on the map (they could belong to another village); search still finds them, as on DTEK's site.
const MERGED = new Set(['Тарасівка', 'Андріївка', 'Григорівка']);

export const VILLAGES = [
  'Іванків', 'Глибоке', 'Городище', 'Кучаків', 'Артемівка', 'Лебедин', 'Мала Стариця', 'Сулимівка', 'Любарці',
  'Тарасівка', 'Рогозів', 'Кириївщина', 'Сеньківка', 'Андріївка', 'Велика Стариця', 'Горобіївка', 'Григорівка', 'Перегуди',
].map((name) => ({ name, dtek: `с. ${name}`, ...(MERGED.has(name) ? { merged: true } : {}) }));

export const SETTLEMENTS = [{ name: 'Бориспіль', dtek: CITY, city: true }, ...VILLAGES];

const SEP = ', ';

/** Street key used in groups.json and on the site. */
export const streetKey = (dtek, street) => (dtek === CITY ? street : `${dtek}${SEP}${street}`);

/** "с. Іванків, вул. Зелена" -> { dtek: "с. Іванків", street: "вул. Зелена" }; city streets have no prefix. */
export function splitStreetKey(key) {
  for (const v of VILLAGES) if (key.startsWith(v.dtek + SEP)) return { dtek: v.dtek, street: key.slice(v.dtek.length + SEP.length) };
  return { dtek: CITY, street: key };
}
