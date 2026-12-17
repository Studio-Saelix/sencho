# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.99.0](https://github.com/Studio-Saelix/sencho/compare/v0.98.7...v0.99.0) (2026-12-17)


### Highlights

<!-- highlights-hash: 45826685561132f5 -->

Fleet management now handles Pilot credentials directly in node management. Nodes that need re-enrolment or a pin are surfaced instead of failing silently. The keyring also names every variable that supplies a removed pin.

Stack and project handling got stricter about shared and moved folders. Updates and deploys are refused when the Compose project belongs to another folder, and an up that would replace a removed folder's container is blocked. Teardown keeps volumes when a claimant cannot be read, a leftover one-off no longer blocks a project delete, and take-down plus scheduled actions are guarded on shared projects. Creation deploy operations are now locked, and a managed stack whose project directory sits outside its folder can be deleted.

The app store guards custom registry outbound targets and validates template environment variables, and auxiliary check failures are shown rather than hidden. Blueprint deployment counts come from a single grouped query, and invalid editor fields are marked and linked to their errors. Drift and stack Anatomy each show one toned answer when the update check is unavailable, and the mesh view distinguishes an unavailable status from a confirmed outage.

On the UI side, sheet tabs have proper tabpanel semantics and keyboard navigation, and segmented controls, rollback buttons, checkboxes, the file tree clear-filter button, and the bulk-select row checkbox all get 44px touch targets on phones. Node card names stay clear of the corner pin, native selects use the control surface, and skeletons appear after a short delay. The community support card ships patched DOMPurify with focus and reservation restored.

Retiring a hub operator key now tells you who still accepts it. Fleet shows, per node, whether each retired key is refused, waiting for the node, cannot be enforced, or not reported. Retiring a key while any node is not enforcing now needs an explicit acknowledgement: the retire call answers 409 with the list of nodes until the request carries acknowledgeUnenforcedNodes set to true, so scripts that retire keys must add that field. A key that every node already refuses retires as before. The 0.98.7 release notes have been corrected to say that a hub key retirement is enforced only by Pilot 0.98.7 and later, and that older Pilots and proxy nodes keep accepting a retired key until they are upgraded or you remove the retired pin on the node.

A scan result is no longer a clean bill of health for software it did not read. Scans state what they cover (OS and language packages the image describes) and what they miss (software built from source or copied into the runtime). An image whose scan read no packages, or whose scan came from a node that does not report coverage, reads "Not verified" instead of "No known vulns", in the scan drawer, Images list, phone list, history, severity filter and the App Store tile. The App Store tile is computed by the node serving the template list, so a node older than 0.99.0 still reports "clean" there. The published VEX describes Sencho's own supply chain, not your scans.

Secrets are encrypted at rest in more places. Deploy webhook secrets, cloud backup S3 access keys, notification channel URLs (Discord, Slack, ntfy and webhook URLs carry bearer tokens), the license key and the instance signing secret are now encrypted with the instance data key on first boot. The migration is forward-only, safe to interrupt and repeatable, and legacy plaintext stays readable until migrated. Sessions, API tokens, node tokens and Pilots keep working across the upgrade: the signing secret is wrapped, not changed.

Downgrade warning: after the migration, going back to an older release breaks deploy webhook verification, cloud backup access and notification delivery on migrated rows, signs every user out, and leaves the license showing as paid and active only until its next validation. That validation sends the encrypted string to the license service, which does not recognise it as a key, so the validation may fail; nothing is exposed by the send because the value is ciphertext. The way back is to restore the data directory from a pre-upgrade backup together with its encryption key. Take a data-directory backup before upgrading and do not downgrade without it. The connection test on an older release may still report success against a server that does not check credentials; only real traffic proves the key.

A database restored without its encryption.key now refuses to start, with an error that names the key, because the instance signing secret cannot be opened. Restore the key that belongs to the database, then start again.

The Docker socket authority boundary is now stated in the security reference: what Sencho can do with the socket, who holds that authority, what roles, Compose Doctor, policy packs and scan policies do and do not constrain, what a compromised instance reaches, and what to do about it.

The bundled Docker Compose plugin is v5.8.1 and the recovery helper's restic is 0.20.0. A repository created with the earlier restic stays readable, restorable and prunable, and the earlier helper can still read what the new one writes. The recovery helper image is about 10 MB larger.

CI and release workflows are hardened: Actions are pinned by commit, Scorecard runs with narrower permissions, and every workflow file is now checked by actionlint.

Not in 0.99.0 (listed so nobody assumes it): proxy nodes still do not receive hub key retirements until 0.99.1; the full control-plane threat model is next release.

### Added

* **fleet:** move Pilot credentials into node management ([#2485](https://github.com/Studio-Saelix/sencho/issues/2485)) ([ae49c94](https://github.com/Studio-Saelix/sencho/commit/ae49c9460ad7f76f7024b0fa98b0c1afc26f18fd))
* **fleet:** show whether each retired hub key is still accepted on a node ([#2530](https://github.com/Studio-Saelix/sencho/issues/2530)) ([ad77d39](https://github.com/Studio-Saelix/sencho/commit/ad77d39461610dbfa6c23475ee3ba1ef5258a269))
* **fleet:** surface Pilot nodes needing re-enrolment or a pin ([#2488](https://github.com/Studio-Saelix/sencho/issues/2488)) ([943cd91](https://github.com/Studio-Saelix/sencho/commit/943cd917ee56e920b28fef811257b322f384a26f))
* **operator-trust:** show which nodes still accept a retired hub key and ask before retiring it ([#2531](https://github.com/Studio-Saelix/sencho/issues/2531)) ([642218e](https://github.com/Studio-Saelix/sencho/commit/642218e515469ec134e92336fdd3e1f54d97663f))


### Fixed

* **app-store:** guard custom registry outbound targets and validate template env vars ([#2502](https://github.com/Studio-Saelix/sencho/issues/2502)) ([77ea5bd](https://github.com/Studio-Saelix/sencho/commit/77ea5bdffa3db0ed3edec4b5720120df7ebf08cc))
* **app-store:** show auxiliary check failures ([#2499](https://github.com/Studio-Saelix/sencho/issues/2499)) ([937326c](https://github.com/Studio-Saelix/sencho/commit/937326c1b33b48e844a0d578892cbf4b8172ed22))
* **blueprints:** aggregate deployment counts in a single grouped query ([#2506](https://github.com/Studio-Saelix/sencho/issues/2506)) ([c8163bf](https://github.com/Studio-Saelix/sencho/commit/c8163bfa94bd596f0e1a5dad5c7b6810db542916))
* **blueprints:** mark invalid editor fields and link them to their errors ([#2512](https://github.com/Studio-Saelix/sencho/issues/2512)) ([a25fd2c](https://github.com/Studio-Saelix/sencho/commit/a25fd2cae7d397e32e0bd7c0d6e2d28fb8b90384))
* **community-support:** restore card focus and reservation, ship patched DOMPurify ([#2487](https://github.com/Studio-Saelix/sencho/issues/2487)) ([24b9dc7](https://github.com/Studio-Saelix/sencho/commit/24b9dc70ac623942565cd9cad062c5880dd4726c))
* **dashboard:** drop unused configuration tier and coalesce deploy logs ([#2507](https://github.com/Studio-Saelix/sencho/issues/2507)) ([ffb44d6](https://github.com/Studio-Saelix/sencho/commit/ffb44d6ef46a444577ca570b07eadd833327315b))
* **docker:** move the Node base image to 26.15.0 for security fixes ([#2548](https://github.com/Studio-Saelix/sencho/issues/2548)) ([e05ee6a](https://github.com/Studio-Saelix/sencho/commit/e05ee6a126d7bb6d8f77d89afd972ac8580325ec))
* **docker:** rebuild recovery helper on Go 1.27.5 and raise x/net floor ([#2540](https://github.com/Studio-Saelix/sencho/issues/2540)) ([8850d00](https://github.com/Studio-Saelix/sencho/commit/8850d0000b93366a7faf99137d249bfc1391212d))
* **docker:** rebuild the bundled Compose plugin from v5.8.1 ([#2526](https://github.com/Studio-Saelix/sencho/issues/2526)) ([557f11e](https://github.com/Studio-Saelix/sencho/commit/557f11ec0a7e4bd9c718f8cab1d2313aa06287a5))
* **drift:** show one toned answer on the Drift tab ([#2510](https://github.com/Studio-Saelix/sencho/issues/2510)) ([787b9f4](https://github.com/Studio-Saelix/sencho/commit/787b9f405e848e4cd8f726c808d484d28cbe39d8))
* **files:** offer named-volume roots only to administrators ([#2490](https://github.com/Studio-Saelix/sencho/issues/2490)) ([02a26d7](https://github.com/Studio-Saelix/sencho/commit/02a26d7125bf89a184acbc8148b9d7088e906838))
* **fleet:** confirm a remote node update before it starts ([#2518](https://github.com/Studio-Saelix/sencho/issues/2518)) ([c7644ce](https://github.com/Studio-Saelix/sencho/commit/c7644ce58ed5f1a4f7f9fbba968deb5579ab5188))
* **fleet:** derive proxy trust from the capability probe ([#2483](https://github.com/Studio-Saelix/sencho/issues/2483)) ([49eb427](https://github.com/Studio-Saelix/sencho/commit/49eb427dc1cb5baebe406b6d9e1a802f3a884181))
* **fleet:** report honest status, failure and bulk results in Pilot credentials ([#2495](https://github.com/Studio-Saelix/sencho/issues/2495)) ([038d721](https://github.com/Studio-Saelix/sencho/commit/038d721fa7b68420160ca016c9ddf28bf8d957e7))
* **fleet:** use duration tokens on usage bars and fit the readiness node matrix at 1280px ([#2516](https://github.com/Studio-Saelix/sencho/issues/2516)) ([02a67bc](https://github.com/Studio-Saelix/sencho/commit/02a67bc9c8e3fbb45811dfa31a3fd6d5f8650193))
* **frontend:** polish alerts, tooltip cap, terminal log, and modal description ([#2503](https://github.com/Studio-Saelix/sencho/issues/2503)) ([fac4131](https://github.com/Studio-Saelix/sencho/commit/fac41319641c9cd892140936c7b27145891f8297))
* **gitops:** open a Blueprint row on its Blueprint sheet and drop empty Inline Blueprint rows ([#2513](https://github.com/Studio-Saelix/sencho/issues/2513)) ([270fdbb](https://github.com/Studio-Saelix/sencho/commit/270fdbb53749170a3d601c11013aeea3ea89f209))
* **keyring:** name every variable that supplies a removed pin ([#2493](https://github.com/Studio-Saelix/sencho/issues/2493)) ([da5df7f](https://github.com/Studio-Saelix/sencho/commit/da5df7fbc610ffcbe20a0191bbc83f572d08b742))
* **labels:** include structured policy block details ([#2500](https://github.com/Studio-Saelix/sencho/issues/2500)) ([39dc07b](https://github.com/Studio-Saelix/sencho/commit/39dc07bf7b7a0aa5b4e86d8988a94125192e4c24))
* **labels:** show load errors and pre-validate label names ([#2504](https://github.com/Studio-Saelix/sencho/issues/2504)) ([261006c](https://github.com/Studio-Saelix/sencho/commit/261006c448ce7483a1e043144dfeb175d9aa30f7))
* **mesh:** distinguish unavailable status from confirmed outages ([#2501](https://github.com/Studio-Saelix/sencho/issues/2501)) ([28944e3](https://github.com/Studio-Saelix/sencho/commit/28944e3a6d5414b967e0d53269d9bda57679d2b9))
* **notifications:** encrypt channel URLs that embed bearer tokens at rest ([#2536](https://github.com/Studio-Saelix/sencho/issues/2536)) ([d787af4](https://github.com/Studio-Saelix/sencho/commit/d787af4b3eb78156ef4aa0fbe2a77ab49c1e5ede))
* **prune:** invalidate node caches after legacy and scheduled prunes ([#2496](https://github.com/Studio-Saelix/sencho/issues/2496)) ([aca7419](https://github.com/Studio-Saelix/sencho/commit/aca7419e323a163dcfae1630b364881a75fca523))
* **resources:** say when scan results fail to load and offer Retry on the Images tab ([#2519](https://github.com/Studio-Saelix/sencho/issues/2519)) ([27448c1](https://github.com/Studio-Saelix/sencho/commit/27448c1a9098e35be58d02357260ee5260924233))
* **security:** encrypt deploy webhook secrets and backup access keys at rest ([#2533](https://github.com/Studio-Saelix/sencho/issues/2533)) ([be2de74](https://github.com/Studio-Saelix/sencho/commit/be2de74eaf15ac4bbb35679cfa02fed61fd79c8e))
* **security:** encrypt the signing secret and license key at rest ([#2539](https://github.com/Studio-Saelix/sencho/issues/2539)) ([b52489c](https://github.com/Studio-Saelix/sencho/commit/b52489cd4891a546028a5a2acc22434edfeffe31))
* **security:** state what a scan covers and never show an unread image as clean ([#2528](https://github.com/Studio-Saelix/sencho/issues/2528)) ([41d87d2](https://github.com/Studio-Saelix/sencho/commit/41d87d265d8bde68cee5e327d2ee4733f71f6303))
* **stack:** keep one toned block on the Anatomy tab when the update check is unavailable ([#2508](https://github.com/Studio-Saelix/sencho/issues/2508)) ([8aada5d](https://github.com/Studio-Saelix/sencho/commit/8aada5d54d7f6f8ccfa72852d76cc3d776319b15))
* **stacks:** delete a managed stack whose project directory is outside its folder ([#2474](https://github.com/Studio-Saelix/sencho/issues/2474)) ([08a1e52](https://github.com/Studio-Saelix/sencho/commit/08a1e52c604a21aad8f621e5593d896bf09189ba))
* **stacks:** guard take-down and scheduled actions on shared projects ([#2489](https://github.com/Studio-Saelix/sencho/issues/2489)) ([3a53de8](https://github.com/Studio-Saelix/sencho/commit/3a53de8650a0825f66c161c3113c88d57cb5d1dd))
* **stacks:** keep a removed original's running container claim ([#2482](https://github.com/Studio-Saelix/sencho/issues/2482)) ([8c61da5](https://github.com/Studio-Saelix/sencho/commit/8c61da59bfc8fa499b2d2232b0ce97a341770535))
* **stacks:** keep volumes when a teardown claimant cannot be read ([#2476](https://github.com/Studio-Saelix/sencho/issues/2476)) ([b1cb032](https://github.com/Studio-Saelix/sencho/commit/b1cb0328e15f02b5753d7268a90ba235eb9784c9))
* **stacks:** let a leftover one-off stop blocking a project delete ([#2494](https://github.com/Studio-Saelix/sencho/issues/2494)) ([4a331b1](https://github.com/Studio-Saelix/sencho/commit/4a331b1823a9be0025444563230b1cc17fe0802a))
* **stacks:** lock creation deploy operations ([#2497](https://github.com/Studio-Saelix/sencho/issues/2497)) ([1c3a2d3](https://github.com/Studio-Saelix/sencho/commit/1c3a2d3922372ef63f039865931deea50ad78d52))
* **stacks:** name unresolved stacks and answer volume cleanup consistently ([#2478](https://github.com/Studio-Saelix/sencho/issues/2478)) ([f021f2c](https://github.com/Studio-Saelix/sencho/commit/f021f2cac9620eb99356bb7f9ae0a53e952eed89))
* **stacks:** refuse an up that would replace a removed folder's container ([#2484](https://github.com/Studio-Saelix/sencho/issues/2484)) ([cc7c465](https://github.com/Studio-Saelix/sencho/commit/cc7c465a2eba454ac6552b07d30b98bb29e31ed0))
* **stacks:** refuse update or deploy on another folder's Compose project ([#2473](https://github.com/Studio-Saelix/sencho/issues/2473)) ([3809461](https://github.com/Studio-Saelix/sencho/commit/38094613f1ad2f303f2e28e519a38242b6ca3bed))
* **ui:** add tabpanel semantics and keyboard navigation to sheet tabs ([#2511](https://github.com/Studio-Saelix/sencho/issues/2511)) ([774434a](https://github.com/Studio-Saelix/sencho/commit/774434a584ac879a08a78d23e40c47452d857bb7))
* **ui:** give segmented controls, rollback buttons and checkboxes a 44px touch target on phones ([#2520](https://github.com/Studio-Saelix/sencho/issues/2520)) ([d4070cc](https://github.com/Studio-Saelix/sencho/commit/d4070cc1bbc5d5e1eecbcc0ffe9f7840eeebced0))
* **ui:** give the file tree clear-filter button a 44px touch target on phones ([#2523](https://github.com/Studio-Saelix/sencho/issues/2523)) ([f057417](https://github.com/Studio-Saelix/sencho/commit/f057417de7826945d384909dcbf084a89288e196))
* **ui:** keep node card names clear of the corner pin and use control surface on native selects ([#2515](https://github.com/Studio-Saelix/sencho/issues/2515)) ([4bd13bb](https://github.com/Studio-Saelix/sencho/commit/4bd13bb13b929e134a1da2a42656b1fbedeca165))
* **ui:** keep the bulk-select row checkbox fully tappable on phones ([#2532](https://github.com/Studio-Saelix/sencho/issues/2532)) ([2ee5259](https://github.com/Studio-Saelix/sencho/commit/2ee5259e4fe8f51d728f6635b096793c99504838))
* **ui:** show layout-matched skeletons after a short delay and state Declared in Compose once ([#2521](https://github.com/Studio-Saelix/sencho/issues/2521)) ([8dbad60](https://github.com/Studio-Saelix/sencho/commit/8dbad605b2b17028948e5023a9ad6a5e008cd381))
* **ui:** use busy buttons in Snapshot Vault settings and add Retry to the stack footer ([#2517](https://github.com/Studio-Saelix/sencho/issues/2517)) ([d8d5e48](https://github.com/Studio-Saelix/sencho/commit/d8d5e48159f2c76d9bfaad6803b39ae954b0e1fc))

