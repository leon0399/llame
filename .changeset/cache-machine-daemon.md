---
---

- CI restores the Machine daemon binary from the Actions cache, keyed on its Rust inputs and the runner architecture, in the API test shards and the Product e2e job instead of compiling it in each. The API DAST build no longer compiles it, since the stack never ran it.
