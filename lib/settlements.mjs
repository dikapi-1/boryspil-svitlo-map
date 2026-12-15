// Settlements of the Boryspil hromada: the city and its 18 villages.
// `dtek` is the settlement's name in the DTEK KREM street list, `name` its name in OpenStreetMap.
// Village streets are stored with the village in front ("с. Іванків, вул. Зелена"), so street names
// stay unique across the hromada (every village has its own "вул. Шевченка").

export const CITY = 'м. Бориспіль';

export const VILLAGES = [
  'Іванків', 'Глибоке', 'Городище', 'Кучаків', 'Артемівка', 'Лебедин', 'Мала Стариця', 'Сулимівка', 'Любарці',
  'Тарасівка', 'Рогозів', 'Кириївщина', 'Сеньківка', 'Андріївка', 'Велика Стариця', 'Горобіївка', 'Григорівка', 'Перегуди',
].map((name) => ({ name, dtek: `с. ${name}` }));

export const SETTLEMENTS = [{ name: 'Бориспіль', dtek: CITY, city: true }, ...VILLAGES];

const SEP = ', ';

/** Street key used in groups.json and on the site. */
export const streetKey = (dtek, street) => (dtek === CITY ? street : `${dtek}${SEP}${street}`);

/** "с. Іванків, вул. Зелена" -> { dtek: "с. Іванків", street: "вул. Зелена" }; city streets have no prefix. */
export function splitStreetKey(key) {
  for (const v of VILLAGES) if (key.startsWith(v.dtek + SEP)) return { dtek: v.dtek, street: key.slice(v.dtek.length + SEP.length) };
  return { dtek: CITY, street: key };
}
