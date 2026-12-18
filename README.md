# flags-server

Feature flags and Discord config for every **BaseForge** installation ([platform_bf](https://github.com/Francisff97/platform_bf)).
You switch add-ons on and off here; each site picks up the change immediately.

Plain Node (>= 20), no dependencies. Data lives in `DATA_DIR/installations.json` (mount a volume on it).

## Run

```bash
FLAGS_SIGNING_SECRET=... ADMIN_TOKEN=... node server.js     # http://localhost:3000
```

Docker / Coolify: build the `Dockerfile`, port `3000`, persistent volume on `/data`.

| Variable | Meaning |
|---|---|
| `FLAGS_SIGNING_SECRET` | Shared HMAC secret. Must be identical to `FLAGS_SIGNING_SECRET` on every platform |
| `ADMIN_TOKEN` | Token for the `/admin` page and the admin API (`Authorization: Bearer ...`). Also accepted: `BOT_ADMIN_TOKEN` |
| `DATA_DIR` | Data folder (default `./data`, `/data` in Docker) |
| `PORT` | Default `3000` |
| `PLATFORM_URL` | Optional fallback site URL for installations without `platform_url` |
| `ALLOW_PLATFORM_FLAG_WRITES` | Default `false`: sites cannot switch paid add-ons on themselves |

## Admin page

Open `/admin`, enter `ADMIN_TOKEN`, then create an installation (slug = the site's `FLAGS_INSTALLATION_SLUG`, plus the site's public URL) and use the toggles.
Every change is pushed to the site via `POST {platform_url}/api/flags/refresh` signed with HMAC.

## API

Auth: **admin** = `Authorization: Bearer ADMIN_TOKEN` · **signed** = header `X-Signature` = hex HMAC-SHA256 of the raw body with `FLAGS_SIGNING_SECRET`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/health`, `/api/hello` | — | status |
| GET | `/admin` | — | admin page (token asked in the page) |
| GET | `/api/installations` | admin | list |
| POST | `/api/installations` | admin / signed | create or update `{slug, name, platform_url, features}` |
| GET | `/api/installations/:slug` | — | full record |
| DELETE | `/api/installations/:slug` | admin | delete |
| GET | `/api/installations/:slug/flags` | — | `{features, flags, updatedAt}` (read by the platform) |
| PUT/POST/PATCH | `/api/installations/:slug/flags` | admin | `{features: {email_templates: true}}`, then refreshes the site |
| GET | `/api/installations/:slug/discord` | — | `{data: {guild_id, channels}}` |
| PUT/PATCH/POST | `/api/installations/:slug/discord` | admin / signed | `{guild_id, channels}` |
| GET / PUT | `/api/installations/:slug/meta` | — / admin or signed | `{platform_url, name}` (`php artisan flags:register`) |
| POST | `/api/installations/:slug/refresh` | admin | force the site to reload flags |

Flags: `addons` (master switch), `email_templates`, `discord_integration`, `tutorials`, `announcements`.

### Examples

```bash
F=https://flags.example.com; T=your-admin-token

# switch Email templates on for installation "demo"
curl -X PUT -H "Authorization: Bearer $T" -H "Content-Type: application/json" \
  -d '{"features":{"email_templates":true}}' $F/api/installations/demo/flags
```

---

Made by [Francesco Ferri](https://www.francescoferri.me) — Francesco Design.
