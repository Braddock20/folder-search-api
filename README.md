# Folder Search API

Cloudflare Worker powering the **Folders** section of My Space.

People collect songs, artists, shows, books and more. Search is the only way items enter a folder: tap +, search, tap Add.

## Endpoint

```
GET /v1/search?type=music&q=burna+boy&limit=15
```

| Param  | Required | Notes                          |
|--------|----------|--------------------------------|
| type   | yes      | see supported types below      |
| q      | yes      | search query (max 200 chars)   |
| limit  | no       | default 15, max 15             |

### Success

```json
{
  "ok": true,
  "data": [
    {
      "key": "itunes:song:1445100193",
      "title": "Last Last",
      "sub": "Burna Boy",
      "img": "https://…",
      "preview": "https://…",
      "info": "2022 · Love, Damini",
      "link": "https://…"
    }
  ]
}
```

Empty results → `"data": []`

### Errors

```json
{ "ok": false, "error": { "code": "bad_type", "message": "…" } }
```

| HTTP | code           | when                     |
|------|----------------|--------------------------|
| 400  | bad_type       | unknown or missing type  |
| 400  | empty_q        | missing / blank q        |
| 502  | source_failed   | upstream timed out / died|
| 405  | method_not_allowed | non-GET               |

## Supported types

| type      | primary source(s)          | notes                          |
|-----------|----------------------------|--------------------------------|
| music     | iTunes + Deezer            | parallel, deduped, ranked      |
| albums    | iTunes                     |                                |
| podcasts  | iTunes                     |                                |
| artists   | Deezer + iTunes            |                                |
| series    | TVmaze                     |                                |
| anime     | Jikan (MyAnimeList)        | sfw=true                       |
| manga     | Jikan                      | sfw=true                       |
| books     | Open Library               |                                |
| comics    | Open Library + subject:comics |                            |
| movies    | —                          | returns [] (stub)              |
| youtubers | —                          | returns [] (stub)              |
| games     | —                          | returns [] (stub)              |
| board     | —                          | returns [] (stub)              |
| football  | —                          | returns [] (stub)              |

## Design notes

- **Stable keys** (`source:kind:id`) so “Add” is idempotent.
- **Edge cache** (5 min) via Cloudflare Cache API.
- **Timeouts** (6.5 s) + parallel fetches so one slow source never blocks the response.
- **CORS** fully open (`*`) with preflight support — no client-side CORS pain.
- No auth, no database. Pure edge search.

## Deploy

```bash
# via Cloudflare API or wrangler
npx wrangler deploy
```

Worker name: `folder-search`  
Subdomain: `https://folder-search.talesapi.workers.dev`
