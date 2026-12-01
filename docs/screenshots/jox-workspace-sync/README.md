# JOX workspace sync: VS Code evidence

The historical captures show the command running in the VS Code Extension Development Host with a disposable local JOX fixture. No Jade database was opened for these three captures.

- [Historical bundle](01-current-bundle-hidden.png): searching the Command Palette does not expose the command because the bundled CLI does not advertise JOX sync.
- [Qualified UI state](02-injected-capability-visible.png): an injected `sync: true` capability exposes the command in a trusted JOX workspace.
- [Progress and result](03-synthetic-sync-result.png): the command shows cancellable progress and a confirmed up-to-date notification after a synthetic broker response.

The injected states validate UI behavior, not the native loader or the packaged integration.

## Connected private VSIX

The installed private VSIX bundled CLI 0.11.3 with the locally qualified Jade 2025 R1 ANSI runtime. It created a real disposable Working database from the saved checkout without any application Source database, then reopened the accepted generation:

- [Review the checkout and Working target](04-git-first-setup-review.png).
- [Watch the native setup run](05-git-first-setup-progress.png).
- [Review the accepted generation before reopening](06-git-first-reopen-review.png).
- [See the completed setup and reopen](07-git-first-reopen-complete.png).

In the same fixture, the packaged CLI applied a checked-out commit from another branch and then a saved, uncommitted JOX edit. It refused an unsupported resource rather than reporting that Working was up to date:

- [Sync a checked-out commit](08-git-first-branch.png).
- [Sync one saved edit on top of the commit](09-git-first-saved-edit.png).
- [Show the reason an unsupported resource was refused](10-git-first-refusal.png).
- [Return to the original commit after removing the unsupported resource](11-git-first-recovered.png). After the previous isolated test broker released Working, a fresh extension host uploaded the restored checkout and confirmed the original commit with zero saved overlays.

These captures are connected release-candidate evidence for issue #136, not proof for the current public CLI pin or a future hosted binary.

A second private VSIX (SHA-256 `bed0ef975a6f491e81d9c73087ef0010f8e5e588694fe47e8837fa55b422a6c5`) bundled the exact local CLI build from `583e763`. The installed package [reviewed and created its own Source-free Working generation](12-exact-candidate-setup.png), then [confirmed the saved commit with no upload](13-exact-candidate-sync.png). This also passed portable VSIX smoke with Node absent from `PATH`. The candidate did not change the public pin at the time.

## Sync availability after changing settings

An installed private VSIX built from extension commit `b082651` (SHA-256 `cfceecdffa8e8cc55700581279422dabac290de3c04928c28feb54b6895d21ea`) used the actual CLI 0.11.3 candidate capability, without a database connection. The Command Palette [offered Sync with the current settings](14-sync-palette-available.png) and [hid Sync after the server mode changed](15-sync-palette-settings-changed.png). Restoring the setting made Sync reappear without reloading VS Code. This verifies the settings-change refresh; it records the historical candidate only.
