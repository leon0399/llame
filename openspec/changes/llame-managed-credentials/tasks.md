Tracks [#1825](https://github.com/leon0399/llame/issues/1825) and its cutover
[#1826](https://github.com/leon0399/llame/issues/1826).

# Tasks

## 0. Delivery graph

```text
master <- llame-managed-credentials/proposal <- …/store <- …/refresh <- …/operations
       <- …/consumers <- …/codex-cutover <- …/finalize
```

| #   | Branch (`llame-managed-credentials/…`) | Parent        | Owns                                                                                                                                                                  | Closes       | Estimate    |
| --- | -------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------- |
| 1   | `proposal`                             | `master`      | This change                                                                                                                                                           | —            | ~2,000      |
| 2   | `store`                                | proposal      | Table, RLS, cipher, `credentialStore.keys`, startup key check, repository                                                                                             | —            | 1,300-1,800 |
| 3   | `refresh`                              | store         | Resolver, lease, exchange start, `needs_login`, Codex refresh client, protected array                                                                                 | —            | 900-1,600   |
| 4   | `operations`                           | refresh       | Codex login, import, status, disconnect, `rotate-keys`, command bootstrap                                                                                             | —            | 1,000-1,800 |
| 5   | `consumers`                            | operations    | `credential` on non-Codex providers, derived kinds, header placeholders, per-request keys on all lanes, 401 recovery, redaction readers, `credential:*` scripts, docs | —            | 1,400-1,900 |
| 6   | `codex-cutover`                        | consumers     | Codex `credential`; remove `key`, `accountId`, `auth.json`; Codex docs; `SPEC.md`                                                                                     | #1826, #1825 | 900-1,400   |
| 7   | `finalize`                             | codex-cutover | Spec sync and archive                                                                                                                                                 | —            | ~30         |

Rules for all layers:

- Merge after any section. Section 2 adds one startup read of an empty table. Sections 2 to 4 add
  no production caller. Section 5 adds optional config. Only section 6 breaks config, and it
  removes the old fields and docs in the same merge.
- The stack is linear. Sections 2 to 6 all change `apps/api/src/credential-store/` and the
  instance config.
- Use `$gh-stack` for each branch and `$openspec-apply-change` for its tasks. Stop at each layer
  for the gates of [CONTRIBUTING.md](../../../CONTRIBUTING.md). The PR checklist holds SR and GR.
- Estimates are authored lines against the parent. Drizzle snapshots count zero. Estimate again at
  each layer.
- Each task says what to build, and then "Proof:" with the scenarios that its tests must show.
- Section 2 creates `.changeset/llame-managed-credentials.md`. Later sections amend it.
- If [#1864](https://github.com/leon0399/llame/pull/1864) has not merged, section 2 adds the
  glossary terms Credential and Credential key.

## 1. Proposal

- [ ] 1.1 Commit the proposal, design, eleven delta specs, and tasks. Proof:
      `pnpm exec openspec validate llame-managed-credentials --strict`, `pnpm lint:markdown`,
      `pnpm format:check`, `git diff --check`.
- [ ] 1.2 Run review rounds with `$iterative-review-refinement`. Record each round in design.md, in
      its own commit.

## 2. Store

- [ ] 2.1 Add the `stored_credentials` table (D1), its migration with `FORCE ROW LEVEL SECURITY`,
      and the marker constant. Proof, in an API integration test that also reads `relrowsecurity`
      and `relforcerowsecurity` (as `machines-status.integration.test.ts:129-136`): "An owner reads
      an installation Credential", "A transaction with no identity reads the table", "An owner
      inserts an installation Credential", "An owner changes or deletes an installation Credential",
      "A request cannot set the system marker".
- [ ] 2.2 Add the cipher, key parse, and key ids (D2). Proof: "A copied ciphertext does not
      decrypt", "A swap of two names does not decrypt", the decryption part of "A changed
      ciphertext does not decrypt", "A database dump holds no secret" (`pg_dump` of a seeded table),
      and two writes of one value with different nonces.
- [ ] 2.3 Add `credentialStore.keys` to the schema, `llame-config.ts`, and `config-loader.ts` (D3).
      Proof, in config-loader tests: "A short key fails startup", and no key in any error.
- [ ] 2.4 Add the repository with the row-version rule (D1). Proof, against a real database: "A
      stale write changes no row" (two writers), "Two keys load in order" (round trip).
- [ ] 2.5 Add the startup key check to the API and worker graphs (D4). Proof, in a test that starts
      each graph: "A removed key stops startup", "No stored Credential needs no key", "No config file skips the key check", "A stored
      Credential without keys stops startup".
- [ ] 2.6 Create the changeset, and add the glossary terms if #1864 has not merged. Proof:
      `pnpm lint:markdown`.

## 3. Refresh

- [ ] 3.1 Add the Codex refresh client with injected endpoints (D9). Proof, against a fake
      authorization server: "An answer without a new refresh token", "An invalid grant is
      permanent", and the three permanent codes.
- [ ] 3.2 Add the resolver (D5) and the refresh with the 5-minute margin (D6). Proof: "An idle
      Credential is not refreshed", "A reused refresh token needs login" (at the resolver), "A login
      replaces the Credential during a refresh" (the test writes the login), "An unknown outcome does
      not mark a new login", "A cancelled request does not force a login", "A first-token deadline
      during a refresh".
- [ ] 3.3 Prove the lease and the exchange start with two real Node processes, one database, and
      the fake server. Use the short values that D6 makes injectable. Proof: "Two processes need a
      refresh at the same time", "A waiter finds no new token", "A waiter uses a token that is
      still valid", "The process stops after the send" (kill the process after the send), "A lease
      expires during a slow exchange", "A refused connection retries", "A server error after the
      send needs login", "A busy write recovers", "A write that fails for 60 seconds needs login".
- [ ] 3.4 Add `ProtectedCredentialSet` (D8). The resolver adds each value it reads. Proof: each
      secret field and the account id are members before the resolver returns, and a replaced value
      stays a member.
- [ ] 3.5 Amend the changeset. Proof: `pnpm lint:markdown`.

## 4. Operations

- [ ] 4.1 Add the Codex login with injected endpoints (D10). Until section 5 adds references, the
      harness injects the referenced names and their kinds. Proof, against the fake server and a
      real loopback listener: "A local login completes", "A callback with another state is refused",
      "An expired attempt is refused", "A pasted address completes a remote login", "A pasted
      address with another port is refused", "A pasted address of another attempt is refused", "A
      device login completes", "Device login is not enabled", "An answer without an account id
      fails the login", "A login replaces a Credential that needs login".
- [ ] 4.2 Add disconnect with the Codex revoke. Proof: "Revocation fails after a local
      delete", "Disconnect with the key revokes the grant", "Disconnect after a lost key", and the local part of "Disconnect during a refresh"
      (the test holds a refresh after its send). The decrypted refresh token is a member of the command process's protected set before the revoke send.
- [ ] 4.3 Add import and status (D11). Proof: "An import replaces a stored key", "An import refuses
      a blank key", "An import before the keys are configured", "An import cannot write a login",
      "Status shows a Credential that needs login", "A stored Credential needs no config reference", "A command refuses a name that config does not reference", and no imported key in an argument, a log line,
      or a terminal echo.
- [ ] 4.4 Add `rotate-keys` (D11). Proof: "Rotation moves each row to the first key", "An
      interrupted rotation completes on a second run" (stop after half the rows), "A row that a
      stale writer wrote is reported", "A rotation during a refresh", also with a refresh that starts between the rotation read and its write.
- [ ] 4.5 Add the command bootstrap with no package script (D11). Proof, in a harness with captured
      writers and logger: "A command starts no worker", "A failed exchange logs no login material",
      and "A removed key stops startup" and "A stored Credential without keys stops startup" for
      `login`.
- [ ] 4.6 Do one live Codex login, refresh, and revoke at `auth.openai.com` through the harness,
      with an account from Leo. Record the result in the PR. If the issuer refuses
      `originator=llame` or another detail, stop before section 5 and tell Leo.
- [ ] 4.7 Amend the changeset. Proof: `pnpm lint:markdown`.

## 5. Consumers

- [ ] 5.1 Add `credential` to each non-Codex provider variant, and the reference map with derived
      kinds (D3). Proof, in config-loader tests: "A provider with a Credential starts without its
      key", "A key and a Credential on one entry fail startup", "A decision provider with a
      Credential starts", "One name with two kinds fails startup", "A blank Credential name fails
      startup", the modified "OpenCode Go provider
      requires a non-empty key", "System One provider requires a key and a base URL", and
      `opencode-go-provider` "A missing credential fails at boot". The tests of unchanged scenarios
      stay green.
- [ ] 5.2 Add typed header parts and `{credential:…}` (D5). Proof: "A header and a Codex
      provider share a name", "A Credential placeholder renders the current key", "A Credential placeholder without
      a stored key", "A rerank request renders a Credential header".
- [ ] 5.3 Give the four chat wires and each side-lane site of D5 a `credentialSource`. Proof,
      against stub endpoints: "A replaced key applies to the next step", "A decision request uses a
      stored key", "A rerank request uses a stored key", "An embedding request uses a stored key",
      "An embedding Credential imported later", `decision-models` "A decision provider with a
      stored key", `rerank-models` "A rerank provider with a stored key at the default endpoint",
      the modified "A self-hosted reranker needs no key" and "The default endpoint needs a key",
      `opencode-go-provider` "An entry with a Credential uses the stored key", and the request part
      of "A changed ciphertext does not decrypt".
- [ ] 5.4 Add the 401 recovery (D7). Proof, with an imported newer key: "A static key with no newer
      value fails at once", "A second rejection fails as auth", "A rejection after output fails as
      auth", `provider-failures` "A Credential recovery is not a request retry".
- [ ] 5.5 Give each reader in the design Context the live array (D8), also `withRedactedFailures`
      and `DecisionsService.protectText`. Proof, in the API integration suite: "A stored value joins
      the set before its first use", "A replaced value stays protected", "An owner uses a provider
      with a Credential". The redaction tests stay green.
- [ ] 5.6 Register the `credential:*` package scripts. Proof: "An imported key serves a request",
      with a Run after `pnpm --filter api credential:import`.
- [ ] 5.7 Add the glossary terms Credential recovery and refresh lease. Add the Credentials operator
      page: references and derived kinds, keys, import, status, disconnect, the rotation maintenance window, key
      loss, backups. Update `native-files.md`, `providers/routing.md`, the example config, and the
      changeset. Proof: `pnpm lint:markdown`.

## 6. Codex cutover

- [ ] 6.1 Require `credential` on `openai-codex`. Remove `key` and `accountId` from the schema, types,
      loader, tests, and fixtures. Proof: "A referenced Credential with no login starts", "Codex
      credentials resolve at startup", "Missing or invalid
      Codex configuration", the modified "A Codex auth document contributes its tokens", "The
      account ID, session value, and folder ID are not members".
- [ ] 6.2 Give the Codex client a `credentialSource` that sets `ChatGPT-Account-ID` on each send.
      Replace the 401 message at `openai-codex-model-client.ts:67-70` with the D5 message, which has
      no restart. Proof: "Operator-chosen provider identity", "Redirect response", "The Codex CLI
      file is untouched", `provider-api-selection` "No wire reports an echoed credential".
- [ ] 6.3 Prove expiry and recovery in an API integration test: a tool-capable Run, a stub Codex
      endpoint, and the fake server. Proof: "A tool-capable Codex Run spans expiry", "A Run spans
      the expiry of an access token", "A peer already refreshed", "A refresh after the rejection",
      "A reused refresh token needs login", "A login after needs login", "A refreshed token is
      redacted from a tool result", "An echoed account id is redacted".
- [ ] 6.4 Prove the failure paths in the same suite. Proof: "A Credential with no login fails only
      its Runs", "A login after the failure works without a restart", "The owner sees the Credential
      name", "Disconnect during a refresh", `durable-runs` "A Credential that needs login is
      terminal".
- [ ] 6.5 Rewrite `docs/product/operator/providers/codex-subscription.md`. Remove each `auth.json`,
      `key`, and `accountId` instruction from the example config and the operator docs. Update
      `SPEC.md` section 14. Mark the changeset **BREAKING** with the steps of design Migration Plan.
      The PR carries `Closes #1826` and `Closes #1825`. Proof: `pnpm lint:markdown`, and
      `grep -rn "auth.json\|accountId" docs/product apps/api/llame.config.jsonc.example` shows no
      Codex instruction.

## 7. Finalize

- [ ] 7.1 Enter `llame-managed-credentials/finalize` with `$gh-stack` from the stack top before any
      spec write. Proof: `gh stack view --json` shows it on top.
- [ ] 7.2 Run `$openspec-sync-specs` and set the Purpose of `credential-store` and
      `credential-refresh`. Proof: `openspec status --change llame-managed-credentials --json` shows
      each artifact done and each task above checked.
- [ ] 7.3 Proof: `pnpm exec openspec validate --specs --strict` and
      `pnpm exec openspec validate --all --strict` pass.

The finalize commit records, one time and as prose, the readiness evidence from GitHub. Then
`$openspec-archive-change` moves the change. Publication, self-review, and the GitHub review loop of
the finalize PR follow under CONTRIBUTING.md.
