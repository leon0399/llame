---
"api": major
"web": major
---

- The project is renamed from llame to Stead. Prose says Stead, and
  identifiers say `stead`. Stored hashes, applied migrations, and stored
  message parts keep their old `llame` identifiers.
- **Breaking:** the instance configuration file is
  `apps/api/stead.config.<ext>`, where `<ext>` is `.jsonc`, `.json`, `.yaml`,
  `.yml`, or `.toml`. A leftover `llame.config.*` file is not read. Rename the
  file.
- **Breaking:** the environment variables `LLAME_*` are now `STEAD_*`, among
  them `STEAD_CONFIG_PATH`, `STEAD_WORKER_PROFILE`,
  `STEAD_OPENAPI_GENERATION`, `STEAD_MACHINE_CONFIG_DIR`, and
  `STEAD_MACHINE_STATE_DIR`. The old names are ignored.
- **Breaking:** the local Postgres in `compose.yaml` is the container
  `stead-postgres`, the database `stead`, and the volume `stead-pgdata`, and
  `.env.example` points `POSTGRES_URL` at `stead`. The new volume starts
  empty. To keep an existing local database, stop the stack and find the old
  volume with `docker volume ls --filter name=llame-pgdata`. Compose prefixes
  it with the project directory name, for example `llame_llame-pgdata`. Copy
  it into the new volume:
  `docker run --rm -v <project>_llame-pgdata:/from -v <project>_stead-pgdata:/to alpine cp -a /from/. /to/`.
  Run `pnpm db:up`, then rename the database:
  `docker compose exec postgres psql -U postgres -d postgres -c 'ALTER DATABASE llame RENAME TO stead'`.
  Set the database name in `POSTGRES_URL` in `.env.local` to `stead`. A
  database outside Compose needs only the `ALTER DATABASE` and the
  `POSTGRES_URL` change, or neither when `POSTGRES_URL` keeps the old name.
- **Breaking:** context items now begin `Inserted by Stead; not written by
  the user.` Compaction reads a stored recency-digest baseline only with that
  line, so rewrite the old line in stored messages once, as a superuser,
  before the first Run on the new version:
  `UPDATE messages SET parts = replace(parts::text, 'Inserted by llame; not written by the user.', 'Inserted by Stead; not written by the user.')::json WHERE parts::text LIKE '%Inserted by llame; not written by the user.%';`
- **Breaking:** the Machine daemon binary is `stead-machine`, and its
  configuration and state directories are `~/.config/stead-machine` and
  `~/.local/state/stead-machine` (or the `$XDG_*` equivalents). The
  configuration directory holds `instance.json`, the Machine instance id.
  Move both directories before starting the new daemon, or the daemon creates
  a new id and the installation refuses the Machine. Update SSH forced
  commands to `/usr/local/bin/stead-machine`. The repository's development
  Machine reads `.stead-dev/`; move `.llame-dev/` there first to keep its
  instance id.
- **Breaking:** the Stead-named instruction and Workspace files are
  `STEAD.md`, `STEAD.override.md`, `STEAD.local.md`, `.stead/skills`, and
  `.stead/mcp.json`. `AGENTS.md`, `CLAUDE.md`, and `.mcp.json` are
  unchanged. New worktrees go under `.stead-worktrees`. Existing
  checkouts keep their recorded paths.
- **Breaking:** tool artifacts live under `$TMPDIR/stead/chats`. Artifacts
  that an earlier version wrote under `$TMPDIR/llame/chats` are not read; move
  that directory to keep them.
- **Breaking:** the session cookie is `stead_session`, so every user signs in
  again once. Saved keyboard shortcut bindings in the browser reset.
