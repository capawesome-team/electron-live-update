# Changelog

## [0.4.2](https://github.com/capawesome-team/electron-live-update/compare/v0.4.1...v0.4.2) (2026-12-28)


### Features

* download a file again after a lost connection or a server error ([#24](https://github.com/capawesome-team/electron-live-update/issues/24)) ([bdd2faa](https://github.com/capawesome-team/electron-live-update/commit/bdd2faae470d33c64c5358b78ddf541bb3e5375d))

## [0.4.1](https://github.com/capawesome-team/electron-live-update/compare/v0.4.0...v0.4.1) (2026-12-14)


### Bug Fixes

* do not download a bundle again after its signature failed with the same public key ([#21](https://github.com/capawesome-team/electron-live-update/issues/21)) ([dd3ecc3](https://github.com/capawesome-team/electron-live-update/commit/dd3ecc35c4ad5e3f7673a83201f4996d0fddccf8))

## [0.4.0](https://github.com/capawesome-team/electron-live-update/compare/v0.3.1...v0.4.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* `fetchLatestBundle()` returns `artifactType`, `checksum`, `downloadUrl` and `signature` only for self-hosted bundles. Use `downloadLatestBundle()` to download a bundle that is hosted on Capawesome Cloud.

### Features

* add `downloadLatestBundle` ([#16](https://github.com/capawesome-team/electron-live-update/issues/16)) ([4af2c54](https://github.com/capawesome-team/electron-live-update/commit/4af2c54f9b551be7cbbb9432479609b4f7d39cca))

## [0.3.1](https://github.com/capawesome-team/electron-live-update/compare/v0.3.0...v0.3.1) (2026-11-25)


### Bug Fixes

* log one line when no check is made during a wait ([#14](https://github.com/capawesome-team/electron-live-update/issues/14)) ([0b65d07](https://github.com/capawesome-team/electron-live-update/commit/0b65d076e59af0ecb97cc19ad816615668be1bef))

## [0.3.0](https://github.com/capawesome-team/electron-live-update/compare/v0.2.0...v0.3.0) (2026-11-24)


### ⚠ BREAKING CHANGES

* `sync()` and `fetchLatestBundle()` now reject with `REQUEST_FAILED` when the server answers the update check with an error status. `platform` is removed from `LiveUpdateEngineConfig`. `runtime` is required in `LiveUpdateEngineConfig` and must match the type of the app in Capawesome Cloud.

### Features

* use the new update check and report failed updates ([#11](https://github.com/capawesome-team/electron-live-update/issues/11)) ([341aabe](https://github.com/capawesome-team/electron-live-update/commit/341aabef95acaa53ef7c2b18c738f0fbc66422d0))


### Bug Fixes

* resolve without an update when the update check is answered with status 503 ([#13](https://github.com/capawesome-team/electron-live-update/issues/13)) ([6b9f1d2](https://github.com/capawesome-team/electron-live-update/commit/6b9f1d206cef0e185f4537250f5b9c872e261b26))

## [0.2.0](https://github.com/capawesome-team/electron-live-update/compare/v0.1.1...v0.2.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* reduce the error codes to `BUNDLE_ALREADY_EXISTS`, `BUNDLE_NOT_FOUND`, `REQUEST_FAILED` and `SYNC_IN_PROGRESS` ([#10](https://github.com/capawesome-team/electron-live-update/issues/10))

### Features

* reduce the error codes to `BUNDLE_ALREADY_EXISTS`, `BUNDLE_NOT_FOUND`, `REQUEST_FAILED` and `SYNC_IN_PROGRESS` ([#10](https://github.com/capawesome-team/electron-live-update/issues/10)) ([463248b](https://github.com/capawesome-team/electron-live-update/commit/463248bb0be3d9fb25c957b0e79f156a9c9dd9b9))
* return the custom properties of the next bundle from `sync()` ([#8](https://github.com/capawesome-team/electron-live-update/issues/8)) ([30b3911](https://github.com/capawesome-team/electron-live-update/commit/30b3911a90bbd555a8f3200d0309b7c2cbd1f002))

## [0.1.1](https://github.com/capawesome-team/electron-live-update/compare/v0.1.0...v0.1.1) (2026-10-25)


### Bug Fixes

* validate the bundle identifier in deleteBundle, setNextBundle and sync ([#3](https://github.com/capawesome-team/electron-live-update/issues/3)) ([0ea6c53](https://github.com/capawesome-team/electron-live-update/commit/0ea6c539e188f8c7c09fcc239bd1b8f88c2ab30b))

## [0.1.0](https://github.com/capawesome-team/electron-live-update/compare/v0.0.1...v0.1.0) (2026-10-05)


### ⚠ BREAKING CHANGES

* a failed boot now reverts to the default bundle instead of the last bundle that called ready(); lastSuccessfulBundleId is no longer persisted.

### Features

* add channel discovery, config overrides and harden rollback ([a640716](https://github.com/capawesome-team/electron-live-update/commit/a6407161255fd6b5a003c7f75254bc7e44f4ab1f))
* add channel discovery, config overrides and harden rollback ([77a426d](https://github.com/capawesome-team/electron-live-update/commit/77a426d0660ea2680351c6dbab8a535c394bb461))
* add manifest delta updates, channel discovery, and rolledBack event ([92ba15f](https://github.com/capawesome-team/electron-live-update/commit/92ba15fcf3c800e08447178266cafdd8cb5de4a6))
* initial implementation ([59b37f3](https://github.com/capawesome-team/electron-live-update/commit/59b37f3991e6d3ad8ec24f8d8d62917d0431f38f))
* roll back to the default bundle like the Capacitor plugin ([4483a4d](https://github.com/capawesome-team/electron-live-update/commit/4483a4d48a35add29ba78d5d66229a3ff19aa9ea))
* send the electron runtime to Capawesome Cloud ([eb3486e](https://github.com/capawesome-team/electron-live-update/commit/eb3486ed47b2c4ebd7bc26248cf176523529d3f4))


### Bug Fixes

* address review feedback (portable tests, single href param, manifest checksum verification) ([78acf3e](https://github.com/capawesome-team/electron-live-update/commit/78acf3e508f833b6d3dae65b3d25c9b573654185))
* brand-namespace default data directory and scheme ([2ba564f](https://github.com/capawesome-team/electron-live-update/commit/2ba564f92a8b66ce286f9ad36f6f3aa06738a9ed))
* **e2e:** download the Electron binary when missing ([505c437](https://github.com/capawesome-team/electron-live-update/commit/505c43733a9a027ef12f8e73eb200b5604059f79))
* **e2e:** launch Electron with --no-sandbox in tests ([3cb5ab3](https://github.com/capawesome-team/electron-live-update/commit/3cb5ab35d1843dc0a8affb47d1aea985e24c61c9))
* make rollback reloads win navigation races and harden e2e timing ([d222bf6](https://github.com/capawesome-team/electron-live-update/commit/d222bf6a398826be05a8677ef9bd41603f21bfd7))
* retry file operations on Windows lock errors and unpoison the state write queue ([b14925d](https://github.com/capawesome-team/electron-live-update/commit/b14925d82681d191ca95f3034bf6fdcb47251e5c))
* verify reused delta files and reject empty integrity headers ([2ea1071](https://github.com/capawesome-team/electron-live-update/commit/2ea1071ae44603b90d286f6165c64091a1fe825e))

## @capawesome/electron-live-update
