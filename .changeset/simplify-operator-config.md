---
"api": major
---

- Breaking: `tools.webAdapters` is now `false` or an object with `disabled`, `github`, `discourse`, and `rewrites`, and the old array form fails boot. With no setting, every built-in adapter is on, including three that call a host other than the one in the URL: `doi` (`api.openalex.org`), `osv` (`api.osv.dev`), and `npm` (`cdn.jsdelivr.net`). Set `tools.webAdapters: false` to turn all adapters off.
- Rank the coding principles in `CODING_STANDARDS.md` as YAGNI > KISS > DRY > SOC, with one decision test and one gate for each.
- Add `pnpm lint:boundaries` to `pnpm lint`. dependency-cruiser checks that a module under `apps/api/src` is imported through its root files and that its subfolders stay private.
- Reduce `apps/api/stead.config.jsonc.example` from 1,059 lines to 472 by removing its documentation comments and commented-out sample blocks. Each key's schema description and the operator pages hold the explanations. Active values are unchanged.
