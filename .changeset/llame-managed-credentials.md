---
"api": major
---

- **BREAKING:** `openai-codex` providers no longer accept `key` or
  `accountId`. Configure `credentialStore.keys`, set `credential` on each
  Codex provider, run `pnpm --filter api db:migrate`, and run
  `pnpm --filter api credential:login <name>`. Start the API and worker
  processes after migration and login. Codex requests fail as authentication
  errors until login completes.
- Installation Credentials have an encrypted store. The new
  `stored_credentials` table is visible only in the system context under
  forced row-level security, and each payload is AES-256-GCM ciphertext bound
  to its row. `credentialStore.keys` lists the Credential keys: the first
  encrypts and every listed key decrypts. When a configuration file is
  present, the API and the worker refuse to start if the store holds rows and
  `credentialStore.keys` is empty, or if a row uses a key id that no listed key
  has; the second error names that key id. Nothing reads the store yet.
- A stored Codex login refreshes before it expires, in every API and worker
  process. One process refreshes under a database lease, and the others wait
  for its result. The start of each exchange is recorded before the refresh
  token is sent, and an exchange with an unknown outcome is never sent again:
  the Credential then needs a new login. Values read from the store join the
  process's configured credential set before their first use.
- Operator commands for Credentials run inside the installation, without a
  llame user session: Codex login through the loopback redirect, a pasted
  redirect address, or a device code; static key import from standard input;
  status; disconnect with Codex revocation; and offline key rotation.
