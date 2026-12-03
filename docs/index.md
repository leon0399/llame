# Stead documentation

The directory is the audience. [SPEC.md](../SPEC.md) and
[OpenSpec](../openspec/specs) own behavior; these pages are its readable
projection, and the spec wins any disagreement.

| Directory                                       | Reader                       | Contents                                                    |
| ----------------------------------------------- | ---------------------------- | ----------------------------------------------------------- |
| [product/reference](product/reference/index.md) | chat owner and the assistant | what each tool, locator, and selector does                  |
| [product/operator](product/operator/index.md)   | operator                     | configuration, deployment, feature threats, troubleshooting |
| [development](development/index.md)             | contributor                  | testing, quality gates, design records                      |
| [architecture](architecture/threat-model.md)    | contributor and operator     | the installation-wide threat model                          |
| [adr](adr/AGENTS.md)                            | contributor                  | why hard-to-reverse architecture decisions were made        |
| [research](research/index.md)                   | contributor                  | noncanonical prior art and studies                          |

`product/` is written to be served to the assistant through a `stead://docs/`
locator ([#1063](https://github.com/usestead/stead/issues/1063));
`development/` and `research/` are not. Authoring rules are in
[AGENTS.md](AGENTS.md).
