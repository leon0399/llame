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
      # hash below; Playwright otherwise reports the browser directory it
      # could not find, which names the revision it wants.
      playwrightRevision = "1193";

      # The archives Playwright downloads, per Linux architecture. Upstream
      # publishes x86_64 as `linux` and aarch64 as `linux-arm64`. Only the
      # headless build is here: every automated browser suite runs headless,
      # and the full build would add half a gigabyte to the shell for headed
      # debugging alone.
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
          # The browser toolchain for `pnpm --filter web test:stories` and
          # `pnpm test:e2e`, kept out of the default shell because it downloads
          # a Chromium build that the Node and Rust work does not need. Both
          # suites run headless, so the headless build is enough. A headed run
          # (`test:e2e:headed`, `test:e2e:ui`) needs the full build, so it
          # still installs browsers outside this shell; the directory here is a
          # read-only store path, and `playwright install` cannot add to it.
          storybook = pkgs.mkShell {
            packages = [
              pkgs.nodejs_22
              pkgs.pnpm_12
            ];
            PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsers pkgs;
          };
        }
      );
    };
}
