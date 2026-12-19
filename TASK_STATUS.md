# JOX editor reorganisation hints (#35, first slice)

- Read-only information diagnostics in visible raw class JOX editors. Compare against the last explicitly checked Working Git revision; show unknown when exact evidence is unavailable. No Class Workspace, native impact prediction or publication changes.
- Use the bot-created draft from the issue-35 agent branch. Verify the exact head, installed VSIX, required CI and Codex review before requesting Darren's independent review.

# Guarded release recovery (#190)

- Exact candidate: the head of `codex/agent/guarded-extension-release-dispatch`. Use this head for CI and Codex review; Darren owns independent approval.
- The release jobs remain main-only and depend on the tested VSIX and ancestry check. Manual runs are build-only unless the operator explicitly selects Publish.
- Focused tests: release boundary, publisher and ancestry suites (13 passed). The new opt-in test failed against the previous workflow before the fix.
- After review and merge, confirm the main commit includes #189, then run Build and release extension on main with Publish checked. Verify the stable v0.23.23 release, its VSIX and SHA256SUMS on GitHub.

# Jade Tools 0.23.10 — direct Working setup capability hotfix

- Fixes released 0.23.9 setup refusing the bundled CLI because it incorrectly required the legacy vendor-seed checkoutInitialization capability for existing Working mode.
- Both setup preview and provider initialization now require initialization, sync and reviewedWorkingSync for existing mode; explicit legacy git-first still requires checkoutInitialization. No CLI bytes or disabled legacy capabilities are changed.
- RED→GREEN tests use the real official CLI 0.11.8 doctor response. Direct setup preview reaches overwrite review before initialization; controlled initialization verifies reviewed identity and consent. Missing direct capability flags remain refusals.
- Actual published 0.23.9 VSIX reproduced doctor checkoutInitialization:false with initialization/sync/reviewedWorkingSync:true and successful native working.location for an owned root-schemas identity-only fixture. No working.initialize request or Jade DB open occurred. Disposable profile, broker and fixture were cleaned.
- Focused direct/legacy regression suite:168 passed, zero failures. Standard0.23.10 VSIX packaging passed (210 files,12.55MB). Current-head CI/review accompany the hotfix. Auto-merge off; owner approval required.
