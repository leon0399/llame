---
summary: "Configure installation Credentials, import keys, check status, and rotate encryption keys"
read_when:
  - you need to store a provider key or rotate Credential keys
  - a provider request reports that its Credential needs operator attention
---

# Credential store

A Credential is a secret that llame stores for an external service. A provider or
header can refer to a Credential by name. The name comes from that reference.
The consumer sets its kind. An `openai-codex` provider uses `openai-codex`.
Every other provider and every header use `api-key`. A name used with two kinds
fails startup.

## Encryption keys

Set `credentialStore.keys` in the instance configuration. Generate a key with
`openssl rand -base64 32`. Put the value in an environment variable or a file,
then use `{env:NAME}` or `{path:/absolute/file}` to load it. The first key
encrypts new data. Every listed key can decrypt data encrypted with its key id.

```jsonc
{
  "credentialStore": {
    "keys": ["{env:LLAME_CREDENTIAL_KEY}"],
  },
}
```

Keep each key in a protected secret store. Keep old keys while any backup can
contain data encrypted with them.

## Reference a stored key

A provider can use `credential` instead of `key`. Do not set both fields.
Import a key for each name before the provider sends a request.

```jsonc
{
  "providers": [
    {
      "id": "gateway",
      "type": "openai-completions",
      "baseUrl": "https://gw.example/v1",
      "credential": "gateway",
    },
  ],
}
```

A provider header can also refer to a stored key. Use `{credential:<name>}` as
its value. The header's consumer sets the kind to `api-key`.

```jsonc
{
  "providers": [
    {
      "id": "gateway",
      "type": "openai-completions",
      "baseUrl": "https://gw.example/v1",
      "headers": { "X-Api-Key": "{credential:gateway}" },
    },
  ],
}
```

A name exists for command use only when configuration refers to it. The
configuration does not declare Credential names or kinds separately.

## Commands

Import a provider key from standard input. Use a file redirect so the key does
not appear in the command arguments:

```bash
pnpm --filter api credential:import gateway < /run/secrets/gateway-key
```

Use these commands to inspect or remove stored values:

```bash
pnpm --filter api credential:status
pnpm --filter api credential:status gateway
pnpm --filter api credential:disconnect gateway
```

`status` shows each name, kind, state, account label, and expiry. It does not
show secret values. `disconnect` deletes the stored value. For a Codex
Credential, it also tries to revoke the grant when its encryption key is
available. It deletes the row when that key is missing.

The commands return exit code `0` on success. They return `1` when an operation
fails or key rotation leaves rows to rotate. They return `2` when the command
syntax is invalid. A Codex login command exists for `openai-codex` providers
after the Codex cutover. See the Codex subscription page after that cutover.

## Rotate encryption keys

Use a maintenance window. Stop all API and worker processes before rotation.
This prevents an old process from writing with the previous first key.

1. Add the new key first in `credentialStore.keys`.
2. Keep every old key in the list.
3. Run `pnpm --filter api credential:rotate-keys`.
4. Run `pnpm --filter api credential:status` and confirm that each Credential
   is active.
5. Restart the API and all workers with the updated configuration.
6. Keep the old keys while backups encrypted with them remain available.

Rotation encrypts each row with the first key. The command reports rows it skips
and returns `1` if any row remains on another key. Run it again after no process
holds a refresh lease. Do not remove an old key until no live row or retained
backup needs it.

## Lost encryption key

If a stored row needs a key that is not configured, startup fails and names the
key id. `credential:status` shows `key missing`. `credential:disconnect <name>`
deletes the row without that key. A backup that contains the row still needs
the old key to decrypt it.

## Provider failure

When a stored Credential cannot be used, the request fails before it reaches the
provider. The owner sees: `Credential <name> needs a new login by the operator.`
The owner must contact the operator. Import a replacement key with the same
referenced name, or restore the required key configuration. A changed stored key
joins the process redaction set when the process first reads it. No restart is
needed after a stored key changes.
