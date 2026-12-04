# Jade Tools

Jade Tools works with saved JOX files and an installed Jade runtime on Windows. Use a compatible ANSI or Unicode Jade runtime. It uses a bundled native CLI for database operations. The Jade IDE is not required, and the extension does not require a separate Node.js installation. Jade Tools is an independent extension unaffiliated with Jade Software.

## Install

Download the VSIX for the release you want. In VS Code open **Extensions**, choose **Install from VSIX…**, and reload after installation.

| Release | What it contains |
| --- | --- |
| [Stable extension 0.23.20](https://github.com/darrenhull/Jade-VSCode-Extension/releases/tag/v0.23.20) | Bundles [Jade CLI 0.11.15](https://github.com/darrenhull/Jade-CLI/releases/tag/v0.11.15), the CLI pinned on the extension's default branch. This is the stable workflow described below. |
| [GitHub preview 0.23.21-alpha.25](https://github.com/darrenhull/Jade-VSCode-Extension/releases/tag/v0.23.21-alpha.25) | Bundles Jade CLI 0.11.17. Includes the Working-backed Object Explorer, inheritance browsing, and the editor and instance inspection changes in [Preview features](#preview-features). |

This checkout pins the published Jade CLI 0.11.18 in the distribution manifest. The alpha.25 preview restores inline editing and Scratch Pad access and opens Testing using available test metadata.

The CLI updater checks for published stable CLI updates on a best-effort schedule of about five minutes. This is not a five-minute delivery guarantee. The updater opens a Draft dependency pull request for review. A later standalone CLI release reaches the extension through a reviewed dependency update and a new extension release.

## Set up an existing Working database

1. Open a local Git checkout with saved `.jox` files and run **Jade: Set Up Project**. Select a connection profile if prompted. Jade Tools remembers the choice for the workspace.
2. Review the configured Jade installation, INI file, and existing local **Working** database. Confirm only when you intend to reconcile the database with the saved checkout, because setup can overwrite unexported changes in Working.
3. Check **Output → Jade Project Setup** for progress and the result. Then open Object Explorer or discover tests when you need those saved-source views.

Existing Working setup reads the selected saved files on disk, including saved uncommitted edits. It updates the configured Working database in place without creating another database, taking a backup, or extracting source. With the bundled CLI, it captures the saved checkout without preparing the whole semantic source catalogue. The qualified ANSI route applies supported class, method, and property changes. A refused change or incomplete native load is reported as a failure.

The extension detects `schemas/` and `sources/schemas/`. Set `schemaPath` in `jade.json`, or choose the source root in setup, for another supported checkout layout:

```json
{
  "sourceFormat": "jox",
  "schemaPath": "src/jade/schemas"
}
```

`schemaPath` is relative to the Git repository root. The folder must stay inside the checkout and its final component must be `schemas`. Setup preserves the project file and validates the saved JOX and database paths. For a separate Source database, explicitly select `workingMode: "source-backed"` and use **Create Working copy and extract sources** with a configuration and CLI that advertise extraction. Source remains separate and is not published by setup or local testing. Standalone builds support the qualified source and runtime operations described below. General structural editing and Source publication are not qualified. The current stable bundle's legacy `workingMode: "git-first"` vendor-seed route is unavailable. Provision an existing compatible Working database for the default checkout route.

### Setup diagnostics

Read the stage and cause in **Jade Project Setup** when setup fails. Setup may also report skipped source projections as warnings. Those warnings relate to the editor's source views. Native setup uses the original saved JOX bytes and reports its own failures.

[Standalone Jade CLI 0.11.16](https://github.com/darrenhull/Jade-CLI/releases/tag/v0.11.16) adds the underlying JadeGit deployment-planning error and retains the affected JOX path when available. Stable extension 0.23.20 still bundles 0.11.15, so it may show a shorter planning error. See [Jade CLI issue #191](https://github.com/darrenhull/Jade-CLI/issues/191) and [the merged fix](https://github.com/darrenhull/Jade-CLI/pull/192).

## Edit, sync, and test

- **Object Explorer** and **Class Workspace** in stable browse saved JOX schemas, classes, and members. Selecting an editable method opens its source in a normal VS Code editor. A method projection maps edits back to the original `.jox` file. Raw JOX highlights XML and embedded Jade within `JadeMethod` source elements, including CDATA.
- **Jade: Sync Workspace to Working** appears for a trusted JOX project when the bundled CLI advertises the capability. Save dirty JOX files before syncing. The CLI compares the saved checkout with the loaded baseline and applies supported changes to Working. Source publication, Git commits, and tests are separate actions.
- **Jade: Run Local Tests**, **Ctrl+F5**, and the **Testing** view save test inputs and compile the required changes before running native tests. An unchanged run still executes tests. Native JOX tests are qualified on matching ANSI and Unicode runtimes. Availability depends on the operation and runtime.
- **Jade: New Scratch Pad** creates a Scratch Pad. **Jade: Run Scratch Pad (Working)** requires a qualified native runtime and executes in Working. A committed transaction can change its data. Debugging is experimental. **F5** or **Jade: Debug Current Method (Experimental)** requires a matching native debugger and ABI profile. Save raw JOX before debugging. Breakpoints and stack locations map back to the source editor.

`jadeNative.sourcePreparationTimeoutSeconds` defaults to 900 seconds. An explicit native/project `timeoutMilliseconds` takes precedence. Tests have a separate `jadeNative.testTimeoutSeconds` setting. A compatible installed ANSI or Unicode Jade runtime is required for connected operations. The native CLI detects the runtime character mode and rejects an explicit mismatch. JOX mode does not automatically convert existing CLS sources.

## Database Objects

**Jade: Connect Database Objects** opens a read-only inspection connection to the selected Source or Working database. **Jade: Browse Database Classes** searches deployed classes. Database Objects uses native object identities. Confirm the target before inspecting an object because the same ID can refer to different objects in Source and Working.

## Preview features

The [alpha.25 GitHub preview](https://github.com/darrenhull/Jade-VSCode-Extension/releases/tag/v0.23.21-alpha.25) also includes the [alpha.23 Working hierarchy changes](https://github.com/darrenhull/Jade-VSCode-Extension/releases/tag/v0.23.21-alpha.23):

- **Object Explorer** uses the read-only Working connection from Database Objects after an explicit connect. It loads schema and class pages on demand, searches within the selected schema, and opens the saved JOX declaration when present. Expanding a class reads its saved member declarations or shows deployed metadata if the file is missing.
- **Class Workspace** follows the superclass chain to `RootSchema::Object`. Saved files supply source. Ancestors available only in Working contribute read-only metadata. Saving an ancestor refreshes its source preview while reusing native metadata for the current Working snapshot.
- **Class Workspace** edits saved JOX methods inline. For inherited methods, **Save file** and **Open Original Source** target the declaring class's JOX. **Edit with Copilot** opens a prompt and review panel in the same view. Suggestions depend on Copilot availability and sign-in. Class Workspace fills the available editor width and keeps the member picker available in narrow groups.
- Select a Jade test in VS Code **Testing** to open its **Test Workspace** with the selected method and its current session result. Use **Run Test** to run that method and **Open Original Source** to jump to its declaration. If a failed row opens VS Code's failure Peek, use its **Open Test Workspace** action.
- For a linked stock Working database, **Jade Tools → Apply Working Changes** reviews the saved checkout changes and applies the delta to Working. If a test or Scratch Pad run finds eligible unapplied changes, **Apply Working Changes & Run** reviews the same changes and continues the original run after applying them.
- Open **Working Changes** beside Object Explorer and choose **Check Saved Changes** to see the reviewed paths. The view shows recovery status and exact revisions when supported by the CLI. A file opens a diff when Working has a verified baseline in the local Git checkout.
- **Database Objects** checks the selected instance's saved class path without starting whole-checkout source preparation. **Open class source** opens the corresponding saved file. For a class shown under a different schema, Object Explorer checks its exact declaring schema. When source is unavailable, the UI reports the paths it checked.

See [native class search and paging tracking](https://github.com/darrenhull/Jade-VSCode-Extension/issues/15). Jade Tools is independent of Jade Software.
