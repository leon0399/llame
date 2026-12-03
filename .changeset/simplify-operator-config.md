---
"api": major
---

- Breaking: `tools.webAdapters` is now `false` or an object with `disabled`, `github`, `discourse`, and `rewrites`, and the old array form fails boot. With no setting, every built-in adapter is on, including three that call a host other than the one in the URL: `doi` (`api.openalex.org`), `osv` (`api.osv.dev`), and `npm` (`cdn.jsdelivr.net`). Set `tools.webAdapters: false` to turn all adapters off.
