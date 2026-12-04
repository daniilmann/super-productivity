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

| # | Change | Upstream files | Kind | Check |
|---|---|---|---|---|
| 1 | Upstream workflows                                                                                                                                                                                                               | `.github/workflows/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | removal                 | gate guard: only the workflows listed below exist. Upstream tool tests that read removed workflows are skipped in the upstream lint chain: `fork/run-upstream-lint.mjs`                                                                                                                                             |
| 2 | `LAUNCH_MODE=2`                                                                                                                                                                                                                  | `android/app/app_config.properties`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `fork/android-files.test.mjs`                                                                                                                                                                                                                                                                                       |
| 3 | `version`                                                                                                                                                                                                                        | `package.json`, `packages/plugin-api/package.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | build-time substitution | `fork/apply-identity.mjs`; release artifacts                                                                                                                                                                                                                                                                        |
| 4 | `applicationId`, `versionCode`, `versionName`; `targetPackage` of the three shortcuts                                                                                                                                            | `android/app/build.gradle`; `android/app/src/main/res/xml/shortcuts.xml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | build-time substitution | `fork/apply-identity.mjs --check` in the gate; APK manifest check                                                                                                                                                                                                                                                   |
| 5 | `appId`, `mac.appId`, `productName`, `extraMetadata.name`, ad-hoc signature                                                                                                                                                      | none (overlay `fork/electron-builder.fork.yaml`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | build-time substitution | DMG artifact check                                                                                                                                                                                                                                                                                                  |
| 6 | No app data in Google cloud backup: every storage domain excluded as a whole                                                                                                                                                     | `android/app/src/main/res/xml/backup_rules.xml` (Android 7–11), `android/app/src/main/res/xml/data_extraction_rules.xml` (`cloud-backup`, Android 12+)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | permanent               | `fork/android-files.test.mjs`; APK check `fork/check-apk-backup.mjs`                                                                                                                                                                                                                                                |
| 7 | Disable upstream release checks for every setting and entry point                                                                                                                                                                | `src/app/core/update-check/is-update-check-possible.util.ts`; `src/app/core/update-check/update-check.service.ts`; `src/app/core/update-check/update-check.service.spec.ts` (removed superseded test)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | permanent; removal      | `src/app/core/update-check/update-check.service.fork.spec.ts`; `src/app/pages/config-page/config-page.component.fork.spec.ts`; packaged app check                                                                                                                                                                   |
| 8 | Hide Remove for the protected product plugin ID                                                                                                                                                                                  | `src/app/plugins/ui/plugin-management/plugin-management.component.ts`; `src/app/plugins/ui/plugin-management/plugin-management.component.html`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `src/app/plugins/ui/plugin-management/plugin-management.component.fork.spec.ts`                                                                                                                                                                                                                                     |
| 9 | Remove task-writing URL actions (`create-task`, `complete-task`, `task-toggle-start`); preserve UI actions and OAuth                                                                                                             | `src/app/features/tasks/util/parse-app-uri-task-action.ts`; `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.ts`; `src/app/core/app-url-open-router.ts`; `electron/protocol-handler.ts`; `android/app/src/main/AndroidManifest.xml`; `src/app/features/tasks/util/parse-app-uri-task-action.spec.ts` and `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.spec.ts` (removed superseded tests); `src/app/core/app-url-open-router.spec.ts` and `electron/protocol-handler.test.cjs` (superseded test blocks removed); `tools/verify-android-url-hosts.test.js` (superseded test block replaced)                                                                                                                                          | permanent; removal      | `src/app/features/tasks/util/parse-app-uri-task-action.fork.spec.ts`; `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.fork.spec.ts`; `src/app/core/app-url-open-router.fork.spec.ts`; `electron/protocol-handler.fork.test.cjs`; `tools/verify-android-url-hosts.test.js`; packaged app checks |
| 10 | Confirm acknowledged plugin data for the current client and exact value bytes, tracking pending commits by operation and binding iframe replies to the requesting document                                                       | `src/app/op-log/persistence/operation-log-store.service.ts`; `src/app/op-log/persistence/acknowledge-operations.util.ts`; `src/app/op-log/sync/operation-log-download.service.ts`; `src/app/core/util/client-id.service.ts`; `packages/plugin-api/src/types.ts`; `src/app/plugins/plugin-api.ts`; `src/app/plugins/plugin-bridge.service.ts`; `src/app/plugins/plugin-user-persistence.service.ts`; `src/app/plugins/util/plugin-data-codec.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts`; `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.integration.spec.ts` | permanent               | `operation-log-store.save-confirmation.fork.spec.ts`; `save-state.service.fork.spec.ts`; `plugin-iframe.save-confirmation.fork.spec.ts`; per-device clock correction in SyncFuzz; `supersync-save-confirmation.fork.spec.ts`                                                                                        |
| 11 | Revoke the trusted assistant window when the app quits                                                                                                                                                                           | `electron/start-app.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | permanent               | `electron/assistant-exchange.fork.test.cjs`; `e2e/electron/assistant-exchange.fork.spec.ts`                                                                                                                                                                                                                         |
| 12 | Bind the assistant loader to the desktop window and expose a request to open it                                                                                                                                                  | `electron/start-app.ts`; `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `e2e/electron/assistant-plugin-loader.cjs`                                                                                                                                                                                                                                                                          |
| 13 | Request the desktop assistant from the Plugin API with an optional key-result reference                                                                                                                                          | `packages/plugin-api/src/types.ts`; `src/app/core/window-ea.d.ts`; `src/app/plugins/plugin-api.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | permanent               | `e2e/electron/assistant-plugin-loader.cjs`                                                                                                                                                                                                                                                                          |
| 14 | Store assistant attempt markers and publish committed pairs through the local replay frontier                                                                                                                                    | `src/app/op-log/persistence/operation-log-store.service.ts`; `src/app/op-log/persistence/operation-log-store-rows.ts`; `src/app/op-log/persistence/tab-seq-frontier.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | permanent               | `npm run checkFile`; app type check                                                                                                                                                                                                                                                                                 |
| 15 | Connect the protected KR host to the ordinary desktop main frame                                                                                                                                                                 | `electron/start-app.ts`; `electron/preload.ts`; `src/app/app.component.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | permanent               | `npm run checkFile`; Electron and Angular type checks                                                                                                                                                                                                                                                               |
| 16 | Reject bare imports matching base exclusions, with a single exception for `require('uuidv7')` when both the resolved and canonical paths match the fork FileSet entry `node_modules/uuidv7/dist/index.cjs` in the extracted ASAR | `tools/verify-electron-requires.js`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | signed macOS ASAR and fixture ASARs covering missing, host-only, alternate and symlinked entries, a resolvable `uuidv7` subpath, another resolvable excluded package, and relative imports                                                                                                                          |
| 17 | Observe the applied cursor in the Angular SuperSync storage binding for protected KR readback                                                                                                                                    | `src/app/op-log/sync-providers/super-sync/super-sync.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | permanent               | cursor reset and advance during the host's local recheck                                                                                                                                                                                                                                                            |
| 18 | Offer the original SP Telos ZIP from the ordinary desktop upload to the pin verifier in Main                                                                                                                                     | `src/app/plugins/plugin.service.ts`; `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | permanent               | exact ZIP, cancelled selection and invalid replacement through desktop IPC                                                                                                                                                                                                                                          |
| 19 | Mount isolated KR blocks alongside Telos manual rows and revoke them on source or admission changes                                                                                                                              | `packages/plugin-api/src/types.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `src/app/plugins/plugin-data-reader.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts`; `src/app/core/util/client-id.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | permanent               | desktop display, local source revocation and strict type checks                                                                                                                                                                                                                                                     |
| 20 | Keep the private KR capture binding out of the generic Electron listener                                                                                                                                                         | `electron/preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | permanent               | main-frame IPC and fork type checks                                                                                                                                                                                                                                                                                 |
| 21 | Keep web sync settings bound to an exclusively owned local area and confirm SuperSync credentials before admitting exchange                                                                                                      | `src/main.ts`; `src/app/imex/sync/sync-config.service.ts`; `src/app/imex/sync/dialog-sync-cfg/dialog-sync-cfg.component.ts`; `src/app/imex/sync/super-sync-connect/super-sync-connect.service.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `src/app/imex/sync/journal-profile-admission.fork.spec.ts`; `e2e/tests/sync/supersync-profile-binding.fork.spec.ts`                                                                                                                                                                                                 |
| 22 | Declare the optional journal profile V1 contract in `packages/plugin-api/src/journal-profile.ts`                                                                                                                                 | `packages/plugin-api/src/types.ts`; `packages/plugin-api/src/index.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | permanent               | Plugin API typecheck and local package declarations                                                                                                                                                                                                                                                                 |
| 23 | Stage verified web settings and preserve ordinary provider configuration                                                                                                                                                         | `src/app/imex/sync/sync-config.service.ts`; `src/app/op-log/sync-providers/{credential-store,provider-manager}.service.ts`; `packages/sync-providers/src/super-sync/super-sync.ts`; `src/assets/i18n/en.json`; generated `src/app/t.const.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | permanent               | `src/app/imex/sync/web-journal-settings.service.fork.spec.ts`                                                                                                                                                                                                                                                       |
| 24 | Bind journal capture to the durable append of its NgRx action and settle old-area reservations before a web profile transition                                                                                                   | `src/app/op-log/capture/operation-log.effects.ts`; `src/app/plugins/plugin-user-persistence.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | permanent               | `journal-profile-storage.fork.spec.ts`; `journal-profile-adapter.fork.spec.ts`; `web-journal-append-reservations.fork.spec.ts`                                                                                                                                                                                      |
| 25 | Acquire the singleton lock in the effective Electron profile and confirm the packaged renderer's persistent session at the entry file or its Angular hash route directory                                                        | `electron/main.ts`; `electron/start-app.ts`; `electron/user-data-dir.ts`; `electron/main-window.ts`; `electron/preload.ts`; `electron/electronAPI.d.ts`; `electron/shared-with-frontend/ipc-events.const.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | permanent               | `electron/journal-profile-binding.test.cjs`; `electron/user-data-dir.test.cjs`; packaged app launch check                                                                                                                                                                                                           |
| 26 | Hide the main window on macOS window close and retain the profile until explicit Quit                                                                                                                                            | `electron/main-window.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | permanent               | packaged app close and reopen check                                                                                                                                                                                                                                                                                 |
| 27 | Register each live Telos editor document and forward its journal context separately from the existing plugin message                                                                                                             | `src/app/plugins/{plugin-api,plugin-bridge.service,plugin-runner}.ts`; `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/plugins/util/plugin-iframe.util.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | permanent               | `journal-plugin-runtime.fork.spec.ts`; `journal-plugin-legacy.fork.spec.ts`                                                                                                                                                                                                                                         |
| 28 | Load web profile settings outside the initial bundle and keep the settings save provider available to the sync form                                                                                                              | `src/main.ts`; `src/app/imex/sync/sync-config.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | permanent               | production and productionWeb bundle budgets; `web-journal-settings.setup.fork.spec.ts`                                                                                                                                                                                                                              |
| 29 | Restore one optimistic journal entry after a proven aborted append                                                                                                                                                               | `src/app/plugins/store/plugin-user-data.reducer.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `journal-profile-adapter.fork.spec.ts`                                                                                                                                                                                                                                                                              |
| 30 | Load the desktop journal profile after packaged Electron confirms ownership and keep draft access available during an ordinary sync pause                                                                                        | `src/main.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | permanent               | `journal-paused-drafts.fork.spec.ts`; production and productionWeb bundle budgets                                                                                                                                                                                                                                   |
| 31 | Retire queued work at the journal profile pause, settle active exchange and appends before replacement, and recheck the same profile when the connection returns                                                                 | `src/app/imex/sync/{background-exit-sync,encryption-password-change,super-sync-devices,super-sync-restore,sync-wrapper}.service.ts`; `src/app/imex/sync/sync.effects.ts`; `src/app/op-log/backup/backup.service.ts`; `src/app/op-log/core/types/sync-results.types.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts`; `src/app/op-log/sync/{immediate-upload,operation-log-download,operation-log-upload,sync-cycle-guard,ws-triggered-download}.service.ts`                                                                                                                                                                                                                                                                                                     | permanent               | `web-journal-ordinary-exchange.fork.spec.ts`; sync and backup specs                                                                                                                                                                                                                                                 |
| 32 | Resume the saved SuperSync connection from Sync Settings after the owner has checked the backup and local data, then wait for the first confirmed sync before accepting journal entries                                          | `src/app/imex/sync/dialog-sync-cfg/dialog-sync-cfg.component.{ts,html}`; `src/app/imex/sync/sync-config.service.ts`; `src/assets/i18n/en.json`; generated `src/app/t.const.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | permanent               | `journal-profile-review.fork.spec.ts`; `dialog-sync-cfg.component.spec.ts`                                                                                                                                                                                                                                          |
| 33 | Share initialization between startup and the plugin route in `PluginService`, which owns discovery and activation, so a second discovery cannot replace the instance held by an open journal iframe                              | `src/app/plugins/plugin.service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `plugin-initialization.fork.spec.ts`                                                                                                                                                                                                                                                                                |
| 34 | Restore journal service state for each simulated device; verify ordinary WebDAV sync after saving settings in an unbound profile without reading the SuperSync cursor; supply dialog state for WebDAV and LocalFile fixtures     | `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | permanent               | `journal-device-state.fork.spec.ts`; `web-journal-settings.service.fork.spec.ts`; `web-journal-ordinary-exchange.fork.spec.ts`                                                                                                                                                                                      |
| 35 | Preserve assistant setup admission to the stock Electron profile during journal startup | `electron/main.ts`; `electron/start-app.ts` | permanent | `electron/assistant-startup-profile.fork.test.cjs` |
| 36 | Wait for web startup before enabling the advanced controls in the idle-time browser fixture | `e2e/tests/settings/idle-min-time-9349.spec.ts` | permanent test | Chromium validation of the minimum value and persistence after reload |
| 37 | Admit pre-v13 startup restore under the operation-log lock and recheck after saving the recovery point. A refusal renews capture admission; a committed import preserves deferred reducer and archive changes. | `src/app/core/startup/startup.service.ts`; `src/app/core/startup/startup.service.spec.ts`; `src/app/imex/sync/web-journal-profile.ts`; `src/app/imex/local-backup/local-backup.service.ts`; `src/app/op-log/backup/backup.service.ts`; `src/app/op-log/backup/startup-backup-import.ts`; `src/app/op-log/backup/empty-startup-journal.ts`; `src/app/op-log/backup/legacy-startup-import.fork.spec.ts`; `src/app/imex/sync/web-journal-profile-legacy.fork.spec.ts` | permanent | `startup.service.spec.ts`; `legacy-sup-db-recovery-7345.spec.ts` |
| 38 | Add optional internal task fields, copy cancelled children as open, and preserve legacy task snapshot coverage and clears | `src/app/features/tasks/task.model.ts`; `src/app/features/tasks/task-duplicate.service.ts`; `src/app/op-log/sync/time-preserving-task-snapshot.util.ts` | permanent | `weekly-task-state.fork.spec.ts`; `task-duplicate.service.spec.ts`; `time-preserving-task-snapshot.util.spec.ts` |
| 39 | Reconcile captured weekly task fields before LWW patch or replace and guard native updates on unsupported formats | `src/app/root-store/meta/task-shared-meta-reducers/lww-update.meta-reducer.ts`; `src/app/root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer.ts` | permanent | `weekly-task-compatibility.fork.spec.ts` |
| 40 | Validate known and opaque weekly task formats and check weekly planning in present archive slices during full snapshot validation | `src/app/features/tasks/task.model.ts`; `src/app/op-log/validation/validation-fn.ts` | permanent | `weekly-task-validation.fork.spec.ts` |
| 41 | Apply one accepted restore result to active tasks and both archives, checking both archive parts before deleting by ID | `src/app/op-log/apply/operation-applier.service.ts`; `src/app/op-log/apply/bulk-hydration.meta-reducer.ts`; `src/app/op-log/apply/archive-operation-handler.service.ts`; `src/app/root-store/meta/task-shared-meta-reducers/task-shared-lifecycle.reducer.ts`; `src/app/features/archive/task-archive.service.ts` | permanent | `weekly-restore-replay.fork.spec.ts`; `restore-task-conflict.integration.spec.ts` |
| 42 | Measure the round trip around each sync download for the UTC interval | `src/app/op-log/sync/operation-log-download.service.ts` | permanent | `weekly-clock.fork.spec.ts`; `operation-log-download.service.spec.ts`; `save-state.service.fork.spec.ts` |
| 43 | Validate public project batches, capture outcomes for surviving weekly tasks in the project, and check the captured branch before replay | `src/app/plugins/plugin-bridge.service.ts`; `src/app/root-store/meta/task-shared.actions.ts`; `src/app/root-store/meta/task-shared-meta-reducers/task-batch-update.reducer.ts`; `src/app/op-log/capture/operation-log.effects.ts`; `src/app/op-log/apply/operation-converter.util.ts`; `src/app/op-log/validation/validate-operation-payload.ts` | permanent | `weekly-task-plugin-bridge.fork.spec.ts`; `weekly-project-batch-replay.fork.spec.ts`; batch reducer, operation capture, converter and validator specs |
| 44 | Persist the accepted weekly restore result with the reducer checkpoint, commit each archive part with its completion marker, and retire local restore progress on full log replacement | `src/app/op-log/apply/operation-applier.service.ts`; `src/app/op-log/apply/archive-operation-handler.service.ts`; `src/app/features/archive/task-archive.service.ts`; `src/app/core/persistence/archive-db-adapter.service.ts`; `src/app/op-log/persistence/archive-store.service.ts`; `src/app/op-log/persistence/operation-log-store.service.ts` | permanent | `weekly-restore-replay.fork.spec.ts`; `operation-log-hydrator.retry.integration.spec.ts`; `archive-duplicate-replay.integration.spec.ts` |
| 45 | Re-export the weekly task overview types | `packages/plugin-api/src/index.ts` | permanent | `npm --prefix packages/plugin-api run typecheck` |
| 46 | Project legacy task reads and hook payloads to their public fields, preserve task trees in current-context reads, and bind the existing save-state method in its owning module | `src/app/plugins/plugin-bridge.service.ts`; `src/app/plugins/plugin-hooks.ts` | permanent | Scoped plugin bridge and hook regressions |
| 47 | Connect the weekly task overview to the mounted Telos iframe while preserving the legacy save-state route | `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/plugin-bridge.service.ts`; `src/app/plugins/plugin-api.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `packages/plugin-api/src/types.ts` | permanent | App, spec and package typechecks; scoped lint; `weekly-task-overview.fork.spec.ts`; `week-calendar.fork.spec.ts` |
| 48 | Carry one accepted active weekly transition in the native task update, validate it before persistence and replay, and apply the winning lifecycle with its captured timestamp and reminder clears | `src/app/root-store/meta/task-shared.actions.ts`; `src/app/root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer.ts`; `src/app/op-log/apply/operation-converter.util.ts`; `src/app/op-log/validation/validate-operation-payload.ts`; `src/app/features/tasks/store/task-reminder.effects.ts` | permanent | `weekly-manual-lifecycle.fork.spec.ts`; `weekly-manual-planning.fork.spec.ts`; `weekly-close-reminders.fork.spec.ts`; `task-reminder.effects.spec.ts` |
| 49 | Persist the highest pruned sequence in the deletion transaction and check it against the replay anchor during hydration | `src/app/op-log/persistence/operation-log-store.service.ts`; `src/app/op-log/persistence/operation-log-hydrator.service.ts`; `src/app/op-log/persistence/tab-seq-frontier.service.ts`; `src/app/op-log/persistence/operation-log-hydrator.service.spec.ts`; `src/app/op-log/testing/integration/hydration-compaction-race.integration.spec.ts` | permanent | `hydration-compaction-race.integration.spec.ts` |
| 50 | Track the weekly baseline installed by hydration or backup import and pause state-derived cache writes while import installation is unresolved | `src/app/op-log/persistence/operation-log-hydrator.service.ts`; `src/app/op-log/persistence/tab-seq-frontier.service.ts`; `src/app/op-log/backup/backup.service.ts`; `src/app/op-log/apply/load-all-data-failure-guard.meta-reducer.ts`; `src/app/op-log/persistence/operation-log-snapshot.service.ts`; `src/app/op-log/persistence/operation-log-compaction.service.ts`; `src/app/op-log/backup/backup.service.spec.ts`; `src/app/op-log/persistence/operation-log-hydrator.service.spec.ts`; `src/app/op-log/persistence/operation-log-snapshot.service.spec.ts`; `src/app/op-log/persistence/operation-log-compaction.service.spec.ts` | permanent | Backup, hydration, frontier, snapshot and compaction service specs |
| 51 | Require a current installed baseline and a shared barrier before dispatching a weekly command | `electron/electronAPI.d.ts` (optional profile-evidence contract); `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts` (per-device weekly state registration) | permanent | `weekly-manual-lifecycle.fork.spec.ts`; `weekly-manual-planning.fork.spec.ts`; `weekly-close-reminders.fork.spec.ts` |
| 52 | Record proof of a weekly task outcome from a fresh SuperSync upload response in the row's acknowledgement transaction | `src/app/op-log/core/types/sync-results.types.ts`; `src/app/op-log/persistence/{acknowledge-operations.util,operation-log-store-rows,operation-log-store.service}.ts`; `src/app/op-log/sync/{operation-log-sync,operation-log-upload}.service.ts` | permanent | `weekly-exact-upload.fork.spec.ts` |
| 53 | Carry the weekly command receipt beside the active outcome in the existing task update payload | `src/app/root-store/meta/task-shared.actions.ts` | permanent | `weekly-task-command-registry.fork.spec.ts` |
| 54 | Deliver contextual weekly intents to the mounted runner and poll exact task upload evidence through the document port | `src/app/plugins/{plugin-api,plugin-bridge.service,plugin-runner}.ts`; `packages/plugin-api/src/types.ts` | permanent | `weekly-task-document.fork.spec.ts`; `weekly-task-save-state.fork.spec.ts`; `weekly-task-command-registry.fork.spec.ts` |
| 55 | Delegate the three weekly core methods to the host port and expose the optional iframe sender in the public API | `src/app/plugins/plugin-api.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `packages/plugin-api/src/weekly-task-types.ts` | permanent | Plugin API typecheck and mounted weekly document smoke |
| 56 | Start tracking the applied frontier at the first committed sequence 1 after empty hydration, preserving the installed baseline | `src/app/op-log/persistence/tab-seq-frontier.service.ts` | permanent | `weekly-first-plan.fork.spec.ts`; `weekly-manual-planning.fork.spec.ts`; `tab-seq-frontier.service.spec.ts` |
| 57 | Select the profile before the native singleton and expose read-only barrier evidence to the packaged main document | `electron/{main,start-app,main-window,preload,user-data-dir,protocol-handler}.ts`; `electron/electronAPI.d.ts` | permanent | Electron build, app and Electron typechecks, fork lint and upstream line budget |
| 58 | Record an installed weekly basis after a validated full SuperSync replay establishes the applied frontier and durably clears the rebuild marker | `src/app/op-log/sync/{operation-log-sync,remote-ops-processing}.service.ts` | permanent | `weekly-first-plan-after-remote-download.fork.spec.ts`; `weekly-first-plan.fork.spec.ts` |
| 59 | Admit native weekly close and reopen through the existing task update and wait for accepted results before dependent feedback or changes | `src/app/features/tasks/{task.service,task-bulk-action.service,task-bulk-action.service.spec,dialog-view-task-reminders/dialog-view-task-reminders.component}.ts`; `src/app/features/reminder/reminder.module.ts`; `src/app/features/project/project.service.ts`; `src/app/core-ui/work-context-menu/work-context-menu.component.ts`; `src/app/features/android/{android-notification-action.service,store/android-foreground-tracking.effects,store/android-widget.effects}.ts` | permanent | `weekly-native-lifecycle.fork.spec.ts`; `weekly-manual-lifecycle.fork.spec.ts`; bulk action, task, project, reminder and Android regression specs |
| 60 | Bind weekly bulk edits to their selected branch, keep reminders until acceptance, and reopen before moving a weekly task tree | `src/app/features/tasks/{task-bulk-action.service,dialog-view-task-reminders/dialog-view-task-reminders.component}.ts`; `src/app/features/project/project.service.ts`; `src/assets/i18n/en.json`; `src/app/t.const.ts` | permanent | `weekly-native-sources.fork.spec.ts` |
| 61 | Reconcile native completion with durable writes and restore reminder focus                                                                                                                        | `src/app/features/tasks/{task.service,task-bulk-action.service,store/task-internal.effects,dialog-view-task-reminders/dialog-view-task-reminders.component}.ts`; `src/app/core/snack/{snack.service.ts,snack.model.ts,snack-custom/snack-custom.component.html}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | permanent               | `weekly-native-recovery.fork.spec.ts`; `weekly-reminder-animation.fork.spec.ts`                                                                                                                                                                                                                                     |
| 62 | Open the native cancellation form and capture independent edits from the completion date picker | `src/app/features/tasks/task-context-menu/task-context-menu-inner/task-context-menu-inner.component.ts`; `src/app/features/tasks/task-detail-panel/task-detail-panel.component.ts`; `src/assets/i18n/en.json`; `src/app/t.const.ts` | permanent | `weekly-native-forms.fork.spec.ts`; `weekly-task-done-date.fork.spec.ts` |
| 63 | Capture native priority patches with their own origin and preserve regular fields from the same update | `src/app/features/tasks/{task.service,task-bulk-action.service,store/task-reminder.effects}.ts`; `src/app/features/boards/board-panel/panel-task-changes.service.ts`; `src/app/plugins/plugin-bridge.service.ts`; `src/app/op-log/apply/operation-converter.util.ts`; `src/app/root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer.ts` | permanent | `weekly-task-priority.fork.spec.ts`; `weekly-priority-native-replay.fork.spec.ts` |
| 64 | Preserve the original task priority revision through field patches, retries after ordinary updates, and whole-task replacements | `src/app/op-log/sync/{conflict-field-patch.util,conflict-local-win-ops.service,conflict-resolution.service}.ts` | permanent | `weekly-priority-write-order.fork.spec.ts`; `weekly-priority-follow-up.fork.spec.ts` |
| 65 | Dispatch ordinary task fields immediately, bind native priority to the same committed operation, and confirm the result for dependent callers | `src/app/core/util/client-id.service.ts`; `src/app/features/tasks/task-bulk-action.service.ts`; `src/app/features/boards/board-panel/panel-task-changes.service.ts`; `src/app/op-log/capture/{operation-capture.meta-reducer,operation-log.effects}.ts`; `src/app/plugins/plugin-bridge.service.ts` | permanent | `weekly-priority-write-order.fork.spec.ts`; `weekly-priority-native-replay.fork.spec.ts`; bulk action specs |
| 66 | Reopen an archived weekly task in one local operation, resume unfinished archive writes, and verify exact upload against all restore participants                                                 | `src/app/core/persistence/archive-db-adapter.service.ts`; `src/app/op-log/{apply/{archive-operation-handler.effects,operation-converter.util},persistence/{archive-store.service,operation-log-store.service},validation/validate-operation-payload}.ts`; `src/app/root-store/meta/task-shared-meta-reducers/section-shared.reducer.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                         | permanent               | `weekly-archive-reopen.fork.spec.ts`; archive, replay and exact upload specs                                                                                                                                                                                                                                        |
| 67 | Save and replay a reason for the confirmed return assignment while preserving the task's state and placement | `src/app/op-log/{apply/archive-operation-handler.service,persistence/operation-log-store.service}.ts`; `src/app/root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer.ts` | permanent | `weekly-return-reason.fork.spec.ts`; `weekly-archive-reopen.fork.spec.ts` |
| 68 | Restore accepted task trees on cold sync and resume the original archive checkpoint on local boot | `src/app/core/persistence/archive-db-adapter.service.ts`; `src/app/features/archive/archive.service.ts`; `src/app/op-log/apply/{archive-operation-handler.service,bulk-hydration.meta-reducer}.ts`; `src/app/op-log/persistence/{archive-store.service,operation-log-hydrator.service,operation-log-store.service}.ts` | permanent | `weekly-archive-cold-download.fork.spec.ts`; `weekly-archive-cold-restore.fork.spec.ts` |
| 69 | Preserve an active reparent while replaying an older archive move and its accepted restore | `src/app/op-log/apply/{archive-operation-handler.service,operation-applier.service}.ts`; `src/app/op-log/persistence/archive-store.service.ts`; `src/app/root-store/meta/task-shared-meta-reducers/task-shared-lifecycle.reducer.ts` | permanent | `weekly-archive-reparent.fork.spec.ts` |
| 70 | Capture archive moves before their flush and replay tagged restores through ordinary title edits | `src/app/features/archive/archive.service.ts`; `src/app/features/tasks/task.service.ts`; `src/app/features/tasks/task.service.spec.ts` | permanent | `weekly-archive-cold-tail-causal.fork.spec.ts`; `weekly-archive-cold-tail-controls.fork.spec.ts` |
| 71 | Give copied project tasks their own weekly state and reopen copies of cancelled tasks | `src/app/features/project/project.service.ts` | permanent | `project-duplicate-weekly.fork.spec.ts`; `project.service.spec.ts`; `task-duplicate.service.spec.ts` |
| 72 | Acknowledge the original weekly plan and priority rows after verifying the snapshot accepted by SuperSync Force Upload | `src/app/op-log/sync/operation-log-upload.service.ts` | permanent | `weekly-active-upload.fork.spec.ts` with the loopback SuperSync provider and direct OPS control |
| 73 | Apply both original project batches when a captured completion crosses an independent title edit | `src/app/op-log/sync/{remote-ops-processing,rejected-ops-handler}.service.ts` | permanent | Loopback SuperSync project batch transport in both upload orders with a fresh reader |
| 74 | Share Electron profile selection and keep journal and weekly document bindings separate | `electron/{main,main-window,start-app,user-data-dir}.ts`; `electron/user-data-dir.test.cjs`; `packages/plugin-api/src/{index,types}.ts`; `src/app/plugins/{plugin-api,plugin-bridge.service,plugin-runner}.ts`; `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/plugins/util/plugin-iframe.util.ts` | permanent | Electron startup, weekly document and journal runtime specs |
| 75 | Settle ordinary backup and operation upload while preserving exact weekly receipts and journal appends | `src/app/op-log/backup/backup.service.ts`; `src/app/op-log/capture/operation-log.effects.ts`; `src/app/op-log/sync/operation-log-upload.service.ts`; `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts` | permanent | Backup, operation upload, ordinary exchange and per-device fuzz specs |
| 76 | Exercise the task service default and the real reducer and frontier in ordinary task and restore fixtures | `src/app/features/boards/board-panel/board-panel.component.spec.ts`; `src/app/plugins/plugin-bridge-add-task.service.spec.ts`; `src/app/op-log/testing/integration/{archive-conflict-resolution,multi-tab-frontier-guard}.integration.spec.ts`; `src/app/op-log/sync/operation-log-upload.service.spec.ts` | permanent | Ordinary board, plugin bridge, conflict handling and snapshot upload unit and integration suites |
| 77 | Bind the combined operation-store ports once and clear weekly and assistant evidence in the existing replacement transactions | `src/app/op-log/{capture/operation-log.effects,persistence/operation-log-store.service,persistence/operation-log-store-ports,persistence/tab-seq-frontier.service,persistence/weekly-ops-freshness.service}.ts`; `src/app/features/tasks/weekly-planning/weekly-batch-capture.ts`; `electron/{start-app,assistant-exchange/plugin-entry}.ts` | permanent | legacy startup restore; weekly upload and frontier; packaged assistant startup |
| 78 | Preserve the published journal onMessage signature and register weekly messages separately in the same plugin instance | `packages/plugin-api/src/{types,weekly-task-types}.ts`; `src/app/plugins/{journal-plugin-executor,plugin-api,util/plugin-iframe.util,util/plugin-document-bootstrap,util/unknown-plugin-api-member.util}.ts` | permanent | `plugin-message-api.fork.spec.ts`; `journal-plugin-runtime.fork.spec.ts`; `weekly-task-document.fork.spec.ts`; archive restore fixture |
| 79 | Set up the fullscreen note test without a task binding before the actual edit | `src/app/ui/inline-markdown/inline-markdown.component.spec.ts` | permanent | Inline Markdown suite checks zero dispatch and one warning after the unbound editor is destroyed |
| 80 | Recompile the panel fixture with its overridden task action menu | `src/app/features/tasks/task-detail-panel/task-detail-panel.component.spec.ts` | permanent | Seeded panel and weekly forms suites preserve keyboard activation through the child menu |
| 81 | End the temporary hydration window after each test | `src/app/op-log/apply/hydration-state.service.spec.ts` | permanent | Seeded hydration and weekly batch suites leave no shared capture flag behind |
| 82 | Use the Material snackbar live region for both the message and reactive detail | `src/app/core/snack/snack-custom/snack-custom.component{.html,.spec.ts}` | permanent | Real overlay test and SuperSync save confirmation browser scenario |
| 83 | Keep the legacy task cancellation fixture explicit when weekly writes are enabled | `src/app/features/tasks/task-context-menu/task-context-menu-inner/task-context-menu-inner.component.spec.ts` | permanent | `task-context-menu-inner.component.spec.ts`, `setWontDo()` |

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
- `electron/weekly-profile-barrier.{main,preload}.ts` — canonical profile binding and the packaged main document's read-only IPC.
- `src/app/core/app-uri-actions/is-blocked-task-app-uri.ts`
- `src/app/op-log/apply/bulk-weekly-archive-projection.ts` — ordered task archive projection for cold restore replay.
- `src/app/core/update-check/upstream-update-check-policy.ts`
- `src/app/plugins/protected-plugin-ids.const.ts`
- `src/app/core/app-url-open-router.fork.spec.ts`
- `src/app/core/update-check/update-check.service.fork.spec.ts`
- `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.fork.spec.ts`
- `src/app/features/tasks/util/parse-app-uri-task-action.fork.spec.ts`
- `src/app/features/tasks/weekly-planning/week-calendar.ts` — zoned week boundaries and cutoff classification.
- `src/app/features/tasks/weekly-planning/week-calendar.fork.spec.ts`
- `src/app/features/tasks/weekly-planning/weekly-clock.ts` — fresh UTC intervals from server stamps and elapsed time.
- `src/app/features/tasks/weekly-planning/weekly-clock.fork.spec.ts`
- `src/app/features/tasks/weekly-planning/weekly-task-state.ts` — task state projection, transition preparation and optional analytics date evidence.
- `src/app/features/tasks/weekly-planning/weekly-active-outcome.ts` — accepted active lifecycle outcome, operation validation and application of the winning group.
- `src/app/features/tasks/weekly-planning/cancel-weekly-native-reminders.ts` — immediate Android cancellation for reminder slots cleared by an accepted local transition.
- `src/app/features/tasks/weekly-planning/weekly-manual-lifecycle.fork.spec.ts`
- `src/app/features/tasks/weekly-planning/weekly-close-reminders.fork.spec.ts`
- `src/app/features/tasks/weekly-planning/native-task-lifecycle.ts` — native task admission bridge, retryable checkmark feedback, and ordered completion for bulk callers.
- `src/app/features/tasks/weekly-planning/native-auto-close-dispatch.ts` and `native-auto-close.ts` — associate the parent effect with its exact triggering action and confirm its own capture.
- `src/app/features/tasks/weekly-planning/reminder-completion.ts` and `reminder-removal-focus.ts` — reconcile pending reminders and focus live task rows through removal animations.
- `src/app/features/project/move-completion-task-to-inbox.ts` — moves a weekly project tree after the parent reopens.
- `src/app/features/project/create-project-task-copy.ts` — prepare fresh task records for project duplication.
- `src/app/features/project/project-duplicate-weekly.fork.spec.ts` — project duplication with a planned task and a cancelled child.
- `src/app/features/tasks/weekly-planning/weekly-native-sources.fork.spec.ts` — bulk selection, reminder and project behavior on the app store and operation log.
- `src/app/features/tasks/weekly-planning/weekly-native-recovery.fork.spec.ts` with `weekly-native-recovery-fixture.spec.ts` — transaction abort, durable recovery and bulk reporting.
- `src/app/features/tasks/weekly-planning/weekly-reminder-animation.fork.spec.ts` — focus during the dialog's live Angular leave animation.
- `src/app/features/tasks/weekly-planning/weekly-manual-planning.fork.spec.ts`
- `src/app/features/tasks/weekly-planning/weekly-first-plan.fork.spec.ts` — first local task add and weekly plan after empty-profile hydration in the same session.
- `src/app/features/tasks/weekly-planning/weekly-first-plan-after-remote-download.fork.spec.ts` — first local task plan after a full SuperSync download, in the same session and after startup hydration.
- `src/app/features/tasks/weekly-planning/weekly-local-pending-retry.fork.spec.ts` — local task edits during weekly plan admission and title replay after restart.
- `src/app/features/tasks/weekly-planning/{prepare-weekly-batch,weekly-batch-outcome,weekly-batch-capture,weekly-task.service}.ts` — source admission, ordered preparation, payload validation and durable capture of weekly batch outcomes.
- `src/app/features/tasks/weekly-planning/weekly-task-write-gate.ts` — enables weekly task writes by default. `weekly-task-overview.fork.spec.ts` covers the root provider and the read-only preview with writes disabled.
- `src/app/features/tasks/weekly-planning/{weekly-task-overview,weekly-overview-token}.ts` and
  `packages/plugin-api/src/weekly-task-types.ts` — internal overview of active tasks and both
  archive parts, restore preview, and versioned overview and command types with opaque tokens.
  After a preview lock timeout, the overview keeps independently readable archive parts
  and the preview reports an incomplete snapshot.
- `src/app/features/tasks/weekly-planning/project-batch-task-ids.ts` — shared deletion projection, temporary ID resolution and project membership checks for project batches.
- `src/app/plugins/batch-dispatcher.ts` — public batch validation, create IDs and dispatch with the caller's write admission.
- `src/app/plugins/legacy-task-projection.ts` — shared task, patch and state projection for plugin reads and lifecycle hooks.
- `src/app/plugins/{weekly-task-document,weekly-task-document-bootstrap,weekly-task-message,weekly-task-port}.ts` — mounted document registration, weekly reads and contextual intents, one-use application of the latest save candidate, and the legacy save-state adapter.
- `src/app/plugins/weekly-task-document.fork.spec.ts` — two plans and subsequent reconciliation over a mounted document port and runner.
- `src/app/features/tasks/weekly-planning/{prepare-weekly-return-reason,weekly-return-reason-outcome,weekly-return-note}.ts` — verify the shown return after reading its current source and capture one assignment-scoped note.
- `src/app/features/archive/weekly-return-reason-archive.ts` — merge reason notes into existing archive copies through the weekly archive checkpoint.
- `src/app/plugins/weekly-return-reason.fork.spec.ts` with `weekly-return-reason.fixture.spec.ts` — ordinary active and archived reason edits, replay, and exact upload receipts.
- `src/app/plugins/weekly-return-reason-clock.fork.spec.ts` — reason receipt polling and draft application across server clock expiry, recovery, and a replaced return.
- `src/app/plugins/weekly-archive-reopen.fork.spec.ts` with `weekly-archive-reopen-document.fixture.spec.ts` — mounted archive preview, reopening at the weekly cutoff, and confirmed tree restoration through the operation log.
- `src/app/plugins/weekly-archive-save-placement.fork.spec.ts` — exact upload, section moves, and persisted drafts after a mounted archive reopen.
- `src/app/plugins/save-confirmation/weekly-task-save-state.ts` — current task save candidate from an exact upload and the installed projection, including the project placement of restored participants.
- `src/app/plugins/save-confirmation/weekly-save-application.ts` — application deadline, live form and document checks, and synchronous draft admission under both locks.
- `src/app/features/tasks/weekly-planning/weekly-shared-barrier.ts` — shared browser or packaged Electron barrier for weekly writes and proof reads.
- `src/app/plugins/weekly-task-command-registry.ts` — reserve weekly intents before the runner queue and reconcile against local OPS.
- `src/app/plugins/weekly-task-command-registry.fork.spec.ts` — joining a queued weekly command and recovering its accepted reference.
- `src/app/features/tasks/weekly-planning/weekly-command-receipt.ts` and `src/app/op-log/persistence/weekly-command-log.ts` — canonical fingerprints and accepted references bound to local task operations, with a receipt index scoped to the installed log basis.
- `src/app/plugins/legacy-action-projection.ts` and `src/app/plugins/legacy-operation-projection.ts` — public ACTION payloads and replay records.
- `src/app/features/tasks/weekly-planning/{dialog-weekly-cancel.component,native-weekly-done-date}.ts` — native cancellation form and completion date command entry point.
- `src/app/features/tasks/weekly-planning/{weekly-task-done-date,weekly-active-outcome}.ts` — capture and replay of analytics date evidence on its terminal revision.
- `src/app/features/tasks/weekly-planning/prepare-weekly-active-lifecycle.ts` — prepare the native action from an accepted lifecycle transition.
- `src/app/features/tasks/weekly-planning/{native-task-priority,weekly-priority-outcome}.ts` — explicit active priority changes carry their source operation and field generation through replay and save confirmation.
- `src/app/features/tasks/weekly-planning/native-priority-capture.ts` — bind an ordinary priority edit to the original action and publish its committed pair locally.
- `src/app/plugins/weekly-priority-write-order.fork.spec.ts` and `weekly-priority-write.test-helper.ts` — ordinary priority convergence, dispatch order and caller refusal on the host Store and operation log.
- `src/app/plugins/{weekly-task-priority,weekly-priority-native-replay}.fork.spec.ts` — ordinary priority capture, replay, full task replacement and exact save receipts.
- `src/app/features/tasks/weekly-planning/weekly-task-merge.ts` — captured lifecycle, branch-bound analytics dates, independent field and return-note reconciliation.
- `src/app/op-log/sync/weekly-priority-conflict.ts` — independent priority selection and exact transport patches during TASK conflict resolution.
- `src/app/op-log/sync/project-batch-conflict.ts` — admit an isolated completion and title crossing and rebase its confirmed pending upload in place.
- `src/app/features/tasks/weekly-planning/weekly-restore-action.ts` — internal replay result carrier and diagnostic codes for accepted restores.
- `src/app/features/tasks/weekly-planning/{accept-weekly-task-write,prepare-weekly-archive-reopen,weekly-restore-outcome}.ts` — shared write admission, archive reopen preparation, and validation of the captured restore.
- `src/app/features/tasks/task.service.ts` and `src/app/features/tasks/weekly-planning/{native-task-lifecycle,weekly-task.service,accept-weekly-task-write}.ts` — admit weekly close and reopen from task rows in the packaged Android Capacitor activity where the native `SafBridge` is registered. Generic and automatic weekly transitions require the shared barrier. Both transitions use the existing operation-log and archive locks, server clock, and capture confirmation.
- `src/app/op-log/apply/archive-move-{reparent,writer}.ts` and `src/app/op-log/persistence/weekly-archive-move-evidence.ts` — preserve confirmed reparenting through archive replay, archive writes and retries of the original operation.
- `src/app/op-log/apply/bulk-weekly-restore.ts` — archive projection and results scoped to the successful reducer pass.
- `src/app/root-store/meta/task-shared-meta-reducers/weekly-restore-active.ts` — exact active changes from the accepted restore result.
- `src/app/features/archive/weekly-restore-archive.ts` — archive projections and exact per-part removal by ID.
- `src/app/op-log/persistence/weekly-restore-{evidence,identity}.ts` — binds the complete set of accepted participants to the operation and its SHA-256 digest and scopes local progress to the operation log.
- `src/app/op-log/persistence/weekly-ops-freshness.ts` — transactional pruning watermark and schema-compatible read through the op-log adapter.
- `src/app/op-log/persistence/weekly-ops-freshness.service.ts` — installed baseline evidence from hydration, backup import and full SuperSync replay, weekly admission check and the local cache-write guard.
- `src/app/features/tasks/weekly-planning/weekly-sync-fuzz-profile.ts` — per-device frontier, installed basis and clock, and shared store fields routed to the current synthetic device.
- `src/app/op-log/persistence/weekly-live-projection.ts` — synchronous observation of the reduced action and the normalized task projection.
- `src/app/op-log/persistence/weekly-restore-archive-transaction.ts` — checks unfinished archive parts and verifies the checkpoint in each part's write transaction. Unresolved participants keep their copies while confirmed removals commit.
- `src/app/features/tasks/weekly-planning/weekly-task-compatibility.fork.spec.ts`
- `src/app/features/tasks/weekly-planning/weekly-restore-{plan,fingerprint}.ts` — restore participants, canonical task fingerprints and per-layer results.
- `src/app/features/tasks/weekly-planning/weekly-restore-placement.ts` — verify that inserted tasks remain in the project lists established by restore and that updated participants remain outside project sections.
- `src/app/features/section/store/project-section-task-ids.ts` — share project section cleanup between the restore reducer and the exact receipt check.
- `src/app/op-log/persistence/local-weekly-restore.ts` — finish or resume the original local restore checkpoint under the archive lock.
- `src/app/op-log/validation/weekly-planning-validation.ts` — stored weekly field validation for task slices and whole snapshots.
- `src/app/op-log/validation/weekly-task-validation.fork.spec.ts`
- `src/app/pages/config-page/config-page.component.fork.spec.ts`
- `src/app/plugins/ui/plugin-management/plugin-management.component.fork.spec.ts`
- `electron/protocol-handler.fork.test.cjs`
- `electron/journal-profile.ts` and `electron/journal-profile-binding.test.cjs` — native profile ownership and host renderer confirmation.
- `electron/tsconfig.json` — gives the fork lint project service a TypeScript project with strict null checks for the journal profile code.
- `src/app/core/util/sha256.ts` — shared SHA-256 without Angular or persistence dependencies.
- `src/app/plugins/save-confirmation/{receipt-store,save-state.service,server-clock}.ts` — receipt
  cache, committed client and value checks, server clock correction and UTC intervals.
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
- `src/app/op-log/persistence/{operation-acknowledgement,weekly-exact-upload}.ts` — transaction delegation, weekly outcome fingerprint with optional command receipt, and internal proof lookup.
- `src/app/op-log/sync/weekly-snapshot-ack.ts` — compare originating weekly task results with the sent Force Upload snapshot and verify its acknowledged server row.
- `src/app/plugins/weekly-active-upload.{fork,fixture}.spec.ts` — original weekly receipts after Force Upload and direct OPS upload.
- `src/app/op-log/persistence/weekly-exact-upload.fork.spec.ts`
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

- `src/app/op-log/sync/upload-full-state-snapshot.ts` — upload a validated full-state operation and verify weekly receipts against the accepted snapshot.
- `src/app/plugins/journal-capture-append.ts` and `journal-capture-append.fork.spec.ts` — pass the committed sequence to the journal reservation without a second storage read.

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
