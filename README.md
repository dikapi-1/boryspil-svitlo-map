# Світло Бориспіль

Карта Борисполя, на якій кожен будинок пофарбовано за чергою відключень світла (1.1–6.2),
а в режимі «Зараз» видно, чи є світло за графіком ДТЕК саме зараз.

Неофіційний проєкт, не пов'язаний з ДТЕК.

## Звідки дані

| Що | Джерело | Як часто |
|---|---|---|
| Черга кожного будинку | сайт [ДТЕК КРЕМ](https://www.dtek-krem.com.ua/ua/shutdowns), форма «Перевірка за адресою» | раз на добу |
| Погодинний графік черг | [outage-data-ua](https://github.com/Baskerville42/outage-data-ua) (`kyiv-region.json`), запасний варіант `site/data/schedule.json` | сайт читає при відкритті й кожні 15 хв |
| Контури будинків і адреси | © [OpenStreetMap](https://www.openstreetmap.org/copyright) через Overpass API | раз на тиждень |

Сайт ДТЕК захищений від ботів, тому збирач відкриває сторінку в headless Chromium (Playwright)
і робить ті самі запити, що й форма на сайті: `POST /ua/ajax` з `method=getHomeNum`.
Один запит повертає всі будинки вулиці, тож на все місто (~490 вулиць) йде близько 12 хвилин.

## Як адреси потрапляють на карту

Лише ~13% будівель Борисполя мають адресу в OpenStreetMap, тому розміщення буває різної точності:

1. **Точно**: адреса з ДТЕК збігається з адресою будівлі в OSM (суцільна рамка).
2. **Приблизно**: номер між двома відомими сусідами на тій самій вулиці, позицію інтерпольовано
   й прив'язано до найближчої будівлі без адреси (пунктирна рамка) або показано точкою.
3. **На вулиці**: якщо сусідів немає, будинки перелічено у спливному вікні пунктирної лінії вулиці.

Що краще адреси заповнені в OpenStreetMap, то точніша карта: додаючи адреси будинків в OSM, ви покращуєте й цю карту.
Список адрес, які не вдалося розмістити зовсім, лежить у `data/unplaced.json`.

## Структура

```
collector/collect-groups.mjs   черги з сайту ДТЕК -> site/data/groups.json (+ schedule.json)
collector/fetch-osm.mjs        будівлі, адреси, вулиці з OSM -> data/osm.json
collector/build-map.mjs        зіставлення -> site/data/map.geojson, site/data/meta.json
lib/normalize.mjs, lib/match.mjs   нормалізація назв вулиць і номерів, зіставлення
site/                          статичний сайт (Leaflet), публікується на GitHub Pages
.github/workflows/collect.yml  щоденний збір даних + публікація
.github/workflows/pages.yml    публікація сайту
```

## Запуск локально

```bash
npm ci
npx playwright install chromium
npm run osm       # раз на тиждень
npm run collect   # ~12 хв; --limit 5 для швидкої перевірки
npm run build
npx serve site    # або будь-який статичний сервер
npm test
```

## Налаштування GitHub Pages

Settings → Pages → Build and deployment → Source: **GitHub Actions**.
Після цього запустіть Actions → «Collect data» → Run workflow (з галочкою «Download OpenStreetMap buildings again» для першого запуску).
