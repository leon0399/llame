# Security policy

## Report a vulnerability

Report privately through
[GitHub private vulnerability reporting](https://github.com/usestead/stead/security/advisories/new).
Do not open a public issue, pull request, or discussion for a vulnerability.

Include:

- the trust boundary the issue crosses, named as in the
  [threat model](docs/architecture/threat-model.md#trust-boundaries)
- the commit or release you tested and the relevant configuration
- steps that reproduce it, and the impact you observed

Stead is maintained by one person. Reports are handled on a best-effort basis,
and there is no bug bounty. You will get an acknowledgment in the advisory
thread, and the fix is coordinated there before public disclosure.

## Supported versions

Stead has not had a release. Only the latest commit on `master` receives
fixes.

## Scope

The [threat model](docs/architecture/threat-model.md) defines what Stead
protects. A report is in scope when it shows one of these:

- one user reads or changes another user's data, or acts as another user
- an unauthenticated request reaches data other than a public share
- a tool call runs that the tool allowlist, the permission mode, or a
  permission group should reject
- a Credential, resolved secret value, or session token reaches logs, errors,
  model context, or another user
- content in model context forges a Stead context item or changes tool
  availability or identity

These are out of scope:

- a risk the threat model lists under
  [accepted risks](docs/architecture/threat-model.md#accepted-risks), unless
  the report goes beyond it
- prompt injection that stays within the owner's own authority
- anything that requires operator access: the configuration file, the host,
  or a configured Machine
- a deployment that ignores the operator documentation
- a scanner or dependency advisory without a reachable path in Stead
