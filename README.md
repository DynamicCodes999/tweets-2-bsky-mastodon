# tweets-2-bsky-mastodon

Autonomous **X / Twitter → Bluesky & Mastodon** cross-poster with threads, high-res photos, videos/GIFs, alt text, delete sync, a web dashboard, and CLI — **with zero Docker required**.

Based on [j4ckxyz/tweets-2-bsky](https://github.com/j4ckxyz/tweets-2-bsky) (MIT License), extended with first-class **Mastodon** cross-posting and **zero-Docker autonomous execution** via GitHub Actions cron or native OS services (`systemd` / `launchd` / `PM2`).

## Key Features

- **Cross-post to Bluesky, Mastodon, or BOTH simultaneously** — configure destinations flexibly per X account via GitHub Secrets / `.env`, the Web Dashboard, or the CLI.
- **Zero Docker required** — pick either:
  1. **GitHub Actions Autonomous Cron (Zero-Server, Free)** — runs automatically every 15 minutes right inside your GitHub repository with persistent SQLite history.
  2. **Native OS Service (Self-Hosted)** — runs natively with Bun on Linux (`systemd`), macOS (`launchd`), or `PM2` with the full web dashboard (`http://localhost:3000`).
- **Native Mastodon Support (`src/mastodon.ts`)**:
  - Automatic instance character-limit detection (`/api/v2/instance`, supports 500-char standard and 1000–5000-char custom instances).
  - Smart thread splitting and reply chaining across split chunks and tweet threads.
  - High-res images (up to 4 per status, overflow images chained as replies) and videos/GIFs with async HTTP `202` transcode polling.
  - Author alt-text preservation (and optional AI-generated alt text) up to 1,500 chars.
  - Sensitivity (`sensitive: true`), BCP-47 language tags, configurable visibility (`public`, `unlisted`, `private`, `direct`), reblogs for mirrored retweets, delete sync, and deterministic `Idempotency-Key` headers to prevent duplicates.
- **Full Bluesky Support** (inherited from `tweets-2-bsky`):
  - Native quotes, replies, reposts, `@mentions` between mirrors, link cards, galleries, video uploads, profile mirroring, starter packs, adaptive polling, and structured SQLite event logs.

---

## Autonomous Setup Option 1: GitHub Actions (Zero Server, No Docker)

Runs completely hands-free on GitHub's runners every 15 minutes via [`.github/workflows/crosspost.yml`](.github/workflows/crosspost.yml).

### 1. Add Repository Secrets

Go to **Settings → Secrets and variables → Actions → New repository secret** and add:

| Secret | Required | Description |
|---|---|---|
| `TWITTER_AUTH_TOKEN` | Yes | `auth_token` cookie from `x.com` (recommend a dedicated burner account) |
| `TWITTER_CT0` | Yes | `ct0` cookie from `x.com` |
| `TWITTER_TARGET_USERNAME` | Yes* | Comma-separated X username(s) to watch (without `@`) |
| `BLUESKY_IDENTIFIER` | If using Bluesky | Bluesky handle (e.g. `you.bsky.social`) |
| `BLUESKY_PASSWORD` | If using Bluesky | Bluesky App Password (*Settings → Privacy & Security → App Passwords*) |
| `MASTODON_INSTANCE_URL` | If using Mastodon | Instance URL (e.g. `https://mastodon.social`) |
| `MASTODON_ACCESS_TOKEN` | If using Mastodon | OAuth Access Token (*Preferences → Development → New application* with `read:accounts`, `write:statuses`, `write:media`) |

Optional secrets/variables:
- `BLUESKY_SERVICE_URL` — Custom PDS URL (default `https://bsky.social`).
- `MASTODON_VISIBILITY` — `public` (default), `unlisted`, `private`, or `direct`.
- `CROSSPOST_MAPPINGS_JSON` — JSON array of mapping objects if mirroring multiple X accounts to different Bluesky/Mastodon targets (*replaces `TWITTER_TARGET_USERNAME`*).
- `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` — Optional AI alt-text generation.
- Variable `MIRROR_ONLY_NEW` — Defaults to `1` (skips historical tweets on the first run and only mirrors new tweets going forward).
- Variable `STATE_STORAGE` — `'branch'` (default: stores **only** non-secret `data/database.sqlite` and `data/state-meta.json` on an orphan `crosspost-state` branch; `config.json` and `.env` are scrubbed and **never** committed) or `'cache'` (stores state privately in GitHub Actions Cache).
- Variable `CROSSPOST_ENABLED` — Set to `'false'` to pause scheduled runs at any time.

### 2. Enable Workflow Write Permissions (for `branch` state storage)

In **Settings → Actions → General → Workflow permissions**, ensure **Read and write permissions** is enabled (or set repository variable `STATE_STORAGE=cache` if you prefer read-only repo permissions).

### 3. Trigger a Test Run

Open the **Actions** tab → **Autonomous Cross-Post (X -> Bluesky & Mastodon)** → **Run workflow** (you can check **Dry run** first to test without posting). After that, it runs automatically every 15 minutes!

---

## Autonomous Setup Option 2: Native OS Service (No Docker)

Run continuously on any Linux VPS, Raspberry Pi, or Mac with the full Web Dashboard (`http://localhost:3000`), durable SQLite queue, and automatic boot restart.

Prerequisites: `git` and [Bun](https://bun.sh) (installed automatically by the scripts if missing).

### Linux (`systemd`)

```bash
git clone https://github.com/DynamicCodes999/tweets-2-bsky-mastodon
cd tweets-2-bsky-mastodon
cp .env.example .env   # optional — or configure everything in the Web Dashboard
./scripts/install-systemd.sh          # user-level service (no sudo needed)
# OR: ./scripts/install-systemd.sh --system   # system-wide service
```

Manage the service:
```bash
./scripts/install-systemd.sh --status
journalctl --user -u tweets-2-bsky-mastodon -f
./scripts/install-systemd.sh --uninstall
```

### macOS (`launchd`)

```bash
git clone https://github.com/DynamicCodes999/tweets-2-bsky-mastodon
cd tweets-2-bsky-mastodon
./scripts/install-launchd.sh
```

Manage the LaunchAgent:
```bash
./scripts/install-launchd.sh --status
tail -f data/runtime/launchd.stdout.log
./scripts/install-launchd.sh --uninstall
```

### PM2 or `nohup` (`install.sh`)

```bash
./install.sh              # installs deps, builds server + web UI, starts with PM2 (or nohup)
./install.sh --status
./install.sh --stop
```

Then open `http://localhost:3000`, register your admin user, enter Twitter cookies in **Settings**, and add a mapping choosing **Bluesky**, **Mastodon**, or **both**.

---

## CLI Quick Commands

```bash
bun run cli -- status
bun run cli -- list
bun run cli -- add-mapping           # interactive wizard (Bluesky, Mastodon, or both)
bun run cli -- run-now
bun run cli -- run-now --dry-run
bun run run:once                     # headless single cycle (used by GitHub Actions / cron)
```

---

## Development & Testing

```bash
bun install
bun run typecheck
bun run build
bun run test:offline                 # runs all offline test suites including Mastodon & env-sync
bun run test:mastodon                # runs the Mastodon client, dual-posting, & env-sync tests
```

## Attribution & License

Originally based on [j4ckxyz/tweets-2-bsky](https://github.com/j4ckxyz/tweets-2-bsky). Licensed under the **MIT License**.
