# Dev-only shell: reproducible Node/pnpm and Rust toolchains for local development.
# Not a build/packaging flake — llame ships no Nix package output.
{
  description = "llame dev shell";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      # The systems nixpkgs-unstable still supports; it dropped x86_64-darwin
      # in 26.11.
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      lib = nixpkgs.lib;

      # Exactly what the headless build lists in its dynamic section, which is
      # what `autoPatchelfHook` resolves against.
      browserLibraries =
        pkgs: with pkgs; [
          alsa-lib
          at-spi2-core
          dbus
          expat
          glib
          libgbm
          libgcc
          libx11
          libxcb
          libxcomposite
          libxdamage
          libxext
          libxfixes
          libxkbcommon
          libxrandr
          nspr
          nss
          udev
        ];

      # `playwright` 1.55.1 in pnpm-workspace.yaml asks for Chromium revision
      # 1193. Bumping that catalog entry means bumping this revision and every
      # hash below; `pnpm exec playwright install --dry-run` prints the
      # revision, its install location, and every download URL the new pin
      # wants. Playwright otherwise reports the browser directory it could not
      # find, which names the revision it wants; the Dev shell workflow's pin
      # comparison fails before a contributor meets that error.
      playwrightRevision = "1193";

      # The archives Playwright downloads, per Linux architecture. Upstream
      # publishes x86_64 as `linux` and aarch64 as `linux-arm64`. Only the
      # headless build is here. Story tests and E2E run headless, except
      # `e2e/web/chat/pdf-attachments.spec.ts`, which selects the
      # `chromium` channel for its native PDF viewer. The full build is 578 MB
      # unpacked against this build's 314 MB, so that one spec and headed
      # debugging (`test:e2e:headed`, `test:e2e:ui`) still install browsers
      # outside the shell.
      playwrightArchives = {
        x86_64-linux = {
          chromium-headless-shell = "sha256-fZPDhe26OsnxDxMDfmADU/KfhGkfCdJrk1v8EXu865g=";
        };
        aarch64-linux = {
          chromium-headless-shell = "sha256-W7Kofh4zKv6xhc16No8lXXXWf5Az75LgH2kclpjmukE=";
        };
      };

      # Playwright downloads Chromium builds linked against a distribution's
      # glibc and libraries, and starts the browser with an environment of its
      # own, so LD_LIBRARY_PATH never reaches it. `autoPatchelfHook` writes the
      # store's interpreter and library paths into the binaries instead, which
      # also avoids the bubblewrap layout: Ubuntu's default
      # `apparmor_restrict_unprivileged_userns` refuses to set one up.
      playwrightBrowsers =
        pkgs:
        let
          archSuffix = if pkgs.stdenv.hostPlatform.isAarch64 then "-arm64" else "";
          # Playwright looks for `<name>-<revision>` under
          # PLAYWRIGHT_BROWSERS_PATH, with hyphens spelled as underscores, and
          # expects the install marker file a completed download leaves behind.
          # The marker goes in by its full path: a glob cannot match a file that
          # does not exist yet, and the builder shell expands unmatched globs to
          # nothing.
          unzipBrowser =
            name: hash:
            let
              browserDirectory = "$out/${builtins.replaceStrings [ "-" ] [ "_" ] name}-${playwrightRevision}";
            in
            ''
              mkdir -p "${browserDirectory}"
              unzip -q ${
                pkgs.fetchurl {
                  url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/${playwrightRevision}/${name}-linux${archSuffix}.zip";
                  inherit hash;
                }
              } -d "${browserDirectory}"
              touch "${browserDirectory}/INSTALLATION_COMPLETE"
            '';
        in
        pkgs.runCommand "playwright-browsers-${playwrightRevision}"
          {
            nativeBuildInputs = [
              pkgs.unzip
              pkgs.autoPatchelfHook
              # Chromium's ELF layout needs a newer patchelf than the hook's
              # default, which nixpkgs' own Playwright browser builds follow.
              pkgs.patchelfUnstable
            ];
            buildInputs = browserLibraries pkgs;
            # Chromium's binaries are already stripped; stripping them again
            # costs minutes and can break symbols Chromium resolves by name.
            dontStrip = true;
          }
          ''
            mkdir -p $out
            ${lib.concatStrings (
              lib.mapAttrsToList unzipBrowser playwrightArchives.${pkgs.stdenv.hostPlatform.system}
            )}
          '';
    in
    {
      devShells = lib.genAttrs systems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_22
              pkgs.pnpm_12
              # Reads rust-toolchain.toml, which pins the Machine daemon's
              # toolchain and its musl targets.
              pkgs.rustup
            ];
          };
        }
        // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          # The headless browser that `pnpm --filter <ws> test:stories` and
          # `pnpm test:e2e` run against, kept out of the default shell because
          # it downloads a Chromium build that the Node and Rust work does not
          # need. See the archive comment above for the one spec and the headed
          # runs that need the full build instead. `rustup` matches the default
          # shell so entering this one instead does not drop the toolchain that
          # `pnpm test:e2e` builds the Machine daemon with. That command still
          # starts its own Postgres through Docker unless `POSTGRES_URL` points
          # at an external database; the shell supplies browsers and toolchains,
          # not that service.
          storybook = pkgs.mkShell {
            packages = [
              pkgs.nodejs_22
              pkgs.pnpm_12
              pkgs.rustup
            ];
            PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsers pkgs;
            # The Dev shell workflow compares this against the revision the
            # installed `playwright` asks for, so a catalog bump cannot leave
            # the archive above stale but runnable.
            LLAME_PLAYWRIGHT_REVISION = playwrightRevision;
          };
        }
      );
    };
}
