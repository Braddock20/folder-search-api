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
 *  - Graceful degradation: if one source dies, others still return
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
const UPSTREAM_TIMEOUT_MS = 7000;
const CACHE_TTL_SECONDS = 300; // 5 min default
const CACHE_TTL_FOOTBALL = 3600; // 1 hour — API-Football free is 100 req/day
const CACHE_TTL_GAMES = 900; // 15 min — RAWG 20k/mo, still be kind

// ── Provider keys (keep private; rotate if leaked) ──
const TMDB_API_KEY = "8ac74910f75174c0daf6a00bb0ef7cb0";
const RAWG_API_KEY = "e9a5f8baf04f42d29835af01c1382ba8";
const APIFOOTBALL_KEY = "e16ecc0447b8d6b60ff412ed2d697483";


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

const STUB_TYPES = new Set(["board"]); // remaining stub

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
          version: "1.5.0",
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

  const cacheKey = new Request(
    `https://folder-search.cache/v1.5.1/search?type=${type}&q=${encodeURIComponent(q.toLowerCase())}&limit=${limit}`,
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
        sourceTag = "itunes+deezer";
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
        sourceTag = "anilist+kitsu";
        break;
      case "manga":
        items = await searchManga(q, limit);
        sourceTag = "anilist+kitsu";
        break;
      case "books":
        items = await searchBooks(q, limit, false);
        sourceTag = "openlibrary";
        break;
      case "comics":
        items = await searchBooks(q, limit, true);
        sourceTag = "openlibrary";
        break;
      case "movies":
        items = await searchMovies(q, limit);
        sourceTag = "omdb+itunes+tmdb";
        break;
      case "youtubers":
        items = await searchYoutubers(q, limit);
        sourceTag = "piped";
        break;
      case "games":
        items = await searchGames(q, limit);
        sourceTag = "steam+psn+ios+rawg";
        break;
      case "football":
        items = await searchFootball(q, limit);
        sourceTag = "espn+wiki+apifb";
        break;
      default:
        items = [];
    }
  } catch (e) {
    console.error("source failed", type, e && e.message, e && e.stack);
    // Soft-fail: empty list is better UX than a hard 502 for search
    items = [];
  }

  // If every source soft-failed we still return empty data (ok:true) rather than 502
  items = (items || []).slice(0, limit);

  // Longer edge cache for scarce quotas (football 100/day)
  const ttl =
    type === "football" ? CACHE_TTL_FOOTBALL :
    type === "games" ? CACHE_TTL_GAMES :
    CACHE_TTL_SECONDS;

  const body = JSON.stringify({ ok: true, data: items });
  const response = new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${ttl}`,
      "X-Cache": "MISS",
      "X-Source": sourceTag,
      ...CORS,
    },
  });

  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

/* ───────────────────── Music (iTunes + Deezer) ───────────────────── */

async function searchMusic(q, limit) {
  // Deezer: try quoted phrase first for precision, fall back to plain
  const deezerQ = `"${q}"`;
  const [itunes, deezerQuoted, deezerPlain] = await Promise.all([
    itunesSearch({ term: q, media: "music", entity: "song", limit }),
    fetchJson(`https://api.deezer.com/search?q=${encodeURIComponent(deezerQ)}&limit=${limit}`).catch(() => null),
    fetchJson(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}`).catch(() => null),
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
        _score: 3 + relevanceBoost(q, t.trackName, t.artistName),
        _norm: normKey(t.trackName, t.artistName),
      });
    }
  }

  const deezerData = (deezerQuoted && deezerQuoted.data && deezerQuoted.data.length)
    ? deezerQuoted.data
    : (deezerPlain && deezerPlain.data) || [];

  for (const t of deezerData) {
    mapped.push({
      key: `deezer:track:${t.id}`,
      title: clean(t.title),
      sub: clean(t.artist && t.artist.name),
      img: (t.album && (t.album.cover_xl || t.album.cover_big || t.album.cover_medium)) || "",
      preview: t.preview || "",
      info: [t.album && t.album.title ? clean(t.album.title) : "", formatDuration(t.duration)]
        .filter(Boolean)
        .join(" · "),
      link: t.link || "",
      _score: 2 + relevanceBoost(q, t.title, t.artist && t.artist.name),
      _norm: normKey(t.title, t.artist && t.artist.name),
    });
  }

  return dedupeAndRank(mapped, limit);
}

/* ───────────────────── Albums ───────────────────── */

async function searchAlbums(q, limit) {
  const [itunes, deezer, deezerQuoted] = await Promise.all([
    itunesSearch({ term: q, media: "music", entity: "album", limit }),
    fetchJson(`https://api.deezer.com/search/album?q=${encodeURIComponent(q)}&limit=${limit}`).catch(() => null),
    fetchJson(`https://api.deezer.com/search/album?q=${encodeURIComponent(`"${q}"`)}&limit=${limit}`).catch(() => null),
  ]);

  const mapped = [];

  if (itunes && Array.isArray(itunes.results)) {
    for (const a of itunes.results) {
      if (a.collectionType && a.collectionType !== "Album" && a.wrapperType !== "collection") continue;
      mapped.push({
        key: `itunes:album:${a.collectionId}`,
        title: clean(a.collectionName),
        sub: clean(a.artistName),
        img: artwork(a.artworkUrl100, 600),
        preview: "",
        info: [a.releaseDate ? a.releaseDate.slice(0, 4) : "", a.trackCount ? `${a.trackCount} tracks` : ""]
          .filter(Boolean)
          .join(" · "),
        link: a.collectionViewUrl || "",
        _score: 3 + relevanceBoost(q, a.collectionName, a.artistName),
        _norm: normKey(a.collectionName, a.artistName),
      });
    }
  }

  const deezerAlbums = [
    ...((deezerQuoted && deezerQuoted.data) || []),
    ...((deezer && deezer.data) || []),
  ];
  const seenDz = new Set();
  for (const a of deezerAlbums) {
    if (seenDz.has(a.id)) continue;
    seenDz.add(a.id);
    mapped.push({
      key: `deezer:album:${a.id}`,
      title: clean(a.title),
      sub: clean(a.artist && a.artist.name),
      img: a.cover_xl || a.cover_big || a.cover_medium || "",
      preview: "",
      info: [a.nb_tracks ? `${a.nb_tracks} tracks` : "", a.release_date ? String(a.release_date).slice(0, 4) : ""]
        .filter(Boolean)
        .join(" · "),
      link: a.link || "",
      _score: 2 + relevanceBoost(q, a.title, a.artist && a.artist.name),
      _norm: normKey(a.title, a.artist && a.artist.name),
    });
  }

  return dedupeAndRank(mapped, limit);
}

/* ───────────────────── Podcasts ───────────────────── */

async function searchPodcasts(q, limit) {
  // Try entity=podcast first, then media=podcast without entity (broader)
  let data = await itunesSearch({ term: q, media: "podcast", entity: "podcast", limit });
  if (!data || !Array.isArray(data.results) || !data.results.length) {
    data = await itunesSearch({ term: q, media: "podcast", entity: "", limit });
  }
  // Last resort: plain term search restricted client-side
  if (!data || !Array.isArray(data.results) || !data.results.length) {
    try {
      data = await fetchJson(
        `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=podcast&limit=${limit}&country=US`,
        {
          headers: {
            "User-Agent": "iTunes/12.12.9 (Windows; Microsoft Windows 10 x64) AppleWebKit/605.1.15",
            Accept: "*/*",
          },
          timeout: 6000,
        }
      );
    } catch (_) {
      data = null;
    }
  }

  const out = [];
  if (!data || !Array.isArray(data.results)) return out;
  for (const p of data.results) {
    if (p.kind && p.kind !== "podcast" && p.wrapperType !== "track") continue;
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

/* ───────────────────── Artists ───────────────────── */

async function searchArtists(q, limit) {
  const [deezer, itunes] = await Promise.all([
    fetchJson(`https://api.deezer.com/search/artist?q=${encodeURIComponent(q)}&limit=${limit}`).catch(() => null),
    itunesSearch({ term: q, media: "music", entity: "musicArtist", limit }),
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
        _score: 3 + relevanceBoost(q, a.name, ""),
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
        img: "",
        preview: "",
        info: "",
        link: a.artistLinkUrl || "",
        _score: 1 + relevanceBoost(q, a.artistName, ""),
        _norm: normKey(a.artistName, ""),
      });
    }
  }

  return dedupeAndRank(mapped, limit);
}

/* ───────────────────── TV Series (TVmaze) ───────────────────── */

async function searchSeries(q, limit) {
  const data = await fetchJson(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q)}`);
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

/* ───────────────────── Anime / Manga (AniList + Kitsu) ───────────────────── */

async function searchAnime(q, limit) {
  const [anilist, kitsu] = await Promise.all([
    searchAniList(q, limit, "ANIME").catch(() => []),
    searchKitsu(q, limit, "anime").catch(() => []),
  ]);
  return dedupeAndRank(
    [...(anilist || []).map((x) => ({ ...x, _score: 3 })), ...(kitsu || []).map((x) => ({ ...x, _score: 2 }))],
    limit
  );
}

async function searchManga(q, limit) {
  const [anilist, kitsu] = await Promise.all([
    searchAniList(q, limit, "MANGA").catch(() => []),
    searchKitsu(q, limit, "manga").catch(() => []),
  ]);
  return dedupeAndRank(
    [...(anilist || []).map((x) => ({ ...x, _score: 3 })), ...(kitsu || []).map((x) => ({ ...x, _score: 2 }))],
    limit
  );
}

async function searchAniList(q, limit, mediaType) {
  const query = `query ($q: String, $type: MediaType, $perPage: Int) {
    Page(page: 1, perPage: $perPage) {
      media(search: $q, type: $type, sort: SEARCH_MATCH) {
        id
        title { romaji english native }
        coverImage { large extraLarge }
        siteUrl
        averageScore
        startDate { year }
        format
        genres
      }
    }
  }`;

  const payload = JSON.stringify({
    query,
    variables: { q, type: mediaType, perPage: Math.min(limit, 25) },
  });

  let data = null;
  try {
    data = await fetchJson("https://graphql.anilist.co", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: payload,
      timeout: 8000,
    });
  } catch (e) {
    console.error("anilist failed", e && e.message);
    return [];
  }

  const out = [];
  const list = (data && data.data && data.data.Page && data.data.Page.media) || [];
  for (const m of list) {
    const title = clean((m.title && (m.title.english || m.title.romaji || m.title.native)) || "");
    if (!title) continue;
    const sub = clean(
      m.title && m.title.english && m.title.romaji && m.title.english !== m.title.romaji
        ? m.title.romaji
        : (m.genres || []).slice(0, 2).join(" · ")
    );
    out.push({
      key: `anilist:${mediaType.toLowerCase()}:${m.id}`,
      title,
      sub,
      img: (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || "",
      preview: "",
      info: [
        m.startDate && m.startDate.year,
        m.format,
        m.averageScore ? `★ ${(m.averageScore / 10).toFixed(1)}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      link: m.siteUrl || "",
      _norm: normKey(title, ""),
    });
  }
  return out;
}

async function searchKitsu(q, limit, kind) {
  // kind = "anime" | "manga"
  const url = `https://kitsu.io/api/edge/${kind}?filter[text]=${encodeURIComponent(q)}&page[limit]=${limit}`;
  let data = null;
  try {
    data = await fetchJson(url, {
      headers: { Accept: "application/vnd.api+json" },
      timeout: 7000,
    });
  } catch (e) {
    console.error("kitsu failed", e && e.message);
    return [];
  }

  const out = [];
  for (const row of (data && data.data) || []) {
    const a = row.attributes || {};
    const title = clean(a.canonicalTitle || a.titles?.en || a.titles?.en_jp || "");
    if (!title) continue;
    const poster = a.posterImage || {};
    out.push({
      key: `kitsu:${kind}:${row.id}`,
      title,
      sub: clean(a.titles?.en_jp || a.subtype || ""),
      img: poster.large || poster.medium || poster.original || "",
      preview: "",
      info: [a.startDate ? String(a.startDate).slice(0, 4) : "", a.subtype, a.averageRating ? `★ ${(Number(a.averageRating) / 10).toFixed(1)}` : ""]
        .filter(Boolean)
        .join(" · "),
      link: `https://kitsu.io/${kind}/${row.id}`,
      _norm: normKey(title, ""),
    });
  }
  return out;
}

/* ───────────────────── Books / Comics (Open Library) ───────────────────── */

async function searchBooks(q, limit, comicsOnly) {
  const term = comicsOnly ? `${q} subject:comics` : q;
  const data = await fetchJson(
    `https://openlibrary.org/search.json?q=${encodeURIComponent(term)}&limit=${limit}`
  );
  const out = [];
  for (const b of (data && data.docs) || []) {
    const coverId = b.cover_i;
    const img = coverId ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg` : "";
    const authors = (b.author_name || []).slice(0, 2).join(", ");
    out.push({
      key: `ol:work:${(b.key || b.cover_edition_key || (b.edition_key && b.edition_key[0]) || b.title).replace(/\//g, "_")}`,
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

/* ───────────────────── Movies (OMDb + iTunes) ───────────────────── */

async function searchMovies(q, limit) {
  // Primary: OMDb + iTunes (free). Fill gaps with TMDB only if needed.
  const [omdb, itunes] = await Promise.all([
    fetchJson(
      `https://www.omdbapi.com/?s=${encodeURIComponent(q)}&type=movie&apikey=trilogy`
    ).catch(() => null),
    itunesSearch({ term: q, media: "movie", entity: "movie", limit }).catch(() => null),
  ]);

  const mapped = [];

  if (omdb && omdb.Response === "True" && Array.isArray(omdb.Search)) {
    for (const m of omdb.Search) {
      const poster = m.Poster && m.Poster !== "N/A" ? m.Poster : "";
      mapped.push({
        key: `omdb:movie:${m.imdbID}`,
        title: clean(m.Title),
        sub: clean(m.Year),
        img: poster,
        preview: "",
        info: clean(m.Type) || "movie",
        link: m.imdbID ? `https://www.imdb.com/title/${m.imdbID}/` : "",
        _score: 3 + relevanceBoost(q, m.Title, ""),
        _norm: normKey(m.Title, m.Year),
      });
    }
  }

  if (itunes && Array.isArray(itunes.results)) {
    for (const m of itunes.results) {
      mapped.push({
        key: `itunes:movie:${m.trackId || m.collectionId}`,
        title: clean(m.trackName || m.collectionName),
        sub: clean(m.artistName) || (m.releaseDate ? m.releaseDate.slice(0, 4) : ""),
        img: artwork(m.artworkUrl100, 600),
        preview: m.previewUrl || "",
        info: [m.contentAdvisoryRating, m.primaryGenreName].filter(Boolean).join(" · "),
        link: m.trackViewUrl || m.collectionViewUrl || "",
        _score: 2 + relevanceBoost(q, m.trackName || m.collectionName, m.artistName),
        _norm: normKey(m.trackName || m.collectionName, m.releaseDate ? m.releaseDate.slice(0, 4) : ""),
      });
    }
  }

  // TMDB fill — only when free sources under-delivered
  if (mapped.length < limit) {
    try {
      const data = await fetchJson(
        `https://api.themoviedb.org/3/search/movie?api_key=${TMDB_API_KEY}` +
          `&query=${encodeURIComponent(q)}&page=1&include_adult=false`,
        { timeout: 7000 }
      );
      const IMG = "https://image.tmdb.org/t/p/w500";
      for (const m of (data && data.results) || []) {
        if (!m.title) continue;
        mapped.push({
          key: `tmdb:movie:${m.id}`,
          title: clean(m.title),
          sub: m.release_date ? String(m.release_date).slice(0, 4) : "",
          img: m.poster_path ? IMG + m.poster_path : "",
          preview: "",
          info: m.vote_average ? `★ ${Number(m.vote_average).toFixed(1)}` : "movie",
          link: `https://www.themoviedb.org/movie/${m.id}`,
          _score: 2.5 + relevanceBoost(q, m.title, ""),
          _norm: normKey(m.title, m.release_date ? String(m.release_date).slice(0, 4) : ""),
        });
      }
    } catch (e) {
      console.error("tmdb fill", e && e.message);
    }
  }

  return dedupeAndRank(mapped, limit);
}

async function searchYoutubers(q, limit) {
  let data = null;
  for (const host of PIPED_HOSTS) {
    try {
      data = await fetchJson(
        `${host}/search?q=${encodeURIComponent(q)}&filter=channels`,
        { timeout: 5500 }
      );
      if (data && (Array.isArray(data) ? data.length : (data.items || []).length)) break;
    } catch (_) {
      /* try next instance */
    }
  }

  const items = Array.isArray(data) ? data : (data && data.items) || [];
  const out = [];
  for (const c of items) {
    if ((c.type && c.type !== "channel") && !c.uploaderUrl && !c.url) continue;
    const name = clean(c.name || c.title || c.uploader || "");
    if (!name) continue;
    const url = c.url || c.uploaderUrl || "";
    const channelId =
      (url.match(/\/channel\/([^/?]+)/) || [])[1] ||
      (url.match(/\/c\/([^/?]+)/) || [])[1] ||
      name.replace(/\s+/g, "");
    const thumb =
      c.thumbnail ||
      (Array.isArray(c.thumbnails) && c.thumbnails[0] && (c.thumbnails[0].url || c.thumbnails[0])) ||
      "";
    out.push({
      key: `yt:channel:${channelId}`,
      title: name,
      sub: c.subscribers != null ? formatFans(Number(c.subscribers)) + " subs" : clean(c.description || "").slice(0, 60),
      img: typeof thumb === "string" ? thumb : "",
      preview: "",
      info: "YouTube",
      link: url.startsWith("http") ? url : url ? `https://www.youtube.com${url}` : `https://www.youtube.com/results?search_query=${encodeURIComponent(name)}`,
      _score: 2 + relevanceBoost(q, name, ""),
      _norm: normKey(name, ""),
    });
    if (out.length >= limit) break;
  }
  return dedupeAndRank(out, limit);
}

/* ───────────────────── Games (Steam Store) ───────────────────── */

async function searchGames(q, limit) {
  // Primary free: Steam (PC) + PlayStation + iOS/mobile. RAWG only fills gaps.
  const mapped = [];
  const per = Math.min(Math.max(limit, 5), 12);

  // 1) Steam
  try {
    const steam = await fetchJson(
      `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=US`,
      { timeout: 6500 }
    );
    for (const g of (steam && steam.items) || []) {
      const name = clean(g.name);
      if (!name) continue;
      const price =
        g.price && g.price.final != null
          ? (g.price.final / 100).toFixed(2) + " " + (g.price.currency || "")
          : "";
      mapped.push({
        key: `steam:app:${g.id}`,
        title: name,
        sub: "PC · Steam",
        img: g.tiny_image || g.small_capsule || "",
        preview: "",
        info: [price, g.metascore ? `Metascore ${g.metascore}` : ""].filter(Boolean).join(" · "),
        link: `https://store.steampowered.com/app/${g.id}/`,
        _score: 3 + relevanceBoost(q, name, ""),
        _norm: normKey(name, "pc"),
      });
    }
  } catch (e) {
    console.error("steam", e && e.message);
  }

  // 2) PlayStation Store
  try {
    const psn = await fetchJson(
      `https://store.playstation.com/store/api/chihiro/00_09_000/tumbler/US/en/999/${encodeURIComponent(
        q
      )}?suggested_size=${per}&mode=game`,
      {
        timeout: 7000,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (PlayStation 5 5.00) AppleWebKit/605.1.15 (KHTML, like Gecko)",
          Accept: "application/json",
        },
      }
    );
    for (const x of (psn && psn.links) || []) {
      const name = clean(x.name);
      if (!name) continue;
      const plats = x.playable_platform || [];
      const platStr = Array.isArray(plats) && plats.length ? plats.join(" · ") : "PlayStation";
      const imgs = x.images || [];
      let img = "";
      for (const im of imgs) {
        if (im && im.url) {
          img = im.url;
          if (String(im.type || "").toLowerCase().includes("poster")) break;
        }
      }
      if (!img && imgs[0]) img = imgs[0].url || "";
      mapped.push({
        key: `psn:game:${x.id || name}`,
        title: name,
        sub: platStr,
        img,
        preview: "",
        info: "PlayStation Store",
        link: x.id
          ? `https://store.playstation.com/en-us/product/${encodeURIComponent(x.id)}`
          : `https://store.playstation.com/en-us/search/${encodeURIComponent(q)}`,
        _score: 3 + relevanceBoost(q, name, ""),
        _norm: normKey(name, "ps"),
      });
    }
  } catch (e) {
    console.error("psn", e && e.message);
  }

  // 3) iOS / mobile via iTunes software
  try {
    const soft = await itunesSearch({
      term: q,
      media: "software",
      entity: "software",
      limit: per,
    });
    for (const app of (soft && soft.results) || []) {
      const name = clean(app.trackName);
      if (!name) continue;
      // Prefer game-ish results
      const genres = (app.genres || []).join(" ").toLowerCase();
      const isGame =
        (app.primaryGenreName || "").toLowerCase().includes("game") ||
        genres.includes("game");
      mapped.push({
        key: `itunes:app:${app.trackId}`,
        title: name,
        sub: isGame ? "iOS · Mobile" : "iOS",
        img: artwork(app.artworkUrl100, 600),
        preview: "",
        info: [app.primaryGenreName, app.averageUserRating ? `★ ${Number(app.averageUserRating).toFixed(1)}` : ""]
          .filter(Boolean)
          .join(" · "),
        link: app.trackViewUrl || "",
        _score: (isGame ? 2.5 : 1.5) + relevanceBoost(q, name, ""),
        _norm: normKey(name, "ios"),
      });
    }
  } catch (e) {
    console.error("ios games", e && e.message);
  }

  // RAWG fill — only when free sources under-delivered (saves 20k quota)
  if (mapped.length < limit) {
    try {
      const data = await fetchJson(
        `https://api.rawg.io/api/games?key=${RAWG_API_KEY}` +
          `&search=${encodeURIComponent(q)}&page_size=${Math.min(limit, 15)}&page=1`,
        { timeout: 8000 }
      );
      for (const g of (data && data.results) || []) {
        const name = clean(g.name);
        if (!name) continue;
        const plats = (g.platforms || [])
          .map((p) => (p.platform && p.platform.name) || "")
          .filter(Boolean)
          .slice(0, 3);
        mapped.push({
          key: `rawg:game:${g.id}`,
          title: name,
          sub: plats.length ? plats.join(" · ") : "Game",
          img: g.background_image || "",
          preview: "",
          info: [
            g.released ? String(g.released).slice(0, 4) : "",
            g.rating ? `★ ${Number(g.rating).toFixed(1)}` : "",
            g.metacritic ? `Meta ${g.metacritic}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
          link: g.slug ? `https://rawg.io/games/${g.slug}` : `https://rawg.io/games/${g.id}`,
          _score: 2.2 + relevanceBoost(q, name, ""),
          _norm: normKey(name, "game"),
        });
      }
    } catch (e) {
      console.error("rawg fill", e && e.message);
    }
  }

  return dedupeAndRank(mapped, limit);
}

async function searchFootball(q, limit) {
  // Primary free: ESPN + Wikipedia. API-Football only fills gaps (100/day).
  const mapped = [];

  // ESPN search — items are flat {id, displayName, type, location, ...}
  try {
    const espn = await fetchJson(
      `https://site.api.espn.com/apis/common/v3/search?query=${encodeURIComponent(
        q
      )}&limit=${limit}&type=player,team&sport=soccer`,
      { timeout: 6500 }
    );
    const items = (espn && espn.items) || [];
    for (const it of items) {
      const type = String(it.type || "").toLowerCase();
      const id = it.id;
      const name = clean(it.displayName || it.name);
      if (!name || !id) continue;

      if (type === "team") {
        const img = `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`;
        mapped.push({
          key: `espn:team:${id}`,
          title: name,
          sub: [clean(it.location), clean(it.league), "Club"].filter(Boolean).join(" · ") || "Club",
          img,
          preview: "",
          info: clean(it.abbreviation) || "Football",
          link: `https://www.espn.com/soccer/team/_/id/${id}`,
          _score: 5 + relevanceBoost(q, name, it.location || ""),
          _norm: normKey(name, "team"),
        });
      } else if (type === "player") {
        const teamName = clean(
          (it.team && (it.team.displayName || it.team.name)) || it.teamName || ""
        );
        const teamId = (it.team && it.team.id) || it.teamId;
        const img = teamId
          ? `https://a.espncdn.com/i/teamlogos/soccer/500/${teamId}.png`
          : "";
        mapped.push({
          key: `espn:player:${id}`,
          title: name,
          sub: [teamName, clean(it.position)].filter(Boolean).join(" · ") || "Player",
          img,
          preview: "",
          info: "Football",
          link: `https://www.espn.com/soccer/player/_/id/${id}`,
          _score: 4.5 + relevanceBoost(q, name, teamName),
          _norm: normKey(name, "player"),
        });
      }
    }
  } catch (e) {
    console.error("espn", e && e.message);
  }

  // Wikipedia with crests (when ESPN thin)
  if (mapped.length < limit) {
    try {
      const wikiQ = /\b(fc|f\.c|united|city|rovers|haaland|messi|ronaldo)\b/i.test(q)
        ? q
        : `${q} F.C. OR football club OR footballer`;
      const wikiSearch = await fetchJson(
        `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
          wikiQ
        )}&gsrlimit=${limit}&prop=pageimages|pageprops|info&inprop=url&piprop=thumbnail|name&pithumbsize=500&format=json&origin=*`,
        { timeout: 8000 }
      );
      const pages = (wikiSearch && wikiSearch.query && wikiSearch.query.pages) || {};
      for (const p of Object.values(pages)) {
        const title = clean(p.title);
        if (!title) continue;
        let img = (p.thumbnail && p.thumbnail.source) || "";
        const pageImage =
          p.pageimage ||
          (p.pageprops && (p.pageprops.page_image || p.pageprops.page_image_free));
        if (!img && pageImage) {
          img = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(
            pageImage
          )}?width=500`;
        }
        let boost = 1;
        if (/\bF\.?C\.?\b|football|soccer|United|City|Rovers|footballer/i.test(title)) boost = 2.5;
        mapped.push({
          key: `wiki:page:${p.pageid}`,
          title,
          sub: "Football",
          img,
          preview: "",
          info: "",
          link: p.fullurl || `https://en.wikipedia.org/?curid=${p.pageid}`,
          _score: boost + relevanceBoost(q, title, ""),
          _norm: normKey(title, "wiki"),
        });
      }
    } catch (_) {
      /* ignore */
    }
  }

  // API-Football fill — only when free sources under-delivered (100/day)
  if (mapped.length < Math.min(3, limit)) {
    const headers = {
      "x-apisports-key": APIFOOTBALL_KEY,
      "x-rapidapi-key": APIFOOTBALL_KEY,
      Accept: "application/json",
    };
    try {
      const teams = await fetchJson(
        `https://v3.football.api-sports.io/teams?search=${encodeURIComponent(q)}`,
        { headers, timeout: 8000 }
      );
      for (const row of (teams && teams.response) || []) {
        const t = row.team || {};
        const name = clean(t.name);
        if (!name || !t.id) continue;
        const country = clean(
          (row.country && (row.country.name || row.country)) || t.country || ""
        );
        mapped.push({
          key: `apifb:team:${t.id}`,
          title: name,
          sub: [country, "Club"].filter(Boolean).join(" · "),
          img: t.logo || "",
          preview: "",
          info: clean(t.code) || "Football",
          link: `https://www.api-football.com/team/${t.id}`,
          _score: 3.5 + relevanceBoost(q, name, String(country)),
          _norm: normKey(name, "team"),
        });
      }
    } catch (e) {
      console.error("apifb teams", e && e.message);
    }

    if (mapped.length < limit) {
      try {
        const players = await fetchJson(
          `https://v3.football.api-sports.io/players/profiles?search=${encodeURIComponent(q)}`,
          { headers, timeout: 8000 }
        );
        for (const row of (players && players.response) || []) {
          const p = row.player || row;
          const name = clean(
            p.name || [p.firstname, p.lastname].filter(Boolean).join(" ")
          );
          if (!name || !p.id) continue;
          mapped.push({
            key: `apifb:player:${p.id}`,
            title: name,
            sub: [clean(p.nationality), "Player"].filter(Boolean).join(" · "),
            img: p.photo || "",
            preview: "",
            info: p.age ? `Age ${p.age}` : "Football",
            link: `https://www.api-football.com/player/${p.id}`,
            _score: 3 + relevanceBoost(q, name, p.nationality || ""),
            _norm: normKey(name, "player"),
          });
        }
      } catch (e) {
        console.error("apifb players", e && e.message);
      }
    }
  }

  return dedupeAndRank(mapped, limit);
}

/* ───────────────────── Shared helpers ───────────────────── */

async function itunesSearch({ term, media, entity, limit }) {
  // iTunes is picky about User-Agent and sometimes rate-limits CF edges.
  const entityPart = entity ? `&entity=${entity}` : "";
  const url = `https://itunes.apple.com/search?media=${media}${entityPart}&term=${encodeURIComponent(
    term
  )}&limit=${limit}&country=US`;

  const attempts = [
    { "User-Agent": "FolderSearch/1.1 (compatible; +https://talesapi.workers.dev)", Accept: "application/json" },
    { "User-Agent": "iTunes/12.12.9 (Windows; Microsoft Windows 10 x64) AppleWebKit/605.1.15", Accept: "*/*" },
    { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", Accept: "*/*" },
  ];

  for (const headers of attempts) {
    try {
      const data = await fetchJson(url, { headers, timeout: 5500 });
      if (data && Array.isArray(data.results) && data.results.length) return data;
      if (data && data.resultCount === 0) return data;
    } catch (_) {
      /* try next UA */
    }
  }
  return null;
}

async function fetchJson(url, opts = {}) {
  const { timeout = UPSTREAM_TIMEOUT_MS, method = "GET", headers = {}, body } = opts;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method,
      signal: ctrl.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "FolderSearch/1.1 (+https://talesapi.workers.dev)",
        ...headers,
      },
      body,
    });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function dedupeAndRank(items, limit) {
  items.sort((a, b) => (b._score || 0) - (a._score || 0));
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const k = it._norm || normKey(it.title, it.sub);
    if (seen.has(k)) continue;
    seen.add(k);
    const { _score, _norm, ...cleanItem } = it;
    out.push(cleanItem);
    if (out.length >= limit) break;
  }
  return out;
}

function relevanceBoost(q, title, artist) {
  const nq = (q || "").toLowerCase();
  const nt = (title || "").toLowerCase();
  const na = (artist || "").toLowerCase();
  let b = 0;
  if (nt === nq || na === nq) b += 5;
  else if (nt.startsWith(nq) || na.startsWith(nq)) b += 3;
  else if (nt.includes(nq) || na.includes(nq)) b += 1;
  // multi-word: if all words appear
  const words = nq.split(/\s+/).filter(Boolean);
  if (words.length > 1 && words.every((w) => nt.includes(w) || na.includes(w))) b += 2;
  return b;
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
  return url
    .replace(/\/\d+x\d+bb/, `/${size}x${size}bb`)
    .replace(/100x100/, `${size}x${size}`)
    .replace(/60x60/, `${size}x${size}`);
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
