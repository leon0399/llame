---
summary: "Operator runbook for web adapters: the built-ins on by default, how to disable or configure them, and allowlist needs"
read_when:
  - you are disabling, configuring, or declaring a web adapter
  - a domain allowlist refuses an adapter request
behavior:
  - ../reference/web-adapters.md
  - ../reference/locators/web.md
---

# Web adapters

With no `tools.webAdapters` setting, all 18 built-in adapters are on. The adapters that claim a URL
are tried in order until one renders. Declared adapters come first, then the built-ins in the order
of the table below. Rendered documents are in the [reference](../reference/web-adapters.md).
Fall-through and notes are in [web locators](../reference/locators/web.md#behavior).

```jsonc
"tools": {
  "webAdapters": {
    "linkedin": false,                                // a built-in, off
    "npm": true,                                      // a built-in, on (the default)
    "github": { "token": "{env:GITHUB_READ_TOKEN}" }, // a built-in, on, with settings
    "discourse": { "hosts": ["meta.discourse.org"] }, // replaces the default forum list
    "x": {                                            // not a built-in: a new adapter
      "use": "rewrite",
      "hosts": ["x.com"],
      "target": "https://mirror.example{path}"
    }
  }
}
```

`tools.webAdapters` is a map keyed by adapter name. Set a built-in name to `false` to turn that adapter
off. `true` keeps it on, which is the default. An absent setting or an empty map keeps every built-in
adapter on. Set `"webAdapters": false` to turn off every adapter, built-in or declared. A built-in
adapter has the id of its name.

Only `github` and `discourse` take a settings object. A settings object turns the adapter on, and an
empty one keeps its defaults. Every other built-in takes only `true` or `false`.

A name that is not built in declares a new adapter, and `use` states its kind. The only kind a file can
declare is `rewrite`. Boot rejects `use` on a built-in name, and its message names the key. That makes
an upgrade that adds a built-in with a name you already declared fail at boot. Boot also rejects `true`
or `false` under a name that is not built in, which catches a typo such as `linkdin`. The whole
setting cannot be `true` or an array. Only `github` sends a credential.

Most built-ins send every request to the host in the URL. These contact another host, so an
operator who wants to avoid a third party disables them:

- `github` reads `api.github.com`.
- `bluesky` reads `public.api.bsky.app`.
- `npm` reads `registry.npmjs.org` and `cdn.jsdelivr.net`.
- `stackexchange` reads `api.stackexchange.com`.
- `crates` reads `static.crates.io` for READMEs.
- `hackernews` reads `hn.algolia.com`.
- `doi` reads `api.openalex.org`, not `doi.org`.
- `osv` reads `api.osv.dev`, also for NVD, GitHub advisory, and cve.org URLs.
- `luma` reads `api.lu.ma`.
- `telegram` reads `t.me`, also for `telegram.me` and `telegram.dog` URLs.

Every adapter request is admitted by the `read` group before I/O in `default` and `read-only` mode; `bypass` mode
evaluates no group ([derived
locators](web-read.md#derived-locators-and-permission-admission)). A domain allowlist must admit
the hosts in the last column. A refused primary request falls through with `permission`. A refused
secondary one adds `<section> omitted: permission`.

| Adapter         | Claims                                                                                                 | Requests                                        | Allowlist                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------ |
| `rewrite`       | `hosts` and `pathPattern`                                                                              | `target`                                        | the target origin                                                        |
| `github`        | see [GitHub](#github)                                                                                  | REST, GraphQL for discussions                   | `api.github.com`; job logs: `productionresultssa*.blob.core.windows.net` |
| `bluesky`       | `bsky.app/profile/{actor}`, `/post/{rkey}`, `/followers`, `/follows`                                   | 1 (post, follows) or 2 (profile)                | `public.api.bsky.app`                                                    |
| `npm`           | `npmjs.com/package/{name}[/v/{version}]`                                                               | 3: manifest, dist-tags, README                  | `registry.npmjs.org`, `cdn.jsdelivr.net/npm/`                            |
| `huggingface`   | `huggingface.co/[datasets/\|spaces/]{owner}/{name}`                                                    | 2: API, raw README                              | `huggingface.co`                                                         |
| `arxiv`         | `arxiv.org/abs/`, `/pdf/`, `/html/{id}`                                                                | 1, or 2 when no HTML exists (abstract fallback) | `arxiv.org`                                                              |
| `stackexchange` | `/questions/`, `/q/`, `/a/` on Stack Exchange network sites                                            | 2–4                                             | `api.stackexchange.com`                                                  |
| `crates`        | `crates.io/crates/{name}[/{version}]`                                                                  | 3–4: crate, version, dependencies, README       | `crates.io/api/`, `static.crates.io`                                     |
| `hackernews`    | `news.ycombinator.com/item?id={id}`, `/`, `/news`, `/front`, `/newest`                                 | 1                                               | `hn.algolia.com`                                                         |
| `doi`           | `doi.org/{doi}`, `dx.doi.org/{doi}`                                                                    | 1                                               | `api.openalex.org`                                                       |
| `discourse`     | `/t/[{slug}/]{id}[/{post}]` on `hosts`                                                                 | 1–3                                             | each listed host                                                         |
| `devto`         | `dev.to/{username}/{slug}`                                                                             | 1                                               | `dev.to`                                                                 |
| `substack`      | `{publication}.substack.com/p/{slug}`                                                                  | 1                                               | `*.substack.com` and any custom domain it redirects to                   |
| `osv`           | `osv.dev/vulnerability/`, `nvd.nist.gov/vuln/detail/`, `github.com/advisories/`, cve.org               | 1                                               | `api.osv.dev`                                                            |
| `wikipedia`     | `{lang}[.m].wikipedia.org/wiki/{title}`, no query, no namespace                                        | 1                                               | `{lang}.wikipedia.org`                                                   |
| `telegram`      | `t.me`, `telegram.me`, `telegram.dog`: `/{name}`, `/s/{name}`, `/{name}/{id}`, `/s/{name}/{id}`        | 1                                               | `t.me`                                                                   |
| `lobsters`      | `lobste.rs/s/{id}[/{slug}]`                                                                            | 1                                               | `lobste.rs`                                                              |
| `luma`          | `luma.com/{slug}`, `lu.ma/{slug}` (and `www`)                                                          | 1                                               | `api.lu.ma`                                                              |
| `linkedin`      | `linkedin.com/in/{name}`, `/posts/{slug}`, `/feed/update/urn:li:{type}:{id}` (`www` and country hosts) | 1                                               | `www.linkedin.com`, `linkedin.com`, `{cc}.linkedin.com`                  |

## Rewrite

A rewrite is never built in. Declare it under a name that is not a built-in name:
`{ use: "rewrite", hosts, pathPattern?, target }`. The name is the adapter id. It matches
`^[A-Za-z][A-Za-z0-9_-]{0,55}$`, so it has 1 to 56 characters and starts with a letter. The
letter rule keeps JavaScript from moving integer-like keys first, because declared adapters are tried in
file order. `hosts` are exact canonical hostnames. `pathPattern` is an RE2-compatible regex searched
unanchored against the canonical path. `target` is an `http(s)` origin plus a
template where `{path}` inserts the source path and `{query}` its encoded
query. Boot rejects unknown fields, noncanonical hosts, an
invalid pattern, non-secret interpolation, and a malformed target. Rewrite
targets get no headers or credentials. A rewrite wins over a built-in that claims the same URL.

```jsonc
"webAdapters": {
  "x": {
    "use": "rewrite",
    "hosts": ["x.com", "twitter.com"],
    "pathPattern": "^/[^/]+/status/\\d+$",
    "target": "https://x.pcstyle.dev{path}"
  }
}
```

## GitHub

`github: { token? }`, or `true` or `false`. `token` must be a whole-value interpolation
such as `{env:GITHUB_READ_TOKEN}`. It is instance-wide authority: every owner
can read whatever it can, so use a fine-grained read-only token. It is sent
only to `api.github.com`. Without one, private repositories, job logs, and
discussions are unavailable, and reads share GitHub's 60 requests per hour per
egress IP.

Claims, on `github.com` unless stated: `/{owner}/{repo}`, `/tree/{ref}[/{path}]`,
`/blob/{ref}/{path}`, `/commit/{sha}`, `/issues/{n}`, `/pull/{n}`,
`/releases[/latest|/tag/{tag}]`, `/actions/runs/{run}/job/{job}`,
`/discussions/{n}` (token only), and `gist.github.com/[{owner}/]{id}`. Diffs,
patches, PR sub-pages, lists, run pages, `raw.githubusercontent.com`, and
Enterprise hosts stay on the generic ladder.

A ref is tried as the first segment, then as a longer branch or tag on 404, so
a tag `v1` shadows a branch `v1/x`. A job log redirects to Azure blob storage,
without the token; only its last 400 lines render, and a log over 5 MiB
renders none. A fine-grained token needs Actions read for logs and Discussions
read for discussions.

## Discourse

`discourse: { hosts? }`, or `true` or `false`, with `hosts` validated like a declared adapter's.
The list replaces the default one, which names 46 public forums. Without `hosts`, the default list applies. A topic renders its first 200 posts whatever post number the URL
names.

## Telegram

The adapter takes no setting. Every request goes to `https://t.me`, whichever
alias host the URL names: a post reads the Post Widget
(`/{name}/{id}?embed=1&mode=tme`, which also serves public-group messages), a
channel reads the web preview `/s/{name}` with at most one `before` or `after`
cursor. Both are keyless public HTML with no stability contract, so a markup
change falls through as `parse` instead of rendering wrong content.

A `/c/` private link, a `?q=` search, and a conflicting or malformed cursor
fall through as `address` before any request. A preview redirected off
`/s/{name}` (a user, bot, group, or unknown name), or any response whose final
URL left `https://t.me` after a redirect, falls through as `status`; a widget
error ("Post not found") or service message falls through as `empty`.

## Luma

The adapter takes no setting. One request goes to
`https://api.lu.ma/url?url={slug}` for a single-segment `luma.com` or `lu.ma`
URL (either `www` host included). The response's `kind` selects the page:
only `event` renders. A calendar, place, category, or any other kind falls
through as `parse`, and an HTTP error — including an event the API will not
show — falls through as `status`, so the generic ladder reads the page. A
guests-only venue contributes its city, not a street address. A join URL is
included only when `has_access` is true.

## LinkedIn

The adapter takes no setting. One request goes to the profile or post URL itself
(`https://www.linkedin.com`, `https://linkedin.com`, or a two-letter country
host such as `https://es.linkedin.com`), with the query removed. LinkedIn's
public JSON-LD is the document. There is no credential.

The adapter claims `/in/{name}`, `/posts/{slug}` when the slug contains
`activity`, `ugcPost`, or `share` and a numeric id, and
`/feed/update/urn:li:{activity|ugcPost|share}:{id}`. Company pages, Pulse
articles, embed URLs, and every other path stay on the generic ladder. The
public embed page did not include JSON-LD, and `linkedin.com/oembed` answered
404, so neither is requested.

HTTP 999, a redirect to `/authwall` or a login path, and a final URL that left
LinkedIn fall through as `status`. A 200 page without the profile or post
JSON-LD falls through as `parse`. A profile that is public to one network can
be an authwall on another: logged-out requests for some profiles return 999
while others on the same host return the public page. Rate limits fall
through as `rate_limit` and are not retried.

LinkedIn replaces withheld words with asterisks and truncates some about text
for logged-out visitors. Masked roles and fields are omitted. The about line
keeps the ellipsis LinkedIn sent. Follower counts are not rendered.

## Quotas

Keyless APIs throttle per egress IP, and a throttled read falls through:
Stack Exchange allows 300 requests per day and reports a spent quota as HTTP
400 (`status`); Bluesky and dev.to answer `429` (`rate_limit`).
