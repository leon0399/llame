---
summary: "Entry point to Stead's product documentation: tool and locator behavior, and operator runbooks"
read_when:
  - you need to know how a Stead tool, locator, or selector behaves
  - you need to know how an operator configures or deploys Stead
---

# Stead product documentation

Two subtrees, split by who acts on them.

- [Reference](reference/index.md): what the assistant's tools do, what each
  locator scheme reaches, how selectors shape a read, and which documents are
  imported into the model's context. Owners and the assistant rely on these
  pages.
- [Operator](operator/index.md): how an operator enables, restricts, deploys,
  and troubleshoots those capabilities in the instance configuration.

[Glossary](glossary.md) defines the terms both subtrees use. The
[threat model](threat-model.md) states what Stead protects, the trust
boundaries it enforces, and the risks it accepts.

A reference page names the operator page that configures it, and an operator
page names the reference pages it configures. The OpenSpec capability named on
each reference page wins any disagreement.
