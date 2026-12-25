# Folder Search API

**Base URL:** `https://folder-search.talesapi.workers.dev`  
**Version:** 1.3.0  
**Auth:** none  
**CORS:** open (`*`) — works from any web/mobile client

Powers the **Folders** section on My Space. Users search, then tap **Add**. Every result uses the same shape so the client never special-cases a source.

---

## Endpoints

### `GET /health` · `GET /`

Service metadata.

```json
{
  "ok": true,
  "service": "folder-search",
  "version": "1.3.0",
  "types": ["music", "albums", "..."],
  "endpoint": "/v1/search?type=&q=&limit=15"
}
```

---

### `GET /v1/search`

Search one content type.

| Query param | Required | Default | Notes |
|-------------|----------|---------|-------|
| `type`      | **yes**  | —       | See [Supported types](#supported-types) |
| `q`         | **yes**  | —       | Search string, 1–200 characters |
| `limit`     | no       | `15`    | Integer 1–15 (hard max 15) |

**Examples**

```
GET /v1/search?type=music&q=burna+boy&limit=10
GET /v1/search?type=movies&q=inception
GET /v1/search?type=youtubers&q=mrbeast
GET /v1/search?type=games&q=elden+ring
GET /v1/search?type=football&q=haaland
```

---

## Success response

```json
{
  "ok": true,
  "data": [
    {
      "key": "deezer:track:2006031137",
      "title": "Alone",
      "sub": "Burna Boy",
      "img": "https://cdn-images.dzcdn.net/images/cover/…/1000x1000-000000-80-0-0.jpg",
      "preview": "https://cdnt-preview.dzcdn.net/…mp3",
      "info": "… · 2:37",
      "link": "https://www.deezer.com/track/2006031137"
    }
  ]
}
```

No matches → `"data": []` (still `ok: true`).

### Item fields

| Field     | Type   | Description |
|-----------|--------|-------------|
| `key`     | string | **Stable unique id** for the item. Use this as the folder membership key so Add is idempotent. Format: `source:kind:id` |
| `title`   | string | Primary display name |
| `sub`     | string | Secondary line (artist, year, genre, fans, etc.) |
| `img`     | string | Image URL (cover / poster / avatar). May be empty |
| `preview` | string | Short audio/video preview URL when available (music). Often empty |
| `info`    | string | Extra one-line metadata (year · album · rating · …) |
| `link`    | string | Canonical web page for the item |

---

## Error response

```json
{
  "ok": false,
  "error": {
    "code": "bad_type",
    "message": "type must be one of: music, albums, …"
  }
}
```

| HTTP | `error.code`           | When |
|------|------------------------|------|
| 400  | `bad_type`             | Missing or unknown `type` |
| 400  | `empty_q`              | Missing or blank `q` |
| 400  | `bad_q`                | `q` longer than 200 chars |
| 405  | `method_not_allowed`   | Not GET / HEAD / OPTIONS |
| 404  | `not_found`            | Unknown path |
| 502  | `source_failed`        | All upstream sources failed hard |
| 500  | `internal`             | Unexpected worker error |

Soft failures (one source down) return `ok: true` with whatever results remain, or an empty `data` array. Only a total upstream collapse returns 502.

---

## Supported types

| `type`      | Sources                         | Notes |
|-------------|----------------------------------|-------|
| `music`     | iTunes + Deezer                  | Parallel search, deduped & ranked. Previews when available |
| `albums`    | iTunes + Deezer                  | |
| `podcasts`  | iTunes                           | Occasionally empty if Apple rate-limits edge IPs |
| `artists`   | Deezer + iTunes                  | Fan counts from Deezer |
| `series`    | TVmaze                           | TV shows |
| `anime`     | AniList + Kitsu                  | |
| `manga`     | AniList + Kitsu                  | |
| `books`     | Open Library                     | |
| `comics`    | Open Library (`subject:comics`)  | |
| `movies`    | OMDb + iTunes                    | IMDb links |
| `youtubers` | Piped (multi-instance)           | Channel search, subscriber counts |
| `games`     | Steam + PlayStation + iTunes     | PC, PS, mobile/iOS |
| `football`  | ESPN → Wikipedia (with images)   | Clubs & players; crest/photos when available |
| `board`     | —                                | Stub — always `data: []` for now |

---

## CORS

Every response includes:

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET, HEAD, OPTIONS
Access-Control-Allow-Headers: Content-Type, Authorization, X-Requested-With
Access-Control-Max-Age: 86400
```

`OPTIONS` preflight returns `204`. No credentials required.

---

## Caching & performance

- Cloudflare **edge cache** ~5 minutes per unique `(type, q, limit)`.
- Response headers: `X-Cache: HIT|MISS`, `X-Source: <provider tag>`.
- Upstream calls use short timeouts (~6–8 s) and run in parallel where multiple sources are used.
- One slow/dead source never blocks the whole response.

---

## Client integration notes

1. **Add to folder** — store the full item object (or at least `key` + display fields). Use `key` as the unique membership id.
2. **Empty state** — `data: []` is normal (no matches or temporary upstream gap). Show “Nothing found”.
3. **Images** — always have a placeholder; `img` can be `""`.
4. **Preview** — only music reliably fills `preview` (30 s clips). Don’t assume it exists.
5. **Type scoping** — a Songs folder only searches `type=music`. Untyped folders let the user pick a type first.
6. **Limit** — never request more than 15; the API clamps it.

### Minimal fetch example

```js
const res = await fetch(
  `https://folder-search.talesapi.workers.dev/v1/search?type=${type}&q=${encodeURIComponent(q)}&limit=15`
);
const body = await res.json();
if (!body.ok) {
  // body.error.code / body.error.message
  return;
}
const items = body.data; // array of { key, title, sub, img, preview, info, link }
```

---

## Design principles

- **Stable keys** — same item → same `key` across requests so Add is idempotent.
- **Unified schema** — one UI component renders every type.
- **Graceful degradation** — partial results over hard failures.
- **No auth / no DB** — pure edge search; cheap to run and scale.
- **Professional defaults** — timeouts, ranking, dedupe, CORS done once at the edge.

---

## Repo & deploy

- Source: https://github.com/Braddock20/folder-search-api  
- Worker name: `folder-search`  
- Account subdomain: `*.talesapi.workers.dev`
