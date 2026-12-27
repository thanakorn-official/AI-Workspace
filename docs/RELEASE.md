# Release

## Build the Windows installer

```powershell
pnpm install
pnpm tauri build
```

This writes `src-tauri\target\release\bundle\nsis\AI Workspace_<version>_x64-setup.exe`, an NSIS
installer for the current user. It needs no administrator rights and downloads the WebView2
runtime if it is missing. The version comes from `src-tauri/tauri.conf.json`.

The installer does not include Git. AI Workspace uses Git from PATH and tells the user to install Git
for Windows if it is missing. (NOAH 1 bundled MinGit; AI Workspace 2 does not.)

## Check the build

Run every check in [TESTING.md](TESTING.md), including both end-to-end scripts, against the build
you will ship:

```powershell
pnpm e2e
cargo build -p noah-peers --example two_casts --manifest-path src-tauri/Cargo.toml
pnpm e2e:pcs
pnpm e2e:installer
```

## Release

Raise the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json`, write
`RELEASE_NOTES.md`, and push to `main`. GitHub Actions checks, builds, signs and publishes it
with the steps every NOAH program shares, and NOAH installs and updates it from there. The end-to-end
scripts do not run on GitHub: run them first. The updater signature needs the repository secret
`TAURI_SIGNING_PRIVATE_KEY`; to build an installer locally, set the same variable, or build with
`pnpm tauri build --no-bundle`.

## Uninstalling

The uninstaller keeps the user's data in `%APPDATA%\app.noah.desktop` unless they tick "Delete
the application data" (or pass `/DELETEAPPDATA`). Upgrading keeps it too.

## Before a public release

1. **Code signing.** Sign the installer with a Windows publisher certificate. Do not publish an
   unsigned installer as a public release.
2. **Live check of the CLIs.** Check every CLI's task work, including the scope put-back
   ([PROVIDERS.md](PROVIDERS.md)), with the account owner's agreement, since it uses quota.
3. **Reviews.** Get an external security review ([THREAT_MODEL.md](THREAT_MODEL.md)) and a
   license review of the Rust and npm dependencies.
4. **Third-party notices.** `THIRD_PARTY_NOTICES.txt` lists every Rust crate built into AI Workspace for
   Windows and every npm package in the window, with the license files each ships; the installer
   puts it and `LICENSE.txt` next to `noah.exe`. Run `pnpm notices` after any dependency change
   (`pnpm notices --check` fails when the file is out of date). Eight crates ship no license file
   (their license is named in the list); the license review in item 3 should confirm that is
   enough, and look at the MPL-2.0 crates.
