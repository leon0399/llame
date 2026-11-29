Tracks [#1825](https://github.com/leon0399/llame/issues/1825) (llame-managed credentials) and its
cutover [#1826](https://github.com/leon0399/llame/issues/1826) (managed Codex login and refresh).

# Tasks

## 0. Delivery graph

```text
master <- llame-managed-credentials/proposal <- llame-managed-credentials/store
       <- llame-managed-credentials/refresh <- llame-managed-credentials/operations
       <- llame-managed-credentials/consumers <- llame-managed-credentials/codex-cutover
       <- llame-managed-credentials/finalize
```

| Section | Branch                                    | Parent        | Owns                                                                                                                                                                                 | Closes       | Estimate (authored lines) |
| ------- | ----------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ | ------------------------- |
| 1       | `llame-managed-credentials/proposal`      | `master`      | this change                                                                                                                                                                          | none         | ~2,000                    |
| 2       | `llame-managed-credentials/store`         | proposal      | the table and its RLS, the cipher, `credentialStore` config, the startup key check, the repository                                                                                   | none         | 1,300-1,800               |
| 3       | `llame-managed-credentials/refresh`       | store         | the resolver, single-flight, the lease, the durable exchange start, `needs_login`, the Codex refresh client, the protected set                                                       | none         | 900-1,600                 |
| 4       | `llame-managed-credentials/operations`    | refresh       | Codex login (loopback, paste, device), import, status, disconnect with revocation, `rotate-keys`, the command bootstrap                                                              | none         | 1,000-1,800               |
| 5       | `llame-managed-credentials/consumers`     | operations    | `credential` on every non-Codex provider, `{credential:…}` headers, per-request keys on every lane, the 401 recovery, runtime redaction, the `credential:*` scripts, static-key docs | none         | 1,400-1,900               |
| 6       | `llame-managed-credentials/codex-cutover` | consumers     | Codex `credential`, removal of `key`, `accountId`, and `auth.json`, the Codex docs, `SPEC.md`                                                                                        | #1826, #1825 | 900-1,400                 |
| 7       | `llame-managed-credentials/finalize`      | codex-cutover | spec sync and archive                                                                                                                                                                | none         | ~30                       |

- Safe merge boundaries: after each section. Section 2 adds one startup read of an empty table;
  otherwise sections 2 to 4 add services that no production path calls, so `master` keeps its
  behavior. Section 5 adds optional config only. Section 6 is the one
  breaking change; its removal of the old fields and documents merges with it.
- No section depends on a sibling, so the stack stays linear. Sections 2 to 6 each change
  `apps/api/src/credential-store/` and the instance config.
- Each layer uses `$gh-stack` for its branch and `$openspec-apply-change` for its tasks, and stops at
  the layer boundary for the gates in [CONTRIBUTING.md](../../../CONTRIBUTING.md). Self-review and
  GitHub review live in each PR checklist, not here.
- Estimates are planning numbers against each parent. Drizzle snapshots count zero and are reported
  apart. Re-estimate at each boundary.
- The glossary terms Credential and Credential key come from
  [#1864](https://github.com/leon0399/llame/pull/1864). If it has not merged when section 2 starts,
  section 2 adds them.

## 1. Proposal (`llame-managed-credentials/proposal`)

- [ ] 1.1 Commit the proposal, design, eleven delta specs, and tasks; verify with
      `pnpm exec openspec validate llame-managed-credentials --strict`, `pnpm lint:markdown`,
      `pnpm format:check`, and `git diff --check`.
- [ ] 1.2 Run review rounds with `$iterative-review-refinement`; record each round in design.md and
      commit it apart.

## 2. Store (`llame-managed-credentials/store`)

- [ ] 2.1 Add the `stored_credentials` table of design D1, its Drizzle migration with the hand-appended
      `FORCE ROW LEVEL SECURITY`, and the marker constant; verify "An owner reads an installation
      Credential", "A transaction with no identity reads the table", "An owner inserts an installation
      Credential", "An owner changes or deletes an installation Credential", and "A request cannot set
      the system marker" in an API integration test that also reads `relrowsecurity` and
      `relforcerowsecurity`, as `machines-status.integration.test.ts:143-152` does.
- [ ] 2.2 Add the cipher of design D2 with key parsing and key ids; verify "A copied ciphertext does
      not decrypt" (an installation ciphertext copied into an owner row), the decryption failure of
      "A changed ciphertext does not decrypt", fresh nonces for two writes of one value, "A swap of
      two names does not decrypt", and "A database dump holds no secret" against a `pg_dump` of a seeded table.
- [ ] 2.3 Add `credentialStore` to `llame.config.schema.json`, `llame-config.ts`, and
      `config-loader.ts`; verify "A declared Credential with no login starts", "An unknown kind fails
      startup", "A declaration with a secret field fails startup", and "A short key fails startup"
      in config-loader tests, and that a key appears in no error.
- [ ] 2.4 Add the repository with the row-version rule; verify "A stale write changes no row" with two
      writers and "Two keys load in order" with a round trip against a real database.
- [ ] 2.5 Add the startup key check of design D4 to the API and worker graphs; verify "A removed key
      stops startup", "No stored Credential needs no key", and "A stored Credential without keys
      stops startup" in an integration test that boots each module graph.
- [ ] 2.6 Add the glossary terms if #1864 has not merged, and create
      `.changeset/llame-managed-credentials.md` for the store; verify `pnpm lint:markdown`.

## 3. Refresh (`llame-managed-credentials/refresh`)

- [ ] 3.1 Add the Codex refresh client of design D9 with injected endpoints; verify "An answer
      without a new refresh token", "An invalid grant is permanent", and the permanent mapping of the
      three named codes against a fake authorization server.
- [ ] 3.2 Add the resolver of design D5 and the refresh of design D6 with the 5-minute margin; verify
      "An idle Credential is not refreshed", "A reused refresh token needs login" at the resolver,
      "A login replaces the Credential during a refresh" with a login version that the test writes,
      "An unknown outcome does not mark a new login", "A cancelled request does not force a login", and
      "A first-token deadline during a refresh".
- [ ] 3.3 Verify the lease and the exchange start with two real Node processes against one database
      and the fake authorization server: "Two processes need a refresh at the same time", "A waiter
      finds no new token", "A waiter uses a token that is still valid", "The process stops after the
      send" (a process killed after the send), "A lease expires during a slow exchange", "A refused
      connection retries", "A server error after the send needs login", "A busy write recovers", and
      "A write that fails for 60 seconds needs login", with the short lease, renewal, exchange, and wait values that design D6 makes injectable.
- [ ] 3.4 Add `ProtectedCredentialSet` of design D8 and make the resolver add each read value; verify
      at the resolver that each secret field and the account id are members before the resolver
      returns, and that a replaced value stays a member.
- [ ] 3.5 Amend the changeset; verify `pnpm lint:markdown`.

## 4. Operations (`llame-managed-credentials/operations`)

- [ ] 4.1 Add the Codex login of design D10 with injected endpoints; verify "A local login
      completes", "A callback with another state is refused", "An expired attempt is refused", "A pasted address completes a remote login", "A pasted address with another port is refused", "A
      pasted address of another attempt is refused", "A
      device login completes", "Device login is not enabled", "An answer without an account id fails
      the login", and "A login replaces a Credential that needs login" against the fake
      authorization server and a real loopback listener.
- [ ] 4.2 Add disconnect and the revocation of a replaced grant; verify "Revocation fails after a
      local delete", "Disconnect after a lost key", and the local result of "Disconnect during a refresh", with a refresh that the
      test holds after its send.
- [ ] 4.3 Add import and status; verify "An import replaces a stored key", "An import refuses a blank key",
      "An import before the keys are configured", "An import cannot write a login", "Status shows a Credential that needs login", and that an imported key appears in no
      argument, log line, or terminal echo.
- [ ] 4.4 Add `rotate-keys` of design D11; verify "Rotation moves each row to the first key", "An
      interrupted rotation completes on a second run" (a test stops the command after half the rows),
      "A row that a stale writer wrote is reported", and "A rotation during a refresh".
- [ ] 4.5 Add the command bootstrap of design D11 without a package script; verify "A command starts
      no worker", "A failed exchange logs no login material", and "A removed key stops startup" and "A
      stored Credential without keys stops startup" for `login`, through a test harness that runs the
      commands with captured writers and logger.
- [ ] 4.6 Run one live Codex login, refresh, and revoke against `auth.openai.com` through the
      harness with an account that Leo provides, and record the result in the PR. A refused
      `originator=llame` or another refused detail stops section 5 and goes to Leo.
- [ ] 4.7 Amend the changeset; verify `pnpm lint:markdown`.

## 5. Consumers (`llame-managed-credentials/consumers`)

- [ ] 5.1 Add `credential` to every non-Codex provider variant; verify "A provider with a Credential
      starts without its key", "A key and a Credential on one entry fail startup", "A decision
      provider with a Credential starts", the modified "OpenCode Go provider requires a non-empty key",
      "System One provider requires a key and a base URL", and `opencode-go-provider` "A missing
      credential fails at boot", "An unknown Credential name fails startup", and "A login cannot serve
      another provider type" in config-loader tests. The existing tests of the unchanged scenarios in
      each modified requirement stay green.
- [ ] 5.2 Add `{credential:…}` to the header renderer; verify "A header cannot render a login", "A
      Credential placeholder renders the current key", "A Credential placeholder without a stored
      key", and "A rerank request renders a Credential header".
- [ ] 5.3 Give the four chat wires and every side-lane site of design D5 a `credentialSource`;
      verify `decision-models` "A decision provider with a stored key", `rerank-models` "A rerank
      provider with a stored key at the default endpoint" and the modified "A self-hosted reranker
      needs no key" and "The default endpoint needs a key", "An embedding Credential imported later", "A replaced key applies to the next step", "A rerank
      request uses a stored key", "An embedding request uses a stored key", "A decision request uses
      a stored key", `opencode-go-provider` "An entry with a Credential uses the stored key", and the
      request part of "A changed ciphertext does not decrypt", against stubbed endpoints.
- [ ] 5.4 Add the recovery of design D7; verify "A static key with no newer value fails at once", "A
      second rejection fails as auth", "A rejection after output fails as auth", and
      `provider-failures` "A Credential recovery is not a request retry" with an imported newer key.
- [ ] 5.5 Move every reader in design Context from `configuredCredentials` to
      the live array of `ProtectedCredentialSet`, including `withRedactedFailures` and
      `DecisionsService.protectText`; verify "A stored value joins the set before its first use", "A
      replaced value stays protected", and "An owner uses a provider with a Credential" in the API
      integration suite, and that the existing redaction tests stay green.
- [ ] 5.6 Register the `credential:*` package scripts; verify "An imported key serves a request" with
      a Run through `pnpm --filter api credential:import`.
- [ ] 5.7 Add the glossary terms Credential recovery and refresh lease, and the Credentials operator page (declarations, keys, import, status, disconnect, the
      maintenance window for rotation, key loss, backups), and update `native-files.md`,
      `providers/routing.md`, the example config, and the changeset; verify `pnpm lint:markdown`.

## 6. Codex cutover (`llame-managed-credentials/codex-cutover`)

- [ ] 6.1 Require `credential` on `openai-codex` and remove `key` and `accountId` from the schema, the
      types, the loader, and every test and fixture; verify "Codex credentials resolve at startup",
      "Missing or invalid Codex configuration", the modified "A Codex auth document contributes its
      tokens", and "The account ID, session value, and folder ID are not members".
- [ ] 6.2 Give the Codex client a `credentialSource` with `ChatGPT-Account-ID` per request; verify
      "Operator-chosen provider identity", "Redirect response", "The Codex CLI file is untouched", and
      `provider-api-selection` "No wire reports an echoed credential". Replace the 401 message of
      `openai-codex-model-client.ts:67-70` with the Credential message of design D5, which names no
      restart.
- [ ] 6.3 Prove expiry and recovery in an API integration test with a tool-capable Run against a
      stubbed Codex endpoint and the fake authorization server: "A tool-capable Codex Run spans
      expiry", "A Run spans the expiry of an access token", "A peer already refreshed", "A refresh
      after the rejection", "A reused refresh token needs login", "A login after needs login", "A
      refreshed token is redacted from a tool result", and "An echoed account id is redacted".
- [ ] 6.4 Prove the failure paths in the same suite: "A Credential with no login fails only its
      Runs", "A login after the failure works without a restart", "The owner sees the Credential
      name", "Disconnect during a refresh", and `durable-runs` "A Credential that needs login is
      terminal".
- [ ] 6.5 Rewrite `docs/product/operator/providers/codex-subscription.md` for the managed login,
      remove every `auth.json`, `key`, and `accountId` instruction from the example config and the
      operator docs, update `SPEC.md` section 14, and mark the changeset **BREAKING** with the
      upgrade steps of design Migration Plan; the PR carries `Closes #1826` and `Closes #1825`.
      Verify `pnpm lint:markdown` and that `grep -rn "auth.json\|accountId" docs/product apps/api/llame.config.jsonc.example`
      finds no Codex instruction.

## 7. Finalize (`llame-managed-credentials/finalize`)

- [ ] 7.1 Enter `llame-managed-credentials/finalize` with `$gh-stack` from the top of the stack
      before any spec write; verify `gh stack view --json` shows it on top.
- [ ] 7.2 Run `$openspec-sync-specs`, set the Purpose of `credential-store` and `credential-refresh`,
      and confirm `openspec status --change llame-managed-credentials --json` reports every artifact
      done and every task above checked.
- [ ] 7.3 Verify `pnpm exec openspec validate --specs --strict` and
      `pnpm exec openspec validate --all --strict`.

The finalize commit records, once and as prose, the readiness evidence read from GitHub. Archive
movement with `$openspec-archive-change`, then publication, self-review, and the GitHub review loop of
the finalize PR, follow after these tasks under CONTRIBUTING.md.
