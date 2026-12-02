---
status: accepted
---

# Stored Credentials are encrypted by Stead with an ordered key list

Stead encrypts each stored Credential's secret payload with AES-256-GCM before
writing it to Postgres. The operator supplies an ordered list of Credential keys
through configuration interpolation. The first key encrypts, every listed key
decrypts, and each ciphertext records which key encrypted it.

We encrypt because Stead's database is shared by its processes and is dumped
and backed up, so a leaked dump would otherwise be a set of live refresh tokens.
The coding harnesses we compared store tokens unencrypted, because their store
is one file on one person's machine. Coder's database encryption is the model:
ordered keys, a key id on each ciphertext, a rotate command, and a refusal to
start on an unknown key.

## Considered options

- No encryption, as oh-my-pi, OpenClaw, and OpenCode do. Nothing to configure,
  and every backup exposes the tokens.
- Encryption inside Postgres with pgcrypto or pgsodium. The key would reach the
  database in every query and could appear in statement statistics and logs.
- Envelope encryption with per-row data keys, as Grafana does. Rotation then
  re-wraps only the data keys, which pays off at a scale Stead's few Credentials
  never reach.
- A key generated on first boot, as n8n does. A container recreated without its
  volume would lose the key, and every Credential with it, without an error.

## Consequences

- The row's id, owner, operator name, service, and kind are authenticated
  with the ciphertext. A Credential without an operator name binds an empty
  name. A ciphertext copied into another row fails to decrypt. Database write
  access without the key cannot swap stored keys between names or move the
  operator's token to an owner.
- Rotation uses a maintenance window. Stop API and worker writers, configure
  both keys with the new key first, rotate, and verify before restarting.
  Remove the old key only after verification. Retain it for backups that still
  need it. Removing it early stops startup with the missing key id.
- A database dump without the keys exposes Credential metadata (service, label,
  owner, expiry) and no secret.
- A stored key id with no configured key stops startup and names that key id.
  Installation-local credential commands serve status and disconnect without
  decrypting the row. Status shows it as `key missing`. Disconnect deletes it
  and reports that revocation was not attempted.
  Backups still need the keys that encrypted them.

This was decided in
[Encryption of stored credentials](https://github.com/usestead/stead/issues/1847#issuecomment-7233485322),
for
[Stead-managed credentials: login, storage, and refresh](https://github.com/usestead/stead/issues/1825)
and
[provider accounts and encrypted credential vault](https://github.com/usestead/stead/issues/18).
