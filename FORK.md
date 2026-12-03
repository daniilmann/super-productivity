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

| Platform | Value |
|---|---|
| macOS `appId` and `mac.appId` | `io.github.daniilmann.sptelos` |
| Display name (`productName`) | `SP Telos` |
| Packaged `name` (data folder) | `superProductivityTelos` |
| Android `applicationId`, shortcut `targetPackage` | `io.github.daniilmann.sptelos` |

## Changes to upstream files

Every change to an upstream file is listed here with its kind and its check.
Kinds: permanent (committed), build-time substitution (not committed), removal.

| # | Change | Upstream files | Kind | Check |
|---|---|---|---|---|
| 1 | Upstream workflows | `.github/workflows/` | removal | gate guard: only the workflows listed below exist. Upstream tool tests that read removed workflows are skipped in the upstream lint chain: `fork/run-upstream-lint.mjs` |
| 2 | `LAUNCH_MODE=2` | `android/app/app_config.properties` | permanent | `fork/android-files.test.mjs` |
| 3 | `version` | `package.json`, `packages/plugin-api/package.json` | build-time substitution | `fork/apply-identity.mjs`; release artifacts |
| 4 | `applicationId`, `versionCode`, `versionName`; `targetPackage` of the three shortcuts | `android/app/build.gradle`; `android/app/src/main/res/xml/shortcuts.xml` | build-time substitution | `fork/apply-identity.mjs --check` in the gate; APK manifest check |
| 5 | `appId`, `mac.appId`, `productName`, `extraMetadata.name`, ad-hoc signature | none (overlay `fork/electron-builder.fork.yaml`) | build-time substitution | DMG artifact check |
| 6 | No app data in Google cloud backup: every storage domain excluded as a whole | `android/app/src/main/res/xml/backup_rules.xml` (Android 7–11), `android/app/src/main/res/xml/data_extraction_rules.xml` (`cloud-backup`, Android 12+) | permanent | `fork/android-files.test.mjs`; APK check `fork/check-apk-backup.mjs` |
| 7 | Disable upstream release checks for every setting and entry point | `src/app/core/update-check/is-update-check-possible.util.ts`; `src/app/core/update-check/update-check.service.ts`; `src/app/core/update-check/update-check.service.spec.ts` (removed superseded test) | permanent; removal | `src/app/core/update-check/update-check.service.fork.spec.ts`; `src/app/pages/config-page/config-page.component.fork.spec.ts`; packaged app check |
| 8 | Hide Remove for the protected product plugin ID | `src/app/plugins/ui/plugin-management/plugin-management.component.ts`; `src/app/plugins/ui/plugin-management/plugin-management.component.html` | permanent | `src/app/plugins/ui/plugin-management/plugin-management.component.fork.spec.ts` |
| 9 | Remove task-writing URL actions (`create-task`, `complete-task`, `task-toggle-start`); preserve UI actions and OAuth | `src/app/features/tasks/util/parse-app-uri-task-action.ts`; `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.ts`; `src/app/core/app-url-open-router.ts`; `electron/protocol-handler.ts`; `android/app/src/main/AndroidManifest.xml`; `src/app/features/tasks/util/parse-app-uri-task-action.spec.ts` and `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.spec.ts` (removed superseded tests); `src/app/core/app-url-open-router.spec.ts` and `electron/protocol-handler.test.cjs` (superseded test blocks removed); `tools/verify-android-url-hosts.test.js` (superseded test block replaced) | permanent; removal | `src/app/features/tasks/util/parse-app-uri-task-action.fork.spec.ts`; `src/app/features/tasks/app-uri-actions/app-uri-task-actions.service.fork.spec.ts`; `src/app/core/app-url-open-router.fork.spec.ts`; `electron/protocol-handler.fork.test.cjs`; `tools/verify-android-url-hosts.test.js`; packaged app checks |
| 10 | Confirm acknowledged plugin data for the current client and exact value bytes, tracking pending commits by operation and binding iframe replies to the requesting document | `src/app/op-log/persistence/operation-log-store.service.ts`; `src/app/op-log/persistence/acknowledge-operations.util.ts`; `src/app/op-log/sync/operation-log-download.service.ts`; `src/app/core/util/client-id.service.ts`; `packages/plugin-api/src/types.ts`; `src/app/plugins/plugin-api.ts`; `src/app/plugins/plugin-bridge.service.ts`; `src/app/plugins/plugin-user-persistence.service.ts`; `src/app/plugins/util/plugin-data-codec.ts`; `src/app/plugins/util/plugin-iframe.util.ts`; `src/app/plugins/util/unknown-plugin-api-member.util.ts`; `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts`; `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.integration.spec.ts` | permanent | `operation-log-store.save-confirmation.fork.spec.ts`; `save-state.service.fork.spec.ts`; `plugin-iframe.save-confirmation.fork.spec.ts`; per-device clock correction in SyncFuzz; `supersync-save-confirmation.fork.spec.ts` |
| 11 | Keep web sync settings bound to an exclusively owned local area and confirm SuperSync credentials before admitting exchange | `src/main.ts`; `src/app/imex/sync/sync-config.service.ts`; `src/app/imex/sync/dialog-sync-cfg/dialog-sync-cfg.component.ts`; `src/app/imex/sync/super-sync-connect/super-sync-connect.service.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts` | permanent | `src/app/imex/sync/journal-profile-admission.fork.spec.ts`; `e2e/tests/sync/supersync-profile-binding.fork.spec.ts` |
| 12 | Declare the optional journal profile V1 contract in `packages/plugin-api/src/journal-profile.ts` | `packages/plugin-api/src/types.ts`; `packages/plugin-api/src/index.ts` | permanent | Plugin API typecheck and local package declarations |
| 13 | Stage verified web settings and preserve ordinary provider configuration | `src/app/imex/sync/sync-config.service.ts`; `src/app/op-log/sync-providers/{credential-store,provider-manager}.service.ts`; `packages/sync-providers/src/super-sync/super-sync.ts`; `src/assets/i18n/en.json`; generated `src/app/t.const.ts` | permanent | `src/app/imex/sync/web-journal-settings.service.fork.spec.ts` |
| 14 | Bind journal capture to the durable append of its NgRx action and settle old-area reservations before a web profile transition | `src/app/op-log/capture/operation-log.effects.ts`; `src/app/plugins/plugin-user-persistence.service.ts` | permanent | `journal-profile-storage.fork.spec.ts`; `journal-profile-adapter.fork.spec.ts`; `web-journal-append-reservations.fork.spec.ts` |
| 15 | Acquire the singleton lock in the effective Electron profile and confirm the packaged renderer's persistent session at the entry file or its Angular hash route directory | `electron/main.ts`; `electron/start-app.ts`; `electron/user-data-dir.ts`; `electron/main-window.ts`; `electron/preload.ts`; `electron/electronAPI.d.ts`; `electron/shared-with-frontend/ipc-events.const.ts` | permanent | `electron/journal-profile-binding.test.cjs`; `electron/user-data-dir.test.cjs`; packaged app launch check |
| 16 | Hide the main window on macOS window close and retain the profile until explicit Quit | `electron/main-window.ts` | permanent | packaged app close and reopen check |
| 17 | Register each live Telos editor document and forward its journal context separately from the existing plugin message | `src/app/plugins/{plugin-api,plugin-bridge.service,plugin-runner}.ts`; `src/app/plugins/ui/plugin-index/plugin-index.component.ts`; `src/app/plugins/util/plugin-iframe.util.ts` | permanent | `journal-plugin-runtime.fork.spec.ts`; `journal-plugin-legacy.fork.spec.ts` |
| 18 | Load web profile settings outside the initial bundle and keep the settings save provider available to the sync form | `src/main.ts`; `src/app/imex/sync/sync-config.service.ts` | permanent | production and productionWeb bundle budgets; `web-journal-settings.setup.fork.spec.ts` |
| 19 | Restore one optimistic journal entry after a proven aborted append | `src/app/plugins/store/plugin-user-data.reducer.ts` | permanent | `journal-profile-adapter.fork.spec.ts` |
| 20 | Load the desktop journal profile after packaged Electron confirms ownership and keep draft access available during an ordinary sync pause | `src/main.ts` | permanent | `journal-paused-drafts.fork.spec.ts`; production and productionWeb bundle budgets |
| 21 | Retire queued work at the journal profile pause, settle active exchange and appends before replacement, and recheck the same profile when the connection returns | `src/app/imex/sync/{background-exit-sync,encryption-password-change,super-sync-devices,super-sync-restore,sync-wrapper}.service.ts`; `src/app/imex/sync/sync.effects.ts`; `src/app/op-log/backup/backup.service.ts`; `src/app/op-log/core/types/sync-results.types.ts`; `src/app/op-log/sync-providers/provider-manager.service.ts`; `src/app/op-log/sync/{immediate-upload,operation-log-download,operation-log-upload,sync-cycle-guard,ws-triggered-download}.service.ts` | permanent | `web-journal-ordinary-exchange.fork.spec.ts`; sync and backup specs |
| 22 | Resume the saved SuperSync connection from Sync Settings after the owner has checked the backup and local data, then wait for the first confirmed sync before accepting journal entries | `src/app/imex/sync/dialog-sync-cfg/dialog-sync-cfg.component.{ts,html}`; `src/app/imex/sync/sync-config.service.ts`; `src/assets/i18n/en.json`; generated `src/app/t.const.ts` | permanent | `journal-profile-review.fork.spec.ts`; `dialog-sync-cfg.component.spec.ts` |
| 23 | Share initialization between startup and the plugin route in `PluginService`, which owns discovery and activation, so a second discovery cannot replace the instance held by an open journal iframe | `src/app/plugins/plugin.service.ts` | permanent | `plugin-initialization.fork.spec.ts` |
| 24 | Restore journal service state for each simulated device; verify ordinary WebDAV sync after saving settings in an unbound profile without reading the SuperSync cursor; supply dialog state for WebDAV and LocalFile fixtures | `src/app/op-log/testing/integration/sync-fuzz/sync-fuzz-harness.ts` | permanent | `journal-device-state.fork.spec.ts`; `web-journal-settings.service.fork.spec.ts`; `web-journal-ordinary-exchange.fork.spec.ts` |
| 25 | Wait for web startup before enabling the advanced controls in the idle-time browser fixture | `e2e/tests/settings/idle-min-time-9349.spec.ts` | permanent test | Chromium validation of the minimum value and persistence after reload |

## Upstream change budget

In the fast gate, each changed upstream file may add at most this many lines against the pinned upstream base; deleted lines do not count, and new fork files are not counted. Binary changes to upstream files and replacements with symbolic links cannot be measured by this budget and fail the gate. Edit the number below to change the budget; the gate reads it from here. Raising the budget requires the repository owner's approval.

The heading must start at the beginning of a line, followed by a paragraph and exactly one fenced `json` block. Only ordinary text paragraphs may follow the block. The block must contain an object with the sole key `maxAddedLinesPerFile`, whose value is an integer ≥ 0. HTML comments in this policy section or a repeated key fail the gate. A change to the number in a branch produces a gate warning.

```json
{"maxAddedLinesPerFile": 20}
```

## Reworked upstream files

These upstream files are reworked under the fork's design rules; each listed file is exempt from the line budget and is linted as a whole by the fork lint (`eslint.fork.config.js`) from then on. The task that reworks a file adds its entry. When a listed file is renamed upstream during a move to a new upstream tag, its path is updated in the same task. An entry is removed only with the repository owner’s confirmation or when the file is removed from upstream during a move to a new upstream tag.

The heading must start at the beginning of a line, followed by a paragraph and exactly one fenced `json` block. Only ordinary text paragraphs may follow the block. The block must contain an array of unique paths to existing `*.ts`, `*.tsx`, `*.js`, or `*.mjs` files. HTML comments in this policy section, duplicate paths, other file types, and missing files fail the gate. A change to the list in a branch produces a gate warning.

```json
[]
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
- Release assets: `superProductivityTelos-arm64.dmg`, `superProductivityTelos-fdroid.apk`,
  `super-productivity-plugin-api-<version>.tgz`, `superProductivityTelos-web.zip`.

## Fork-only files

- `FORK.md`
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
- `src/app/op-log/testing/integration/sync-fuzz/journal-device-state.fork.spec.ts` — pending appends across device turns and restart.
- `src/app/plugins/util/plugin-iframe.save-confirmation.fork.spec.ts`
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
