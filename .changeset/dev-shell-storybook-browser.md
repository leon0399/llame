---
---

- The Nix flake gains a `storybook` dev shell that runs the component-story and
  headless E2E browser suites on a host without Chromium's system libraries.
  `nix develop .#storybook` sets `PLAYWRIGHT_BROWSERS_PATH` to a headless
  Chromium build the flake patches for the Nix store, which avoids both the
  host's loader and a bubblewrap layout, and carries the same Node, pnpm, and
  Rust toolchain as the default shell. The default shell is unchanged.
