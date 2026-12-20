# Purple Pickaxe — Windows packaging

Per-user installer for the Purple Pickaxe Twitch/Kick drop CLI. It bundles a
checksum-verified Node.js 24.14.0 runtime, the CLI, and the `ws` dependency, so
end users do not need Node installed. Install location is
`%LOCALAPPDATA%\Programs\Purple Pickaxe`; no UAC/elevation.

## Install / run

1. Download `PurplePickaxe-Setup-1.12.0.exe` and the matching `SHA256SUMS.txt`.
2. Verify: `Get-FileHash .\PurplePickaxe-Setup-1.12.0.exe -Algorithm SHA256`
   and compare with the SHA256 line in `SHA256SUMS.txt`.
3. Run the installer. The build is unsigned, so SmartScreen may show "More
   info / Run anyway" on first download.
4. Start Menu → Purple Pickaxe. Desktop shortcut is optional.

The console launcher (`purple-pickaxe.exe`) sets `PURPLE_PICKAXE_DATA_DIR=%APPDATA%\PurplePickaxe`, so auth
tokens, progress, device IDs, and logs live outside the install directory and
survive uninstall. Uninstall removes only the program files.

## First run

```bat
purple-pickaxe.exe --login
purple-pickaxe.exe --twitch --game rust
```

`--login` uses the browser flow and writes the Twitch token to
`%APPDATA%\PurplePickaxe\token`. For Kick, use `--kick --kick-login` or copy a
session token with `--kick-token`. The CLI never prints tokens.

## Build

The launcher is a small Go console executable that runs the bundled `node.exe index.js` with inherited stdio and exits with the app's code. Build requires Go (the build host must have it).

From the repo root:

```powershell
pwsh -File packaging/build.ps1 -Clean
```

Requires Inno Setup 6 (`iscc` on PATH or under
`%LOCALAPPDATA%\Programs\Inno Setup 6`), Go, Python 3 with Pillow, and Node/npm
for `npm ci`. The build downloads the pinned Node.js win-x64 zip and verifies its
SHA256 before use. Outputs are `packaging/dist\PurplePickaxe-Setup-1.12.0.exe`
and `SHA256SUMS.txt`.

## Selftest / matrix

`purple-pickaxe.exe --selftest` verifies the bundled Node runtime and the CLI
version, then exits 0. The install/upgrade/uninstall matrix and clean-VM gate
are Windows-only and are **not run** here; the static validator is a plumbing
check, not proof of a compiled installer or a clean-VM install.

## Validation status

- Static checks: `packaging/validate.ps1`.
- Clean-VM install/upgrade/uninstall matrix: **not run**.
- Windows runtime smoke: **not run** on this Linux build host.
- Build host: Linux; Inno/ISCC is a stub in local plumbing tests, so a stub
  build proves wiring, not a compiled installer.

This is an unsigned, per-user build. The repo contains a dashboard image
(`docs/pp.png`) and probe scripts; the PII/ISI review found no emails, live
tokens, cookies, absolute user paths, or third-party personal data. Probe
tokens are read from gitignored `.purple-pickaxe/` at runtime; the committed
Twitch/Kick client IDs and public channel IDs are public API identifiers, not
credentials.

## Notes

- `packaging/project.json` is the build config (version, Node pin, data dir,
  signing flag).
- `packaging/installer.iss` is per-user; `PrivilegesRequired=lowest`; no HKLM,
  no Program Files, no `PrivilegesRequiredOverridesAllowed=no`.
- If you need a signed build, set `signing` and add a sign step in `release.yml`
  before publishing; this tree does not ship a placeholder signer.