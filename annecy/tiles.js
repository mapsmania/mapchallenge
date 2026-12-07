/* ───────── Elevation tile loading ─────────
   Downloads every tile in the grid at the same time (the browser limits connections per host
   itself), draws each into the mosaic canvas as it arrives, and remembers the tiles in the
   browser's Cache Storage so the next visit needs no network at all for the terrain.

   * Parallel: all tiles are requested at once with Promise.all instead of one after another.
   * Cached: tiles are static elevation data, so a cached copy is always good. The cache is
     best effort: if Cache Storage is unavailable (private browsing, quota) it is skipped.
   * Retried: a flaky connection gets 3 attempts per tile with a short back-off before the
     game gives up. A cached tile that fails to decode is evicted so the retry re-downloads it.
   * Same pixels as before: tiles are decoded with the browser's normal image decoder and drawn
     to the canvas exactly as the old Image + drawImage path did, so elevations are unchanged. */

export const TILE_CACHE_NAME = 'hangglide-tiles-v1';

export async function loadTilesInto(ctx, {
  zoom, xMin, xMax, yMin, yMax, tileSize,
  urlFor = (z, x, y) => `https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`,
  onProgress = () => {},
  attempts = 3,
  retryDelayMs = 400,
  env = globalThis                       // injectable for tests: { caches, fetch, createImageBitmap, Image }
}) {
  const total = (xMax - xMin + 1) * (yMax - yMin + 1);
  let done = 0;

  let cachePromise = null;
  const openCache = () => {
    if (!cachePromise) {
      cachePromise = env.caches
        ? env.caches.open(TILE_CACHE_NAME).catch(() => null)
        : Promise.resolve(null);
    }
    return cachePromise;
  };

  async function fetchBlob(url) {
    const cache = await openCache();
    if (cache) {
      try {
        const hit = await cache.match(url);
        if (hit) return await hit.blob();
      } catch { /* fall through to the network */ }
    }
    const res = await env.fetch(url, { mode: 'cors' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (cache) {
      const copy = res.clone();
      cache.put(url, copy).catch(() => {});      // store in the background; failure is harmless
    }
    return res.blob();
  }

  async function decode(blob) {
    if (env.createImageBitmap) return env.createImageBitmap(blob);
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = new env.Image();
      img.src = objectUrl;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async function loadTile(x, y) {
    const url = urlFor(zoom, x, y);
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const image = await decode(await fetchBlob(url));
        ctx.drawImage(image, (x - xMin) * tileSize, (y - yMin) * tileSize, tileSize, tileSize);
        image.close?.();
        done++;
        onProgress(done, total);
        return;
      } catch (err) {
        lastError = err;
        const cache = await openCache();
        if (cache) cache.delete(url).catch(() => {});   // never retry a bad cached copy
        if (attempt < attempts) await new Promise(r => setTimeout(r, retryDelayMs * attempt));
      }
    }
    throw new Error(`Could not load elevation tile ${zoom}/${x}/${y}: ${lastError?.message || lastError}`);
  }

  const jobs = [];
  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) jobs.push(loadTile(x, y));
  }
  await Promise.all(jobs);
  return total;
}
