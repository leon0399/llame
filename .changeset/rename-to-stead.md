---
"api": major
"web": major
---

- The project is renamed from llame to Stead. Prose says Stead, and
  identifiers say `stead`. Stored hashes, applied migrations, and stored
  message parts keep their old `llame` identifiers.
- **Breaking:** the instance configuration file is `apps/api/stead.config.json`
  (or `.jsonc`, `.yaml`, `.toml`). A leftover `llame.config.*` file is not
  read. Rename the file.
- **Breaking:** the environment variables `LLAME_*` are now `STEAD_*`, among
  them `STEAD_CONFIG_PATH`, `STEAD_WORKER_PROFILE`,
  `STEAD_OPENAPI_GENERATION`, `STEAD_MACHINE_CONFIG_DIR`, and
  `STEAD_MACHINE_STATE_DIR`. The old names are ignored.
- **Breaking:** the local Postgres in `compose.yaml` is the container
  `stead-postgres`, the database `stead`, and the volume `stead-pgdata`, and
  `.env.example` points `POSTGRES_URL` at `stead`. The simplest path for an
  existing local database is to keep `POSTGRES_URL` in `.env.local` pointing at
  the old database. To move instead, stop the stack and find the old volume
  with `docker volume ls --filter name=llame-pgdata`. Compose prefixes it with
  the project directory name, for example `llame_llame-pgdata`. Copy it into
  the new volume:
  `docker run --rm -v <project>_llame-pgdata:/from -v <project>_stead-pgdata:/to alpine cp -a /from/. /to/`.
  Then run `pnpm db:up` and
  `docker compose exec postgres psql -U postgres -d postgres -c 'ALTER DATABASE llame RENAME TO stead'`.
  A new volume never inherits the old data on its own.
- **Breaking:** the Machine daemon binary is `stead-machine`, and its
  configuration and state directories are `~/.config/stead-machine` and
  `~/.local/state/stead-machine` (or the `$XDG_*` equivalents). The
  configuration directory holds `instance.json`, the Machine instance id.
  Move both directories before starting the new daemon, or the daemon creates
  a new id and the installation refuses the Machine. Update SSH forced
  commands to `/usr/local/bin/stead-machine`. The repository's development
  Machine reads `.stead-dev/`; move `.llame-dev/` there first to keep its
  instance id.
- **Breaking:** instruction and Workspace files are `STEAD.md`,
  `STEAD.override.md`, `STEAD.local.md`, `.stead/skills`, and
  `.stead/mcp.json`. New worktrees go under `.stead-worktrees`. Existing
  checkouts keep their recorded paths.
- **Breaking:** tool artifacts live under `$TMPDIR/stead/chats`. Artifacts
  that an earlier version wrote under `$TMPDIR/llame/chats` are not read; move
  that directory to keep them.
- **Breaking:** the session cookie is `stead_session`, so every user signs in
  again once. Saved keyboard shortcut bindings in the browser reset.
