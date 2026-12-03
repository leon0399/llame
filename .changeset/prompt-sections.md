---
"api": minor
---

- Operator system-prompt templates and tool-description overrides now see
  `{{#if webSearch}}` and `{{#each webSearch.engines}}` only while
  `web_search` is admitted for the attempt. A region gated on `webSearch`
  renders empty when `tools.permissions.web_search` fully denies the tool or
  another rule leaves it out, so the provider prompt cache misses once for a
  deployment in that state. A deployment that admits `web_search`, and the
  packaged prompts, render the same text as before.
