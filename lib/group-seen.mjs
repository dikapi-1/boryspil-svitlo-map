// Houses with several connections are listed by DTEK with several groups ("1.1,3.2"), but not every
// day: on some days the address form gives only one of them, a different one each time. The site
// then showed "1.1" one day and "3.2" the next for the same house (~450 houses in the week of 15.12).
//
// For houses that DTEK has listed with more than one group, the day each group was last seen is kept
// (data/group-seen.json), and a group seen in the last KEEP_DAYS days is added back when today's answer
// leaves it out. A house that has only ever had one group is not tracked, so a plain move from one
// group to another (1.1 -> 6.1) shows at once.
//
//   seen: { "<street>|<house>": { "<group>": "YYYY-MM-DD" } }
//
// Pure function, tested in test/group-seen.test.mjs.

export const KEEP_DAYS = 7;

const split = (v) => (v ? v.split(',').filter(Boolean) : []);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

/**
 * streets: { street: { house: "1.1,3.2" } } from today's run (changed in place: groups added back).
 * seen: the previous seen map (or null). today: "YYYY-MM-DD".
 * Returns { seen, restored } with the new seen map and the number of houses that got a group back.
 */
export function mergeSeen(streets, seen, today) {
  const next = {};
  let restored = 0;
  for (const [street, houses] of Object.entries(streets)) {
    for (const [house, value] of Object.entries(houses)) {
      const key = `${street}|${house}`;
      const now = split(value);
      const before = seen?.[key];
      if (!before && now.length < 2) continue;
      const days = { ...(before || {}) };
      for (const g of now) days[g] = today;
      for (const [g, d] of Object.entries(days)) if (daysBetween(d, today) > KEEP_DAYS) delete days[g];
      const extra = Object.keys(days).filter((g) => !now.includes(g));
      if (now.length && extra.length) {
        houses[house] = [...now, ...extra].join(',');
        restored++;
      }
      if (Object.keys(days).length > 1) next[key] = days;
    }
  }
  // Streets that did not answer today keep their entries as they were.
  for (const [key, days] of Object.entries(seen || {})) {
    if (next[key]) continue;
    const street = key.slice(0, key.lastIndexOf('|'));
    if (!streets[street]) next[key] = days;
  }
  return { seen: next, restored };
}
