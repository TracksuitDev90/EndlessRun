// The game's files kept on the device (the service worker, sw.js): the next
// visit starts from them instead of the network, and starts with no network
// at all. Registered once the title screen is up, so it never competes with
// the first load; the files that load fetched before it was there are handed
// to it to keep (from the browser's cache, not fetched again).
//
// Not on a local address (a development server: there, a file that changed
// without its version being rewritten must still show), unless asked with
// ?sw; ?nosw lets go of it on this device.
export function keepOffline() {
  if (!('serviceWorker' in navigator)) return;
  const q = new URLSearchParams(location.search);
  const sw = navigator.serviceWorker;
  if (q.has('nosw')) {
    sw.getRegistrations()
      .then((rs) => rs.forEach((r) => r.unregister()))
      .catch(() => {});
    return;
  }
  const local = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.)/.test(location.hostname) || location.protocol === 'file:';
  if (local && !q.has('sw')) return;
  sw.register('sw.js', { updateViaCache: 'none' })
    .then(() => sw.ready)
    .then((reg) => {
      const urls = performance.getEntriesByType('resource').map((r) => r.name);
      reg.active?.postMessage({ type: 'keep', urls });
    })
    .catch(() => {
      /* not kept: every visit simply loads from the network, as before */
    });
}
