/**
 * Folder Search API — Cloudflare Worker
 * Professional multi-source search for "My space" folders.
 *
 * GET /v1/search?type=music&q=burna+boy&limit=15
 *
 * Design goals (Apple / Meta / xAI bar):
 *  - Unified, stable item shape so clients never special-case sources
 *  - Parallel upstream fetches + short timeouts
 *  - Cloudflare Cache API for repeated queries
 *  - Perfect CORS (including preflight)
 *  - Clean error envelope, never leak upstream noise
 *  - Deduplication + quality ranking when combining sources
 *  - Stable keys so "Add to folder" is idempotent
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
  "Access-Control-Max-Age": "86400",
  "Access-Control-Expose-Headers": "X-Cache, X-Source",
};

const MAX_LIMIT = 15;
const DEFAULT_LIMIT = 15;
const UPSTREAM_TIMEOUT_MS = 6500;
const CACHE_TTL_SECONDS = 300; // 5 min

const SUPPORTED = new Set([
  "music",
  "albums",
  "podcasts",
  "artists",
  "series",
  "anime",
  "manga",
  "books",
  "comics",
  "movies",
  "youtubers",
  "games",
  "board",
  "football",
]);

// Types that intentionally return empty until a solid source is wired
const STUB_TYPES = new Set(["movies", "youtubers", "games", "board", "football"]);

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return err("method_not_allowed", "Only GET is supported", 405);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/" || path === "/health") {
        return ok({
          service: "folder-search",
          version: "1.0.0",
          types: [...SUPPORTED],
          endpoint: "/v1/search?type=&q=&limit=15",
        });
      }

      if (path === "/v1/search") {
        return handleSearch(url, request, ctx);
      }

      return err("not_found", `Unknown path: ${path}`, 404);
    } catch (e) {
      console.error("unhandled", e);
      return err("internal", "Unexpected error", 500);
    }
  },
};

/* ───────────────────── Search router ───────────────────── */

async function handleSearch(url, request, ctx) {
  const type = (url.searchParams.get("type") || "").trim().toLowerCase();
  const q = (url.searchParams.get("q") || "").trim();
  let limit = parseInt(url.searchParams.get("limit") || String(DEFAULT_LIMIT), 10);
  if (isNaN(limit) || limit < 1) limit = DEFAULT_LIMIT;
  if (limit > MAX_LIMIT) limit = MAX_LIMIT;

  if (!type || !SUPPORTED.has(type)) {
    return err("bad_type", `type must be one of: ${[...SUPPORTED].join(", ")}`, 400);
  }
  if (!q) {
    return err("empty_q", "q is required and must be non-empty", 400);
  }
  if (q.length > 200) {
    return err("bad_q", "q is too long (max 200)", 400);
  }

  if (STUB_TYPES.has(type)) {
    return ok({ data: [] }, { "X-Source": "stub" });
  }

  // Cache key ignores trailing whitespace / order of params
  const cacheKey = new Request(
    `https://folder-search.cache/v1/search?type=${type}&q=${encodeURIComponent(q.toLowerCase())}&limit=${limit}`,
    { method: "GET" }
  );

  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set("X-Cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers });
  }

  let items = [];
  let sourceTag = type;

  try {
    switch (type) {
      case "music":
        items = await searchMusic(q, limit);
        sourceTag = "itunes+deezer";
        break;
      case "albums":
        items = await searchAlbums(q, limit);
        sourceTag = "itunes";
        break;
      case "podcasts":
        items = await searchPodcasts(q, limit);
        sourceTag = "itunes";
        break;
      case "artists":
        items = await searchArtists(q, limit);
        sourceTag = "deezer+itunes";
        break;
      case "series":
        items = await searchSeries(q, limit);
        sourceTag = "tvmaze";
        break;
      case "anime":
        items = await searchAnime(q, limit);
        sourceTag = "jikan";
        break;
      case "manga":
        items = await searchManga(q, limit);
        sourceTag = "jikan";
        break;
      case "books":
        items = await searchBooks(q, limit, false);
        sourceTag = "openlibrary";
        break;
      case "comics":
        items = await searchBooks(q, limit, true);
        sourceTag = "openlibrary";
        break;
      default:
        items = [];
    }
  } catch (e) {
    console.error("source failed", type, e);
    return err("source_failed", "Upstream search failed", 502);
  }

  // Hard cap
  items = items.slice(0, limit);

  const body = JSON.stringify({ ok: true, data: items });
  const response = new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
      "X-Cache": "MISS",
      "X-Source": sourceTag,
      ...CORS,
    },
  });

  // Store in CF edge cache (non-blocking)
  ctx.waitUntil(cache.put(cacheKey, response.clone()));

  return response;
}

/* ───────────────────── Music (iTunes + Deezer) ───────────────────── */

async function searchMusic(q, limit) {
  const [itunes, deezer] = await Promise.all([
    fetchJson(
      `https://itunes.apple.com/search?media=music&entity=song&term=${encodeURIComponent(q)}&limit=${limit}`,
      { timeout: UPSTREAM_TIMEOUT_MS }
    ).catch(() => null),
    fetchJson(
      `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}`,
      { timeout: UPSTREAM_TIMEOUT_MS }
    ).catch(() => null),
  ]);

  const mapped = [];

  if (itunes && Array.isArray(itunes.results)) {
    for (const t of itunes.results) {
      if (t.wrapperType !== "track" && t.kind !== "song") continue;
      mapped.push({
        key: `itunes:song:${t.trackId}`,
        title: clean(t.trackName),
        sub: clean(t.artistName),
        img: artwork(t.artworkUrl100 || t.artworkUrl60, 600),
        preview: t.previewUrl || "",
        info: [t.releaseDate ? t.releaseDate.slice(0, 4) : "", clean(t.collectionName)]
          .filter(Boolean)
          .join(" · "),
        link: t.trackViewUrl || t.collectionViewUrl || "",
        _score: 2, // prefer iTunes for richer artwork + stable ids
        _norm: normKey(t.trackName, t.artistName),
      });
    }
  }

  if (deezer && Array.isArray(deezer.data)) {
    for (const t of deezer.data) {
      mapped.push({
        key: `deezer:track:${t.id}`,
        title: clean(t.title),
        sub: clean(t.artist && t.artist.name),
        img: (t.album && (t.album.cover_xl || t.album.cover_big || t.album.cover_medium)) || "",
        preview: t.preview || "",
        info: [t.album && t.album.title ? clean(t.album.title) : "", formatDuration(t.duration)]
          .filter(Boolean)
          .join(" · "),
        link: t.link || (t.album && t.album.link) || "",
        _score: 1,
        _norm: normKey(t.title, t.artist && t.artist.name),
      });
    }
  }

  return dedupeAndRank(mapped, limit);
}

/* ───────────────────── Albums ───────────────────── */

async function searchAlbums(q, limit) {
  const data = await fetchJson(
    `https://itunes.apple.com/search?media=music&entity=album&term=${encodeURIComponent(q)}&limit=${limit}`,
    { timeout: UPSTREAM_TIMEOUT_MS }
  );
  const out = [];
  for (const a of data.results || []) {
    if (a.collectionType !== "Album" && a.wrapperType !== "collection") continue;
    out.push({
      key: `itunes:album:${a.collectionId}`,
      title: clean(a.collectionName),
      sub: clean(a.artistName),
      img: artwork(a.artworkUrl100, 600),
      preview: "",
      info: [a.releaseDate ? a.releaseDate.slice(0, 4) : "", a.trackCount ? `${a.trackCount} tracks` : ""]
        .filter(Boolean)
        .join(" · "),
      link: a.collectionViewUrl || "",
    });
  }
  return out.slice(0, limit);
}

/* ───────────────────── Podcasts ───────────────────── */

async function searchPodcasts(q, limit) {
  const data = await fetchJson(
    `https://itunes.apple.com/search?media=podcast&term=${encodeURIComponent(q)}&limit=${limit}`,
    { timeout: UPSTREAM_TIMEOUT_MS }
  );
  const out = [];
  for (const p of data.results || []) {
    out.push({
      key: `itunes:podcast:${p.collectionId || p.trackId}`,
      title: clean(p.collectionName || p.trackName),
      sub: clean(p.artistName),
      img: artwork(p.artworkUrl600 || p.artworkUrl100, 600),
      preview: "",
      info: clean(p.primaryGenreName) || "",
      link: p.collectionViewUrl || p.trackViewUrl || "",
    });
  }
  return out.slice(0, limit);
}

/* ───────────────────── Artists (Deezer primary + iTunes fallback) ───────────────────── */

async function searchArtists(q, limit) {
  const [deezer, itunes] = await Promise.all([
    fetchJson(`https://api.deezer.com/search/artist?q=${encodeURIComponent(q)}&limit=${limit}`, {
      timeout: UPSTREAM_TIMEOUT_MS,
    }).catch(() => null),
    fetchJson(
      `https://itunes.apple.com/search?media=music&entity=musicArtist&term=${encodeURIComponent(q)}&limit=${limit}`,
      { timeout: UPSTREAM_TIMEOUT_MS }
    ).catch(() => null),
  ]);

  const mapped = [];

  if (deezer && Array.isArray(deezer.data)) {
    for (const a of deezer.data) {
      mapped.push({
        key: `deezer:artist:${a.id}`,
        title: clean(a.name),
        sub: a.nb_fan ? `${formatFans(a.nb_fan)} fans` : "",
        img: a.picture_xl || a.picture_big || a.picture_medium || "",
        preview: "",
        info: "",
        link: a.link || "",
        _score: 2,
        _norm: normKey(a.name, ""),
      });
    }
  }

  if (itunes && Array.isArray(itunes.results)) {
    for (const a of itunes.results) {
      mapped.push({
        key: `itunes:artist:${a.artistId}`,
        title: clean(a.artistName),
        sub: clean(a.primaryGenreName),
        img: "", // iTunes artist search rarely returns artwork
        preview: "",
        info: "",
        link: a.artistLinkUrl || "",
        _score: 1,
        _norm: normKey(a.artistName, ""),
      });
    }
  }

  return dedupeAndRank(mapped, limit);
}

/* ───────────────────── TV Series (TVmaze) ───────────────────── */

async function searchSeries(q, limit) {
  const data = await fetchJson(
    `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q)}`,
    { timeout: UPSTREAM_TIMEOUT_MS }
  );
  const out = [];
  for (const row of data || []) {
    const s = row.show;
    if (!s) continue;
    out.push({
      key: `tvmaze:show:${s.id}`,
      title: clean(s.name),
      sub: (s.genres || []).slice(0, 3).join(" · ") || clean(s.type),
      img: (s.image && (s.image.original || s.image.medium)) || "",
      preview: "",
      info: [s.premiered ? s.premiered.slice(0, 4) : "", s.status, s.network && s.network.name]
        .filter(Boolean)
        .join(" · "),
      link: s.officialSite || s.url || "",
    });
  }
  return out.slice(0, limit);
}

/* ───────────────────── Anime / Manga (Jikan) ───────────────────── */

async function searchAnime(q, limit) {
  const data = await fetchJson(
    `https://api.jikan.moe/v4/anime?sfw=true&q=${encodeURIComponent(q)}&limit=${limit}`,
    { timeout: UPSTREAM_TIMEOUT_MS }
  );
  return mapJikan(data, "anime", limit);
}

async function searchManga(q, limit) {
  const data = await fetchJson(
    `https://api.jikan.moe/v4/manga?sfw=true&q=${encodeURIComponent(q)}&limit=${limit}`,
    { timeout: UPSTREAM_TIMEOUT_MS }
  );
  return mapJikan(data, "manga", limit);
}

function mapJikan(data, kind, limit) {
  const out = [];
  for (const a of (data && data.data) || []) {
    const img =
      (a.images && a.images.jpg && (a.images.jpg.large_image_url || a.images.jpg.image_url)) ||
      (a.images && a.images.webp && a.images.webp.large_image_url) ||
      "";
    out.push({
      key: `jikan:${kind}:${a.mal_id}`,
      title: clean(a.title_english || a.title),
      sub: clean(a.title_japanese || a.title),
      img,
      preview: "",
      info: [
        a.year || (a.published && a.published.from && String(a.published.from).slice(0, 4)),
        a.type,
        a.score ? `★ ${a.score}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      link: a.url || "",
    });
  }
  return out.slice(0, limit);
}

/* ───────────────────── Books / Comics (Open Library) ───────────────────── */

async function searchBooks(q, limit, comicsOnly) {
  const term = comicsOnly ? `${q} subject:comics` : q;
  const data = await fetchJson(
    `https://openlibrary.org/search.json?q=${encodeURIComponent(term)}&limit=${limit}`,
    { timeout: UPSTREAM_TIMEOUT_MS }
  );
  const out = [];
  for (const b of (data && data.docs) || []) {
    const coverId = b.cover_i;
    const img = coverId
      ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg`
      : "";
    const authors = (b.author_name || []).slice(0, 2).join(", ");
    out.push({
      key: `ol:work:${b.key || b.cover_edition_key || b.edition_key?.[0] || b.title}`,
      title: clean(b.title),
      sub: clean(authors),
      img,
      preview: "",
      info: [b.first_publish_year, (b.subject || []).slice(0, 2).join(", ")].filter(Boolean).join(" · "),
      link: b.key ? `https://openlibrary.org${b.key}` : "",
    });
  }
  return out.slice(0, limit);
}

/* ───────────────────── Shared helpers ───────────────────── */

async function fetchJson(url, { timeout = UPSTREAM_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "FolderSearch/1.0 (+https://talesapi.workers.dev)",
      },
    });
    if (!res.ok) {
      throw new Error(`upstream ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function dedupeAndRank(items, limit) {
  // Prefer higher _score, then keep first occurrence of a normalized title+artist
  items.sort((a, b) => (b._score || 0) - (a._score || 0));
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const k = it._norm || normKey(it.title, it.sub);
    if (seen.has(k)) continue;
    seen.add(k);
    // strip internal fields
    const { _score, _norm, ...cleanItem } = it;
    out.push(cleanItem);
    if (out.length >= limit) break;
  }
  return out;
}

function normKey(title, artist) {
  return `${(title || "").toLowerCase().replace(/[^a-z0-9]/g, "")}|${(artist || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")}`;
}

function clean(s) {
  if (s == null) return "";
  return String(s).replace(/\s+/g, " ").trim();
}

function artwork(url, size) {
  if (!url) return "";
  // iTunes artworkUrl100 → replace with larger size
  return url.replace(/\/\d+x\d+bb/, `/${size}x${size}bb`).replace(/100x100/, `${size}x${size}`);
}

function formatDuration(sec) {
  if (sec == null || isNaN(sec)) return "";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatFans(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(n);
}

function ok(data, extraHeaders = {}) {
  return new Response(JSON.stringify({ ok: true, ...data }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS,
      ...extraHeaders,
    },
  });
}

function err(code, message, status = 400) {
  return new Response(
    JSON.stringify({
      ok: false,
      error: { code, message },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        ...CORS,
      },
    }
  );
}
