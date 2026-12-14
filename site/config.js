// Settings for the public site.
// VISICOM_KEY: key for the Visicom Data API (https://api.visicom.ua). With a key, searching an
// address shows its exact location. Without one, search uses only the map's own data.
// On GitHub Pages the key is filled in from the repository secret VISICOM_KEY at deploy time
// (see .github/workflows/pages.yml), so it is not stored in the repository.
// Visicom's terms allow only temporary caching, so results are kept in memory for the visit only.
// REPORTS_URL: address of the Cloudflare Worker that takes residents' "is there power now?" reports
// (worker/, deployed by .github/workflows/worker.yml). Empty hides the buttons and the map marks.
window.SVITLO_CONFIG = {
  VISICOM_KEY: '',
  REPORTS_URL: 'https://svitlo-reports.dikapichan.workers.dev',
};
