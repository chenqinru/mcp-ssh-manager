# Releasing SSH Manager

The npm engine remains compatible with Node 18+. Build the interface and desktop
applications with **Node 24**: Electron 44's build tools require Node 22.12 or newer.
The desktop release workflow builds macOS arm64/x64, Windows x64/arm64 (one NSIS
installer), and Linux x64 (AppImage and deb). Linux desktop support must pass its
first complete CI rehearsal before it is announced as available.

Before signing, the packaging hook removes unused `node-pty` prebuilds and
debug files, while keeping the target's terminal binaries and runtime helpers.
The app archive has a single file allowlist so previous builds are not bundled
when the output directory changes. Electron still provides its own browser
runtime; users who prefer a smaller install can run `ssh-manager control` and
use the same management page in their browser.

Linux CI installs the generated `.deb` and smoke-tests the installed application
as an unprivileged user under Xvfb. Its post-install configures the application’s
AppArmor profile and Chromium sandbox permissions. AppImage startup is a
separate check: on systems with restricted user namespaces, including Ubuntu
24.04+, use the `.deb` candidate first. See the [AppImage sandboxing
requirements](https://docs.appimage.org/user-guide/troubleshooting/electron-sandboxing.html).
A launch with `--no-sandbox` or weakened global kernel policy is not a passing
release check.

## Releases on the fork

This fork publishes desktop builds to
[chenqinru/mcp-ssh-manager Releases](https://github.com/chenqinru/mcp-ssh-manager/releases).
The workflow builds macOS for Apple silicon and Intel, Windows for x64 and arm64,
and Linux for x64. The npm package, Homebrew tap and MCP Registry listing belong
to the upstream project.

For the first release, push the workflow to the fork's default branch and enable
GitHub Actions on the fork. Enable Issues and private vulnerability reporting
so the support links in the app work.

1. Keep the root and desktop package manifests and lockfiles, plus both version
   fields in `server.json`, in sync. `node scripts/release-version.mjs` checks them.
   The first fork version is `4.4.7-tssh.1`, with the exact tag `v4.4.7-tssh.1`.
   Fork-specific tags keep the upstream `v4.4.7` tag available for comparison.
2. On GitHub Actions, run **Release desktop apps** against the branch with
   `publish: false`. This produces downloadable CI artifacts for all three
   platforms. Verify installation, import, approvals, terminals and transfers.
3. Run the workflow with the exact version tag and `publish: true`. All three
   platform builds must pass before the publish job verifies file size and
   SHA-256, uploads artifacts to a draft, and publishes it. The workflow can
   create that draft. A published tag and its installers are immutable in this
   workflow.
4. In the packaged desktop, verify that *Options → Updates* finds a newer release
   from this fork. A stable build checks stable releases. A preview build also
   checks prereleases such as `4.4.7-tssh.1`. Test downloading and restarting as
   separate actions, using a disposable installation.

Smoke tests launch the packaged applications with temporary data. On Linux the
workflow installs the generated Debian package before running the smoke test,
so the Chromium sandbox and AppArmor setup are part of the check.

## macOS without Developer ID

The workflow can build and publish macOS artifacts without Apple credentials.
It uses an ad hoc signature, which is a local integrity signature without a
verified publisher identity, and skips notarization and stapling. macOS can
block the downloaded app on first launch. If you trust this release and its
checksum matches, follow macOS's **System Settings → Privacy & Security**
prompt for that specific application. An organization-managed Mac may restrict
this choice.

Download a `.dmg` for the correct architecture and install the app manually.
Both `ssh-manager app` and the browser control plane point to Releases for a fresh
macOS installation. To verify the download, compare the output of
`shasum -a 256 <file.dmg>` with its entry in `release-manifest-darwin.json`.

Build locally without Apple credentials:

```sh
npm ci
npm ci --prefix ui
npm ci --prefix desktop/electron
npm --prefix desktop/electron run build:mac -- --publish never -c.mac.identity=- -c.mac.notarize=false -c.dmg.sign=false
```

## Desktop update downloads

The updater downloads the published manifest and the selected installer over
HTTPS. It verifies the exact byte size and SHA-256 before preparing an install.
Both values come from this fork's GitHub release, so this verifies the download
against what the repository published. It does not provide an independent
publisher signature.

- **macOS** uses the ZIP for the running architecture. Copy the app from the
  mounted DMG to a writable location before updating.
- **Windows** runs the NSIS installer in the current installation directory.
- **Linux** replaces a writable AppImage at its current path. For a Debian
  package, download the new `.deb` from Releases and run
  `sudo apt install ./<downloaded-file>.deb`.

Clicking **Restart to update** shuts down the control plane and closes
SSH sessions before the external helper replaces the application. Pending
approval requests are denied when the control plane stops.
The helper writes its result to `desktop-update.log` in Electron's user data
directory.

## Optional signing

For macOS, configure all of `MAC_CERT_P12`, `MAC_CERT_PASSWORD`,
`APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` to build with a
Developer ID and notarization. The workflow checks the application and the
disk images before finalizing the release. Keep credentials in repository
secrets.

For Windows, the workflow accepts either a certificate through `WIN_CSC_LINK`
and `WIN_CSC_KEY_PASSWORD`, or Azure Artifact Signing credentials. It verifies
the signatures when configured. Without credentials it can publish unsigned
Windows artifacts, which can trigger Windows SmartScreen.

## Data belongs outside the application

The shared groups file is `${SSH_MANAGER_HOME:-~/.ssh-manager}/groups.json`;
`SSH_GROUPS_FILE` overrides it. Reads fall back to a legacy `.server-groups.json`
next to an installed engine only when the shared file does not exist. The first
successful edit writes the shared file atomically and keeps the legacy file
unchanged. Starting the application or listing groups creates nothing.

MCP and desktop processes refresh this shared file before group operations.
They report persistence errors instead of claiming an unsaved edit succeeded.
For an old npm installation, back up package-local state **before replacing the
package**; an installer cannot recover a legacy file npm has already deleted.
See [MIGRATION.md](MIGRATION.md).

## Mac App Store

The release channel is GitHub Releases.
A Mac App Store build would require a separate sandbox design for arbitrary local
file browsing, external tools such as rsync, host-key discovery and the local
control-plane service. It is outside the current release scope.
