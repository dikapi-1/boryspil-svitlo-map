// Where live information comes from. All free and public.
//
// Telegram channels are read through their public web preview (t.me/s/<channel>), no account needed.
// `filter` keeps only posts about electricity in our area; channels without it are local and fully relevant.

export const TELEGRAM = [
  {
    channel: 'electronewsboryspil',
    name: 'ElectroNews Бориспіль',
    // Daily "Прогноз на ..." post with the schedule by groups, edited during the day; it is parsed and
    // compared with the DTEK schedule.
    forecast: true,
    pages: 2,
    // Residents' comments under the posts (needs Telegram API secrets, see collector/fetch-comments.mjs).
    comments: true,
  },
  {
    channel: 'boryspilnews',
    name: 'BoryspilNews',
    filter: /світл|електро|відключен|ДТЕК|знеструм/i,
  },
  {
    channel: 'dtek_ua',
    name: 'ДТЕК (офіційний)',
    filter: /Київщин|Київськ\S* обл|КРЕМ|Бориспіл/i,
  },
  {
    channel: 'ukrenergo',
    name: 'Укренерго',
    filter: /графік|відключен|обмежен/i,
  },
  {
    channel: 'kyivoda',
    name: 'Київська ОВА',
    filter: /(світл|електр|енерг)[\s\S]*(відключ|графік|знеструм)|(відключ|графік|знеструм)[\s\S]*(світл|електр|енерг)/i,
  },
];

// Mirror of the DTEK schedules, updated every few minutes (MIT): https://github.com/Baskerville42/outage-data-ua
export const OUTAGE_DATA_UA = 'https://raw.githubusercontent.com/Baskerville42/outage-data-ua/main/data/kyiv-region.json';
