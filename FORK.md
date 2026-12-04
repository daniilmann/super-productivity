# Fork notes

This repository is a personal fork of Super Productivity. It ships as a separate app
("SP Telos") and stays as close to upstream as possible.

## Upstream base

- `fork/upstream-base` is the only source of the pinned upstream release:
  - `tag=` — the upstream tag;
  - `commit=` — the full SHA of the commit that tag points to.
- The file changes only together with merging that upstream tag into the fork.
- Upstream branches and tags are never pushed to this repository.

## Releases

- Release tag: `vM.m.p-fork.N`, where `M.m.p` is the upstream version from `fork/upstream-base`
  and `N` starts at 1 for every upstream version. Leading zeros are not allowed.
- The version is never committed. At release build time it is substituted in the build
  working copy only.
- Android `versionCode` = `M*10^7 + m*10^5 + p*10^3 + N` (`m <= 99`, `p <= 99`, `1 <= N <= 999`).
  The formula only ever changes upwards.
- After the owner approves a fast release and the candidate commit passes the branch Fast gate,
  create an annotated tag on the accepted `main` commit. Set `M`, `m`, `p`, and `N` to the
  release version and `SHA` to that commit:

  ```bash
  printf '%s\n' 'Release-Mode: fast' |
    git tag --annotate --no-sign --cleanup=verbatim --file - "v${M}.${m}.${p}-fork.${N}" "$SHA"
  ```

  The annotation must be exactly `Release-Mode: fast` followed by one newline. Push the tag
  through the publication hook. The workflow checks the raw tag object, the event commit, and
  reachability from `main`. Other valid tags take the full route. The first tag with the save
  confirmation API, `v20.0.0-fork.5`, always requires the Full gate on its commit, including
  when the annotation requests a fast release.

- The fast release runs the fork Angular and Electron tests and keeps the other Fast gate jobs.
  Its release notes are exactly: «Быстрый выпуск. Не прогонялись: unit upstream, e2e Chromium upstream, e2e подтверждения сохранения, инструментальные тесты Android».
  When SuperSync applies, insert `e2e SuperSync upstream` before `инструментальные тесты Android`.
  Run the applicable skipped checks on the same tag before the next release. Ordinary
  releases use empty notes.
- SuperSync applies if `fork/upstream-base` or the sync client paths (`src/app/imex/sync`,
  `src/app/op-log`, `packages/shared-schema`, `packages/sync-core`, `packages/sync-providers`)
  differ from the preceding published fork release by version. If the workflow cannot
  determine or compare that release, it logs the reason and includes SuperSync in the notes.

## App identity

Set at build time, never committed to upstream files:

| Platform                                          | Value                          |
| ------------------------------------------------- | ------------------------------ |
| macOS `appId` and `mac.appId`                     | `io.github.daniilmann.sptelos` |
| Display name (`productName`)                      | `SP Telos`                     |
| Packaged `name` (data folder)                     | `superProductivityTelos`       |
| Android `applicationId`, shortcut `targetPackage` | `io.github.daniilmann.sptelos` |

## Changes to upstream files

Every change to an upstream file is listed here with its kind and its check.
Kinds: permanent (committed), build-time substitution (not committed), removal.

| #   | Change                                                                                                                                                                                                                           | Upstream files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Kind                    | Check                                                                                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Upstream workflows                                                                                                                                                                                                               | `.github/workflows/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | removal                 | gate guard: only the workflows listed below exist. Upstream tool tests that read removed workflows are skipped in the upstream lint chain: `fork/run-upstream-lint.mjs`                                                                                                                                             |
| 2   | `LAUNCH_MODE=2`                                                                                                                                                                                                                  | `android/app/app_config.properties`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `fork/android-files.test.mjs`                                                                                                                                                                                                                                                                                       |
| 3   | `version`                                                                                                                                                                                                                        | `package.json`, `packages/plugin-api/package.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | build-time substitution | `fork/apply-identity.mjs`; release artifacts                                                                                                                                                                                                                                                                        |
| 4   | `applicationId`, `versionCode`, `versionName`; `targetPackage` of the three shortcuts                                                                                                                                            | `android/app/build.gradle`; `android/app/src/main/res/xml/shortcuts.xml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | build-time substitution | `fork/apply-identity.mjs --check` in the gate; APK manifest check                                                                                                                                                                                                                                                   |
| 5   | `appId`, `mac.appId`, `productName`, `extraMetadata.name`, ad-hoc signature                                                                                                                                                      | none (overlay `fork/electron-builder.fork.yaml`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | build-time substitution | DMG artifact check                                                                                                                                                                                                                                                                                                  |
| 6   | No app data in Google cloud backup: every storage domain excluded as a whole                                                                                                                                                     | `android/app/src/main/res/xml/backup_rules.xml` (Android 7–11), `android/app/src/main/res/xml/data_extraction_rules.xml` (`cloud-backup`, Android 12+)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | permanent               | `fork/android-files.test.mjs`; APK check `fork/check-apk-backup.mjs`                                                                                                                                                                                                                                                |
| 7   | Disable upstream release checks for every setting and entry point                                                                                                                                                                | `src/app/core/update-check/is-update-check-possible.util.ts`; `src/app/core/update-check/update-check.service.ts`; `src/app/core/update-check/update-check.service.spec.ts` (removed superseded test)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | permanent; removal      | `src/app/core/update-check/update-check.service.fork.spec.ts`; `src/app/pages/config-page/config-page.component.fork.spec.ts`; packaged app check                                                                                                                                                                   |
| 8   | Hide Remove for the protected product plugin ID                                                                                                                                                                                  | `src/app/plugins/ui/plugin-management/plugin-management.component.ts`; `src/app/plugins/ui/plugin-management/plugin-management.component.html`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `src/app/plugins/ui/plugin-management/plugin-management.component.fork.spec.ts`                                                                                                                                                                                                                                     |
| 9   | Remove task-writing URL actions (`create-task`, `complete-task`, `task-toggle-start`); preserve UI actions and OAuth                                                                                                             | `src/app/features/tasks/util/parse-app-uri-task-action.ts`; `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.ts`; `src/app/core/app-url-open-router.ts`; `electron/protocol-handler.ts`; `android/app/src/main/AndroidManifest.xml`; `src/app/features/tasks/util/parse-app-uri-task-action.spec.ts` and `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.spec.ts` (removed superseded tests); `src/app/core/app-url-open-router.spec.ts` and `electron/protocol-handler.test.cjs` (superseded test blocks removed); `tools/verify-android-url-hosts.test.js` (superseded test block replaced)                                                                                                                                          | permanent; removal      | `src/app/features/tasks/util/parse-app-uri-task-action.fork.spec.ts`; `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.fork.spec.ts`; `src/app/core/app-url-open-router.fork.spec.ts`; `electron/protocol-handler.fork.test.cjs`; `tools/verify-android-url-hosts.test.js`; packaged app checks |
| 10  | Confirm acknowledged plugin data for the current client and exact value bytes, tracking pending commits by operation and binding iframe replies to the requesting document                                                       | `src/app/op-log/persistence/operation-log-store.service.ts`; `src/app/op-log/persistence/acknowledge-operations.util.ts`; `src/app/op-log/sync/operation-log-download.service.ts`; `src/app/core/util/client-id.service.ts`; `packages/plugin-api/src/types.ts`; `src/app/plugins/plugin-api.ts`; `src/app/plugins/plugin-bridge.service.ts`; `src/app/plugins/plugin-user-persistence.service.ts`; `src/app/plugins/util/plugin-data-codec.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts`; `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.integration.spec.ts` | permanent               | `operation-log-store.save-confirmation.fork.spec.ts`; `save-state.service.fork.spec.ts`; `plugin-iframe.save-confirmation.fork.spec.ts`; per-device clock correction in SyncFuzz; `supersync-save-confirmation.fork.spec.ts`                                                                                        |
| 11  | Revoke the trusted assistant window when the app quits                                                                                                                                                                           | `electron/start-app.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | permanent               | `electron/assistant-exchange.fork.test.cjs`; `e2e/electron/assistant-exchange.fork.spec.ts`                                                                                                                                                                                                                         |
| 12  | Bind the assistant loader to the desktop window and expose a request to open it                                                                                                                                                  | `electron/start-app.ts`; `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `e2e/electron/assistant-plugin-loader.cjs`                                                                                                                                                                                                                                                                          |
| 13  | Request the desktop assistant from the Plugin API with an optional key-result reference                                                                                                                                          | `packages/plugin-api/src/types.ts`; `src/app/core/window-ea.d.ts`; `src/app/plugins/plugin-api.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | permanent               | `e2e/electron/assistant-plugin-loader.cjs`                                                                                                                                                                                                                                                                          |
| 14  | Store assistant attempt markers and publish committed pairs through the local replay frontier                                                                                                                                    | `src/app/op-log/persistence/operation-log-store.service.ts`; `src/app/op-log/persistence/operation-log-store-rows.ts`; `src/app/op-log/persistence/tab-seq-frontier.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | permanent               | `npm run checkFile`; app type check                                                                                                                                                                                                                                                                                 |
| 15  | Connect the protected KR host to the ordinary desktop main frame                                                                                                                                                                 | `electron/start-app.ts`; `electron/preload.ts`; `src/app/app.component.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | permanent               | `npm run checkFile`; Electron and Angular type checks                                                                                                                                                                                                                                                               |
| 16  | Reject bare imports matching base exclusions, with a single exception for `require('uuidv7')` when both the resolved and canonical paths match the fork FileSet entry `node_modules/uuidv7/dist/index.cjs` in the extracted ASAR | `tools/verify-electron-requires.js`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | signed macOS ASAR and fixture ASARs covering missing, host-only, alternate and symlinked entries, a resolvable `uuidv7` subpath, another resolvable excluded package, and relative imports                                                                                                                          |
| 17  | Observe the applied cursor in the Angular SuperSync storage binding for protected KR readback                                                                                                                                    | `src/app/op-log/sync-providers/super-sync/super-sync.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | permanent               | cursor reset and advance during the host's local recheck                                                                                                                                                                                                                                                            |
| 18  | Offer the original SP Telos ZIP from the ordinary desktop upload to the pin verifier in Main                                                                                                                                     | `src/app/plugins/plugin.service.ts`; `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | permanent               | exact ZIP, cancelled selection and invalid replacement through desktop IPC                                                                                                                                                                                                                                          |
| 19  | Mount isolated KR blocks alongside Telos manual rows and revoke them on source or admission changes                                                                                                                              | `packages/plugin-api/src/types.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `src/app/plugins/plugin-data-reader.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts`; `src/app/core/util/client-id.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | permanent               | desktop display, local source revocation and strict type checks                                                                                                                                                                                                                                                     |
| 20  | Keep the private KR capture binding out of the generic Electron listener                                                                                                                                                         | `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | permanent               | main-frame IPC and fork type checks                                                                                                                                                                                                                                                                                 |
| 21  | Keep web sync settings bound to an exclusively owned local area and confirm SuperSync credentials before admitting exchange                                                                                                      | `src/main.ts`; `src/app/imex/sync/sync-config.service.ts`; `src/app/imex/sync/dialog-sync-cfg/dialog-sync-cfg.component.ts`; `src/app/imex/sync/super-sync-connect/super-sync-connect.service.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `src/app/imex/sync/journal-profile-admission.fork.spec.ts`; `e2e/tests/sync/supersync-profile-binding.fork.spec.ts`                                                                                                                                                                                                 |
| 22  | Declare the optional journal profile V1 contract in `packages/plugin-api/src/journal-profile.ts`                                                                                                                                 | `packages/plugin-api/src/types.ts`; `packages/plugin-api/src/index.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | permanent               | Plugin API typecheck and local package declarations                                                                                                                                                                                                                                                                 |
| 23  | Stage verified web settings and preserve ordinary provider configuration                                                                                                                                                         | `src/app/imex/sync/sync-config.service.ts`; `src/app/op-log/sync-providers/{credential-store,provider-manager}.service.ts`; `packages/sync-providers/src/super-sync/super-sync.ts`; `src/assets/i18n/en.json`; generated `src/app/t.const.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | permanent               | `src/app/imex/sync/web-journal-settings.service.fork.spec.ts`                                                                                                                                                                                                                                                       |
| 24  | Bind journal capture to the durable append of its NgRx action and settle old-area reservations before a web profile transition                                                                                                   | `src/app/op-log/capture/operation-log.effects.ts`; `src/app/plugins/plugin-user-persistence.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | permanent               | `journal-profile-storage.fork.spec.ts`; `journal-profile-adapter.fork.spec.ts`; `web-journal-append-reservations.fork.spec.ts`                                                                                                                                                                                      |
| 25  | Acquire the singleton lock in the effective Electron profile and confirm the packaged renderer's persistent session at the entry file or its Angular hash route directory                                                        | `electron/main.ts`; `electron/start-app.ts`; `electron/user-data-dir.ts`; `electron/main-window.ts`; `electron/preload.ts`; `electron/electronAPI.d.ts`; `electron/shared-with-frontend/ipc-events.const.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | permanent               | `electron/journal-profile-binding.test.cjs`; `electron/user-data-dir.test.cjs`; packaged app launch check                                                                                                                                                                                                           |
| 26  | Hide the main window on macOS window close and retain the profile until explicit Quit                                                                                                                                            | `electron/main-window.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | permanent               | packaged app close and reopen check                                                                                                                                                                                                                                                                                 |
| 27  | Register each live Telos editor document and forward its journal context separately from the existing plugin message                                                                                                             | `src/app/plugins/{plugin-api,plugin-bridge.service,plugin-runner}.ts`; `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/plugins/util/plugin-iframe.util.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | permanent               | `journal-plugin-runtime.fork.spec.ts`; `journal-plugin-legacy.fork.spec.ts`                                                                                                                                                                                                                                         |
| 28  | Load web profile settings outside the initial bundle and keep the settings save provider available to the sync form                                                                                                              | `src/main.ts`; `src/app/imex/sync/sync-config.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | permanent               | production and productionWeb bundle budgets; `web-journal-settings.setup.fork.spec.ts`                                                                                                                                                                                                                              |
| 29  | Restore one optimistic journal entry after a proven aborted append                                                                                                                                                               | `src/app/plugins/store/plugin-user-data.reducer.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `journal-profile-adapter.fork.spec.ts`                                                                                                                                                                                                                                                                              |
| 30  | Load the desktop journal profile after packaged Electron confirms ownership and keep draft access available during an ordinary sync pause                                                                                        | `src/main.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | permanent               | `journal-paused-drafts.fork.spec.ts`; production and productionWeb bundle budgets                                                                                                                                                                                                                                   |
| 31  | Retire queued work at the journal profile pause, settle active exchange and appends before replacement, and recheck the same profile when the connection returns                                                                 | `src/app/imex/sync/{background-exit-sync,encryption-password-change,super-sync-devices,super-sync-restore,sync-wrapper}.service.ts`; `src/app/imex/sync/sync.effects.ts`; `src/app/op-log/backup/backup.service.ts`; `src/app/op-log/core/types/sync-results.types.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts`; `src/app/op-log/sync/{immediate-upload,operation-log-download,operation-log-upload,sync-cycle-guard,ws-triggered-download}.service.ts`                                                                                                                                                                                                                                                                                                     | permanent               | `web-journal-ordinary-exchange.fork.spec.ts`; sync and backup specs                                                                                                                                                                                                                                                 |
| 32  | Resume the saved SuperSync connection from Sync Settings after the owner has checked the backup and local data, then wait for the first confirmed sync before accepting journal entries                                          | `src/app/imex/sync/dialog-sync-cfg/dialog-sync-cfg.component.{ts,html}`; `src/app/imex/sync/sync-config.service.ts`; `src/assets/i18n/en.json`; generated `src/app/t.const.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `journal-profile-review.fork.spec.ts`; `dialog-sync-cfg.component.spec.ts`                                                                                                                                                                                                                                          |
| 33  | Share initialization between startup and the plugin route in `PluginService`, which owns discovery and activation, so a second discovery cannot replace the instance held by an open journal iframe                              | `src/app/plugins/plugin.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `plugin-initialization.fork.spec.ts`                                                                                                                                                                                                                                                                                |
| 34  | Restore journal service state for each simulated device; verify ordinary WebDAV sync after saving settings in an unbound profile without reading the SuperSync cursor; supply dialog state for WebDAV and LocalFile fixtures     | `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `journal-device-state.fork.spec.ts`; `web-journal-settings.service.fork.spec.ts`; `web-journal-ordinary-exchange.fork.spec.ts`                                                                                                                                                                                      |
| 35 | Preserve assistant setup admission to the stock Electron profile during journal startup | `electron/main.ts`; `electron/start-app.ts` | permanent | `electron/assistant-startup-profile.fork.test.cjs` |
| 36 | Wait for web startup before enabling the advanced controls in the idle-time browser fixture | `e2e/tests/settings/idle-min-time-9349.spec.ts` | permanent test | Chromium validation of the minimum value and persistence after reload |
| 37 | Admit pre-v13 startup restore under the operation-log lock and recheck after saving the recovery point. A refusal renews capture admission; a committed import preserves deferred reducer and archive changes. | `src/app/core/startup/startup.service.ts`; `src/app/core/startup/startup.service.spec.ts`; `src/app/imex/sync/web-journal-profile.ts`; `src/app/imex/local-backup/local-backup.service.ts`; `src/app/op-log/backup/backup.service.ts`; `src/app/op-log/backup/startup-backup-import.ts`; `src/app/op-log/backup/empty-startup-journal.ts`; `src/app/op-log/backup/legacy-startup-import.fork.spec.ts`; `src/app/imex/sync/web-journal-profile-legacy.fork.spec.ts` | permanent | `startup.service.spec.ts`; `legacy-sup-db-recovery-7345.spec.ts` |

## Assistant measurement decisions

The Electron assistant can reject or defer an offered measurement through the protected
journal. Reopening the assistant from the key result restores eligible proposals with
selection cleared. Recording a deferred measurement requires a new package confirmation
linked to that decision. The fork uses the existing desktop host and journal format.

## Upstream change budget

In the fast gate, each changed upstream file may add at most this many lines against the pinned upstream base; deleted lines do not count, and new fork files are not counted. Binary changes to upstream files and replacements with symbolic links cannot be measured by this budget and fail the gate. Edit the number below to change the budget; the gate reads it from here. Raising the budget requires the repository owner's approval.

The heading must start at the beginning of a line, followed by a paragraph and exactly one fenced `json` block. Only ordinary text paragraphs may follow the block. The block must contain an object with the sole key `maxAddedLinesPerFile`, whose value is an integer ≥ 0. HTML comments in this policy section or a repeated key fail the gate. A change to the number in a branch produces a gate warning.

```json
{ "maxAddedLinesPerFile": 20 }
```

## Reworked upstream files

These upstream files are reworked under the fork's design rules; each listed file is exempt from the line budget and is linted as a whole by the fork lint (`eslint.fork.config.js`) from then on. The task that reworks a file adds its entry. When a listed file is renamed upstream during a move to a new upstream tag, its path is updated in the same task. An entry is removed only with the repository owner’s confirmation or when the file is removed from upstream during a move to a new upstream tag.

The heading must start at the beginning of a line, followed by a paragraph and exactly one fenced `json` block. Only ordinary text paragraphs may follow the block. The block must contain an array of unique paths to existing `*.ts`, `*.tsx`, `*.js`, or `*.mjs` files. HTML comments in this policy section, duplicate paths, other file types, and missing files fail the gate. A change to the list in a branch produces a gate warning.

```json
["src/app/op-log/backup/backup.service.ts"]
```

The fast gate lints new and renamed `*.ts`, `*.tsx`, `*.js`, and `*.mjs` files since the pinned base, together with the reworked list, using `eslint.fork.config.js` (typed rules, complexity 30, 400 code lines per file, inline disables ignored). Every listed file must appear in the ESLint report; a file hidden by upstream ignores fails the gate.

The fast gate also requires `packages/shared-schema`, `packages/sync-core`, and `packages/super-sync-server` to exist and match the pinned upstream base.

## Workflows kept in `.github/workflows/`

- `fork-gate.yml` — Fast gate on every push and manual run. A manual run from a branch with
  `build: true` and a valid `tag` input builds artifacts with a debug-signed APK. A manual run
  from a tag takes the full route and rejects `build: true`.
- Signing and publication require a new tag push whose payload matches the raw tag object.
  Builds use the checked commit. The APK checks and artifact upload use the same selected
  file, and the publisher verifies its SHA-256 after downloading it.
- Publication requires a successful Release listing with no entry for the tag, including
  drafts. It checks the raw remote tag object before creating the draft, verifies the four
  exact asset names and sizes on that draft, and checks the tag again before publishing by
  the draft's ID.
- `LICENSE` ships in every artifact without changing upstream files: in the DMG app as
  `Contents/Resources/LICENSE` (`extraResources` in the overlay), in the APK as `assets/public/LICENSE`
  (copied into the web build before Capacitor sync), and in the web build zip. The build checks each copy.
- Electron Main loads `fflate` to read assistant plugin assets. The fork overlay includes the installed,
  lockfile-pinned package's `package.json`, MIT `LICENSE`, and Node CommonJS entry `lib/node.cjs`
  in `app.asar`. The FileSet keeps the `fflate/` prefix to distinguish the dependency's license
  from the fork's `extraResources` entry.
- Electron Main uses `uuidv7` for assistant journal operation IDs. The upstream dependency
  matcher excludes the package. A fork FileSet adds only the lockfile-pinned `uuidv7@1.2.1`
  manifest, Apache-2.0 `LICENSE`, and CommonJS entry `dist/index.cjs` under
  `node_modules/uuidv7/` in `app.asar`.
- Release assets: `superProductivityTelos-arm64.dmg`, `superProductivityTelos-fdroid.apk`,
  `super-productivity-plugin-api-<version>.tgz`, `superProductivityTelos-web.zip`.

## Fork-only files

- `FORK.md`
- `electron/assistant-exchange/` — isolated consent window, preview and single-send broker.
- `electron/assistant-exchange/assistant-binding.ts` — shared live surface, recipient,
  credential and preview-byte checks for both kinds of exchange.
- `electron/assistant-exchange/assistant-dialogue.ts`, `dialogue-provenance.ts` and
  `dialogue-response.ts` in the same directory — trusted dialogue, source lineage,
  bounded response parsing and admission of typed measurements. The existing C1
  shows the dialogue and retains the latest permitted draft in memory for the same
  parent and scope. No upstream files are changed for this dialogue.
- `electron/assistant-dialogue.fork.test.cjs`,
  `e2e/electron/assistant-dialogue.fork.spec.ts` and
  `e2e/electron/assistant-dialogue-test-app.cjs` — Main contract and native C1
  scenario using a synthetic adapter and a test-only parent window.
- `electron/assistant-exchange/{credential-setup,mac-keychain}.ts` and
  `fork/native/mac-keychain.mm` —
  macOS Main Keychain port for the owner-approved public registry, local Ed25519
  key and, when configured, the pinned C1 recipient credential. macOS presence
  gates changes, and the production profile source uses the packaged app's
  stock data path.
  `electron/assistant-post-revocation.fork.test.cjs` covers revocation around POST.
- `electron/assistant-exchange/chatgpt-{oauth,responses,runtime}.ts` — macOS
  ChatGPT account sign-in, encrypted grant storage and the direct Responses transport.
  Account switching uses dynamic registration on the same host. Reauthorization of a
  rejected grant uses its saved registration and verified subject.
  `electron/assistant-chatgpt.fork.test.cjs` covers both paths, account-bound preview bytes
  and an interrupted streamed reply.
- `fork/after-pack.mjs` runs the upstream hook on every platform and builds the
  macOS N-API 8 module for arm64 and x86_64 with a macOS 13.0 deployment target.
  It adds `Contents/Resources/assistant-keychain.node` before app signing. The build
  needs the macOS SDK and `node_api.h` beside the Node installation or in
  `/opt/homebrew/include/node`. Set `SP_MAC_KEYCHAIN_NODE_INCLUDE_DIR` to the absolute
  path to a different directory containing the Node headers if needed.
- `electron/assistant-exchange/plugin-archive.ts`, `electron/assistant-exchange/plugin-archive-pin.json`,
  and `electron/assistant-plugin-archive.fork.test.cjs` — verify the complete ZIP against the
  packaged pin and provide the verified byte snapshot to a trusted loader.
- `electron/assistant-exchange/plugin-archive-{ipc,store}.ts` — accept the original bytes
  from the stock desktop document or the C1 file picker. Main stores the verified ZIP in
  the local desktop profile and rereads it for each protected opening.
- `electron/assistant-exchange/plugin-{assets,document,entry,loader,preload}.ts`,
  `electron/assistant-plugin-assets.fork.test.cjs`, and `e2e/electron/assistant-plugin-loader.cjs`
  — load `assistant.html` and its assets from the pinned ZIP in a hidden
  WebContentsView with a persistent partition per verified profile and a fixed origin.
  Main binds each opening to its own document URL and frame, opens C1 as the only
  child window, and revokes both documents when either loses its binding. The production
  entry uses its locally admitted public registry and the pinned archive.
- `electron/assistant-exchange/kr-{public-registry,profile,profile-setup}.ts` —
  accept a separately selected public file in C1. The stock host authenticates the
  configured account and reads the declared clean position before confirmation
  and before persisting the admission. The bounded Keychain record stores the
  public registry as a witness after revocation and prevents reactivation of retired generations.
  C1 accepts the registry for readback even if the original signing key is absent.
- `electron/assistant-exchange/kr-evidence-protocol.ts` defines the closed wire for
  the verified Telos document. The stock host reports a bounded-lifetime
  observation ID, the protected stock and its authenticated readback. The
  verified document can check that observation against the original session.
  `src/app/plugins/assistant-kr-evidence-host.ts` binds those reads to the
  existing authenticated stock reader inside the desktop session.
- `electron/assistant-exchange/kr-projection-*.ts` and `kr-display-result.ts` —
  read the pinned ZIP in an in-memory verified document. It exposes
  `plannerAssistantKrReadDocument.connect` with the evidence port and accepts
  `kr-read-history` only. Main uses the existing authenticated observation and
  exact own-receipt check independently of C1. Incomplete results contain no
  protected rows. Source, archive and admission expiry invalidate the generation.
- `electron/assistant-exchange/kr-block-*`, `kr-block.html` and
  `src/app/plugins/util/watch-assistant-kr-projection.ts` — display protected
  rows and the proposal journal in local sandboxed WebContentsViews attached to
  the existing stock window. The stock and Telos documents receive layout only.
  Main reveals the view after its renderer applies the draw to the DOM and
  acknowledges the current ticket.
  C1 selects the journal entry by the original proposal ID in Main.
  See [the Telos placement contract](#telos-protected-block-placement).
- `packages/plugin-api/src/assistant-kr-blocks.ts` — the optional KR block watcher
  signature used by `PluginAPI`.
- `electron/assistant-exchange/draft-channel.ts`, `c1-drafts.ts`, `host.ts`, `surface-api.ts`,
  `preload.ts`, `renderer.ts`, `surface-view.ts`, and `index.html` in the same directory connect C1 to the
  verified Telos DraftStore. The private channel carries only admitted owner input and
  its optional key-result reference. C1 can remove the selected key result in place.
  C1 clipboard copies carry a private provenance type. Only a selected KR statement
  can obtain a session-local reference, resolved against the closed document in Main.
  Internal transfers stay in the current dialogue and are excluded from DraftStore.
  The native provider credential account uses the full current trust binding,
  including the verified ZIP digest, signer, SuperSync line and recipient.
  The trusted profile can supply a confirmed wipe boundary for a previous generation.
  `e2e/electron/assistant-draft.fork.spec.ts` checks durability across Electron processes.
- `fork/release-route.mjs` and `fork/release-route.test.mjs` — tag validation, release routing,
  release notes, and fork Angular spec exclusion checks.
- `fork/*` — gate policy, fork lint and coverage check, upstream line budget, pinned upstream packages check, lint probe, identity substitution, APK backup check, upstream lint chain, Android files tests, lint baseline and init script, electron-builder overlay, upstream base, `fork/tsconfig.json`, and their tests where present
- `eslint.fork.config.js`
- `.github/workflows/fork-gate.yml`
- `src/app/core/app-uri-actions/is-blocked-task-app-uri.ts`
- `src/app/core/update-check/upstream-update-check-policy.ts`
- `src/app/plugins/protected-plugin-ids.const.ts`
- `src/app/core/app-url-open-router.fork.spec.ts`
- `src/app/core/update-check/update-check.service.fork.spec.ts`
- `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.fork.spec.ts`
- `src/app/features/tasks/util/parse-app-uri-task-action.fork.spec.ts`
- `src/app/pages/config-page/config-page.component.fork.spec.ts`
- `src/app/plugins/ui/plugin-management/plugin-management.component.fork.spec.ts`
- `electron/protocol-handler.fork.test.cjs`
- `electron/journal-profile.ts` and `electron/journal-profile-binding.test.cjs` — native profile ownership and host renderer confirmation.
- `electron/tsconfig.json` — gives the fork lint project service a TypeScript project with strict null checks for the journal profile code.
- `src/app/plugins/save-confirmation/{receipt-store,save-state.service,server-clock}.ts` — receipt
  cache, committed client and value checks, and server clock correction.
- `src/app/plugins/save-confirmation/save-state.service.fork.spec.ts`
- `src/app/plugins/journal-{append-tracker,profile-adapter,profile-capture,profile-storage,profile-value}.ts`
- `src/app/plugins/journal-plugin-{executor,runtime}.ts`, `src/app/plugins/journal-draft-grants.ts`, and
  `src/app/plugins/util/{journal-iframe-bridge,setup-plugin-iframe}.ts` cover editor registration,
  journal messages, capture and receipt routing, and draft transactions.
  `isJournalReceiptBindingCurrent` rechecks the original receipt binding synchronously through the
  same-origin document connection.
- `src/app/plugins/journal-profile-{adapter,capture,reconciliation,storage}.fork.spec.ts`
- `src/app/plugins/testing/journal-profile-adapter.fixtures.fork.spec.ts` — synthetic journal writes, receipts and transaction aborts for the adapter checks.
- `src/app/plugins/journal-plugin-{runtime,legacy}.fork.spec.ts` and
  `src/app/plugins/testing/journal-editor.fixtures.fork.spec.ts` — installed editor messaging, receipts and draft recovery.
- `src/app/plugins/journal-paused-drafts.fork.spec.ts` — draft writes before sync, transaction settlement during an ordinary pause, and recovery after reopening the editor.
- `src/app/op-log/persistence/operation-log-store.save-confirmation.fork.spec.ts`
- `src/app/op-log/persistence/assistant-journal{,.types}.ts` and
  `src/app/plugins/assistant-commit-host.service.ts` — assistant attempt journal in
  SUP_OPS, atomic local append, and post-commit replay.
- `electron/assistant-exchange/kr-*.ts` and
  `src/app/plugins/assistant-kr-{desktop-host,link-proof}.service.ts` — closed Telos
  coordinator, exact originating receipts, prepared pairs and local commit replies.
- The C1 recovery command reads the selected KR's approved decision through the
  verified Telos document. `src/app/plugins/assistant-kr-journal-projection.ts` and
  the dedicated KR host compare the original decision and offer with the local
  attempt's operation references. The recovery adapters are
  `src/app/plugins/assistant-kr-recovery.ts` and
  `src/app/op-log/persistence/assistant-journal-operations.ts`.
  Angular holds one immutable projection across the closed-document reads and
  reads all attempts in one local journal transaction. It rechecks visibility
  before releasing the journal lock. C1 identifies each local result by the
  proposed value, decision time and original attempt ID.
  The journal records a proven transaction abort only
  after the original owner has been consumed and both reserved IDs are absent.
- The Electron C1 selection uses the verified document's closed grant and revoke.
  The same selection scope follows offer registration, decision append and pair
  admission. C1 keeps the draft and read path while revoking. Its decision journal
  keeps the original proposal ID and exact write expectation, including the v7
  operation ID for rejection and deferral. It displays the durable result or checks
  the same expectation without another write. Recovery keeps confirmed results and
  receipts when a later part of the read is incomplete. An older v4 decision needs
  exact authenticated stock readback.
- `src/app/op-log/sync-providers/super-sync/assistant-cursor-observation.ts` and
  `src/app/plugins/assistant-kr-{contiguous-read,exact-links,readback.service}.ts` —
  read-only confirmation of the original attempt on its active SuperSync line.
  The authenticated account download must cover every position from 1 to an
  observed head. The host checks the same applied cursor, original operations
  and receipts against the local journal before replying. The private status
  reply adds the head and exact fact digest when the originating host can confirm
  its own commit. An attempt recorded before the origin and account were bound
  can still report its local disposition.
- `src/app/plugins/assistant-kr-authenticated-read.service.ts`,
  `assistant-kr-authenticated-reader.ts`,
  `assistant-kr-readback-{format,ports}.ts` and `assistant-kr-stock-read.ts`
  share the positioned, E2EE-validated history between the originating receipt check
  and a trusted C1 observation. The observation contains exact protected values and
  effects, including physical deletions and wipe positions. Other operations carry
  only position and client identity. Each position binds the original operation ID
  and SHA-256 of UTF-8 JCS of stock HTTP `op` before decoding. `serverSeq` is part
  of the position. Stock `receivedAt` and page metadata are outside the digest.
  The original opaque payload and operation headers are included. Stock E2EE
  authenticates the payload; the account-bound HTTPS response supplies the headers.
  The authenticated reader and `assistant-kr-stock-replay.fork.spec.ts` require
  compound metadata to agree with the mutation applied by stock replay.
- A stock `SYNC_IMPORT` at position 1 requires the independently held clean-pairing
  anchor. It commits to the source position and empty protected inventory. Gaps, missing
  keys, unknown protected effects and later full-state boundaries leave readback
  unconfirmed. The verified C1 loader captures the independent public anchor from
  `AssistantProfilePort.getKrReadAuthority` and passes it through the existing
  frame-bound KR host session. Angular checks the authenticated position 1 before
  appending to the proposal journal. The originating receipt check uses the same
  document-scoped authority for the full history. `bindKrLiveCut` maps SQL coordinates to the
  authenticated cut and observed head.
- `assistant-kr-capture-{background,descriptors}.ts` and
  `electron/assistant-exchange/kr-{capture-*,live-cut,operator-tail}.ts` publish an
  independent local capture from the ordinary desktop main frame. Applied-cursor,
  sync completion and admission changes wake one serialized reader. Main stages verified
  pages, compares the physical protected stock and retains the exact line minimum across
  restarts and registry changes. Only a complete and current capture is selected.
  The private operator reader binds SQL coordinates and streams the exact interval
  after the cut. The archive and the reader contract are described below.
  The Angular specs cover stock pagination, exact canonical bytes, independent
  stock commitments, protected effects and refusal at unsupported boundaries.
- `src/app/plugins/assistant-kr-journal-projection.ts` — exact Telos journal and persisted value reading.
- `src/app/op-log/testing/integration/sync-fuzz/journal-device-state.fork.spec.ts` — pending appends across device turns and restart.

- `src/app/plugins/util/plugin-iframe.save-confirmation.fork.spec.ts`
- `src/app/plugins/util/reply-to-document-bound-call.ts` — binds assistant navigation
  and save-state replies to the requesting iframe document.
- `src/app/plugins/util/request-assistant.util.ts` — detects the desktop preload
  capability for the ordinary Plugin API.
- `e2e/tests/sync/supersync-save-confirmation.fork.spec.ts`
- `src/app/imex/sync/journal-profile-admission.ts` and `journal-profile-admission.fork.spec.ts`
- `src/app/imex/sync/web-journal-profile.ts`, `web-journal-profile-store.ts`, `web-journal-settings.service.ts`, and `web-journal-settings.token.ts`
- `src/app/imex/sync/journal-profile-appends.ts` and `journal-state-transition.service.ts` — settle profile appends and coordinate replacement with the existing sync guard.
- `src/app/imex/sync/journal-profile-review.ts`, `journal-profile-settings.ts`, and `journal-profile-sync-review.service.ts` — keep backup review with the current attempt, commit the saved settings, and wait for confirmed sync before journal capture.
- `src/app/imex/sync/journal-profile-review.fork.spec.ts`
- `src/app/imex/sync/web-journal-save-retry.fork.spec.ts` — browser retry after a transient failure during an unchanged Save.
- `src/app/imex/sync/web-journal-settings.{service,setup}.fork.spec.ts` — durable settings and ordinary WebDAV exchange while the journal remains paused.
- `src/app/imex/sync/native-journal-profile.setup.ts` — lazy setup of the shared journal settings and profile providers after the packaged Electron renderer confirms ownership.
- `src/app/imex/sync/web-journal-append-reservations.fork.spec.ts`
- `src/app/imex/sync/web-journal-config-projection.ts` and `src/app/op-log/sync-providers/journal-credential-transition.ts` — host-only commit and recovery for web sync settings.
- `e2e/tests/sync/supersync-profile-binding.fork.spec.ts`

Upstream composite actions in `.github/actions/` are reused as they are.

Android Lint runs against `fork/android-lint-baseline.xml`, taken on the pinned upstream tag and applied by
the Gradle init script `fork/android-lint.init.gradle` (no change to `build.gradle`). New error-level issues fail the gate.

## Local KR capture

The trusted desktop installation owns `<stock userData>/assistant-kr-capture-v1`
with directory mode 0700 and file mode 0600. A pinned local adapter can read it
with the application closed. Its expected identity comes from the independently
admitted profile and registry. The adapter checks the exact `scope` (lineId,
httpsOrigin, accountId, profileId, generation), `registryRevision`, SHA-256
`registryDigest` of the canonical public registry, and `authorityUntil` (the
earliest registry or active signer expiry).

- `selection.json` is canonical JSON with `{format: 1, identity, checkpoint, publicationId, ready}`.
  A ready selection and the independently held `line-<sha256(JCS(line))>.json`
  must name the same checkpoint `{format: 1, captureDigest, minimum}`. Here
  `line` has the three service coordinates and `minimum` has
  `{serverSeq, opId, wireDigest}`. An interrupted or invalidated capture leaves
  the prior checkpoint on disk and closes readiness until the boundary is proven.
- `capture-<captureDigest>.json` is UTF-8 JCS, addressed by SHA-256 of those
  bytes. Its format is `planner.assistant-kr.wire-capture.v1`. It includes the
  identity, clean `initial` anchor, exact `head`, every `rows` entry in server
  order, sorted `physical` stock, and the last `wipe` position or null.
  Each entry has `position`, original `clientId`, UTF-8 JCS `wire` of stock
  `op`, `kind` and ordered `changes`. A put carries
  `{key, ver, kind, valueDigest, wrapperDigest}`; a delete carries the key.
  The physical inventory includes records still present after a wipe. Replay
  applies the wipe at its original position. Ordinary operations have an empty
  change list and retain their original ciphertext.
- `openKrOperatorCut(root, identity, {serverSeq, opId})` loads and verifies
  the retained capture and returns exact `cut`, `observedHead`, `captureDigest`
  and the immutable capture. `createKrOperatorTailPort` verifies both endpoints
  and streams `(cut, observedHead]`. The sink stages its results and uses them
  after the port returns true. While the selection is pending or revoked, an
  absent result means the protected range is unproven.

For `planner.supersync-backup.reader.v2`, the local adapter uses `sqlRow`
to bind the cut for capture and keeps the reader's reference and tail checkpoints
in its independent trusted storage. During verify it obtains official wire rows
from the isolated SQL endpoint. It may reuse a protected descriptor only at an
archive position with identical server sequence, operation ID and canonical
wire, including ciphertext. Main proves the stock read and descriptor provenance.
The adapter owns the isolated target, the SQL digest and the Telos restoration
semantics. The archive stores protected metadata and ciphertext.

## Running the Full gate

The Full gate is now available in `fork-gate.yml`. In Actions, select **fork-gate** → **Run workflow**,
choose the candidate branch, set `full` to true, leave `build` false, and leave the version input
empty. Confirm the run's commit matches the candidate. A manual run on a valid fork tag runs
the Full gate automatically, including on a tag originally pushed for a fast release. Full gate
dispatches only run checks. Manual debug builds use a branch with `full` false and `build` true.

The Full gate requires the Fast gate, all three upstream Chromium shards, the Chromium
save-confirmation scenario against SuperSync, and Android instrumentation on fresh
`google_apis` emulators for API 35 and 34. Both browser suites use the E2E frontend built from
the run's commit. Ordinary tag pushes require the Full gate before building release assets.
When the upstream SuperSync suite applies, run `CI=true npm run e2e:supersync` on the exact
candidate commit before tagging and record a passing result for that commit.

## Telos protected block placement

Feature-detect the optional `PluginAPI.watchAssistantKrBlocks(list, receive)`
in the normal `sp-telos` iframe. The method is installed only with the desktop
placement port. If absent or unavailable, use manual rows and the existing
manual editor. The pinned hidden reader uses its existing API.

- Create one watcher per mounted KR list. Pass `{ krKey, kind, manual }` with
  `kind: 'card' | 'quarter'` and the current manual rows as `{ key, at }`,
  in ascending order by millisecond timestamp and then `key.localeCompare`.
  Include an empty list when there are no manual rows.
- The callback receives `{ state, rows, journal? }`. Each row slot has
  `{ id, before, height }`: insert a keyed empty list item immediately before
  manual row index `before` (zero-based), or append at `manual.length`.
  Set `data-planner-kr-block={id}` and the supplied CSS pixel height on the slot.
  For the card, mount the optional `{ id, height }` journal slot after the list
  with the same attribute. Clear slots when the callback sends an empty layout.
  `checking` and `incomplete` carry zero protected rows; `ready` can also be empty.
- Call the returned `update(manual)` after a manual save, deletion or refresh.
  Apply the returned positions to that manual snapshot. Keep the existing editor
  mounted and render the manual list even before the first callback or on
  `incomplete`. Close the watcher on unmount or KR/period change with `close()`.
- C1's trusted “Открыть журнал” action selects the single original `proposalId`
  in Main. Only the protected view receives the selected row. Closing the
  journal returns to the still-live C1 window.
