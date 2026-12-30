# Changelog

## Unreleased

### Features

* **toolpath:** move quote uploads to async pg-boss queue workers with background report polling

## [1.11.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.11.0...v1.11.1) (2026-12-30)


### Bug Fixes

* **contacts:** hide Discord IDs from the contacts list ([#217](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/217)) ([253c67c](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/253c67c5505c91ee03fe368af0a5d0a6ca96f266))
* **lists:** attach a responsive toolbar to orders, quotes, customers and vendors ([#219](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/219)) ([33d6eae](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/33d6eaef9128dfa0e0d6550ffd97b01e943ca1c8))
* **vendors:** condense list controls into a responsive toolbar ([#216](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/216)) ([cd0a2ae](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/cd0a2ae4320e0efd89b54f0f841b2d4bfdf6bef5))

## [1.11.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.10.0...v1.11.0) (2026-12-21)


### Features

* **organizations:** switch to shared customer and vendor accounts with rollback support ([#213](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/213)) ([a90ab73](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/a90ab73bd0799e6e88c53dbceb9b101e9a021f78))

## [1.10.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.9.2...v1.10.0) (2026-12-20)


### Features

* **tables:** drop View action columns; click the row to open it ([#211](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/211)) ([476efa5](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/476efa5f50ffe99de1cc4de8ee80ee4ffbbf0b42))

## [1.9.2](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.9.1...v1.9.2) (2026-12-18)


### Bug Fixes

* **quotes:** pin RFQ and Draft quotes to the top of the quotes list ([#209](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/209)) ([7d91614](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/7d91614095f5087bfdb2ef93c7634b07c3f6287d))

## [1.9.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.9.0...v1.9.1) (2026-12-18)


### Bug Fixes

* **invoices:** keep delivery date on paid invoice PDF preset ([#207](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/207)) ([85e9fbc](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/85e9fbc7b0e89e0b8c31845e12067ad7636d3449))

## [1.9.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.7...v1.9.0) (2026-12-18)


### Features

* **cutover:** Shadow part 1 — schema, Sync, Check, stage row, status page, review list ([#196](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/196) step 2) ([#204](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/204)) ([da7d2f4](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/da7d2f4dd408dc17dc37e70ca27c3f699fb90f57))


### Bug Fixes

* **deps:** update cross-spawn and ws and backport React Router path matching fix ([#205](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/205)) ([d13ce47](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/d13ce47c4f98b63069c76b8197e68bcef564459b))

## [1.8.7](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.6...v1.8.7) (2026-11-18)


### Bug Fixes

* **auth:** staff gate and deny-by-default authorize() seam ([#196](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/196) step 1) ([#199](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/199)) ([18541e7](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/18541e7c82f7230ceac692c24f68bbbe669f4d02))

## [1.8.6](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.5...v1.8.6) (2026-11-16)


### Bug Fixes

* **quotes:** replace stale Stripe payment link when quote total changes ([#197](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/197)) ([716e6eb](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/716e6eb0f4e62c247b5e4ec9f8bfaeb0f9881b91))

## [1.8.5](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.4...v1.8.5) (2026-11-02)


### Bug Fixes

* **quote-pdf:** redesign parts table, per-page footer, NDA marker ([#192](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/192)) ([1967050](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/1967050221d09b8491d5ba60960e9b04cab9a749))

## [1.8.4](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.3...v1.8.4) (2026-10-28)


### Bug Fixes

* **rfq-intake:** support WordPress manifest v3 ([#190](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/190)) ([8d6c3cc](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/8d6c3ccd8a726de607d7f9a9146b5cfd1230c342))

## [1.8.3](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.2...v1.8.3) (2026-10-23)


### Bug Fixes

* **email:** quote received acknowledgments and toTemplate ([#186](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/186)) ([#187](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/187)) ([8c80c70](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/8c80c7069cc815073464c910f54646108004bb8e))

## [1.8.2](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.1...v1.8.2) (2026-10-21)


### Bug Fixes

* (rfq-intake): manifest v2 import and faster receipt scan in dev ([#184](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/184)) ([b6c7905](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/b6c7905a0c6c2ceb81eca5f2b7aa4e148e923f7f))

## [1.8.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.8.0...v1.8.1) (2026-10-20)


### Bug Fixes

* **job-board:** Discord posting, admin settings, and order UX ([#183](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/183)) ([a8d81f7](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/a8d81f75ee1531c5ff7a3b706e92da55c7a7529d))
* read part asset admin flag from _protected+ layout match ([#179](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/179)) ([7ec65b7](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/7ec65b7944aaaf7c01ceed2f8cf4b8aaed8273a9))

## [1.8.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.7.2...v1.8.0) (2026-10-08)


### Features

* customer matching at RFQ intake and Customer merge tool ([#177](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/177)) ([#178](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/178)) ([97dd0e9](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/97dd0e9215ee81b7e795de19d1af42c777313d07))


### Bug Fixes

* add WordPress RFQ intake pipeline ([#163](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/163)) ([#171](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/171)) ([9053a2b](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/9053a2b8d12115f65ce3745c1af957d6c8b4be51))
* **docker:** worker health endpoint and role-aware healthcheck ([#176](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/176)) ([071b465](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/071b465034c285dc904d9671a9f62b7410b264e2))
* Remove Toolpath v0 API integration ([#172](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/172)) ([d9699aa](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/d9699aae1be5eaff10e8e8fbb3f392cd8a6f0791))
* **rfq-intake:** webhook responses, dedicated intake bucket, drop staging smoke ([#174](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/174)) ([a9b56d0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/a9b56d0ed56b8373f8a12b4fd6ed44157c378610))

## [1.7.2](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.7.1...v1.7.2) (2026-08-22)


### Bug Fixes

* **s3:** sanitize filenames in signed metadata ([b3b31f9](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/b3b31f91469feae0ad29154789863a801dac546f))

## [1.7.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.7.0...v1.7.1) (2026-08-19)


### Bug Fixes

* Add source quote link on order detail page ([3e183cf](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/3e183cf1890236e0796012f6feedfd5a50f6b6b5))

## [1.7.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.6.3...v1.7.0) (2026-07-22)


### Features

* **orders:** order confirmations and customer POs ([#154](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/154)) ([e993ac5](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/e993ac59a365265f82d7494a88c48af17dbd5d4b))


### Bug Fixes

* **docker:** include env.server.ts in production image for migrate ([97307a0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/97307a0dde5cb147df3d95e320df1e58735066ad))
* imlement *_FILE based variables ([#153](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/153)) ([bdfba5e](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/bdfba5e9f98d7a3c02352dab3c6606b909a65b42))

## [1.6.3](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.6.2...v1.6.3) (2026-07-17)


### Bug Fixes

* crm fixes and new feat ([21d25c8](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/21d25c8b18a2a92c6b5b0a1c18c199c796854b23))

## [1.6.2](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.6.1...v1.6.2) (2026-07-11)


### Bug Fixes

* **crm:** Add CRM-lite functionality ([ac4132c](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/ac4132c1e34aa0568e292bd45eaae9b1c8775bf4))

## [1.6.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.6.0...v1.6.1) (2026-07-07)


### Bug Fixes

* add tracking/shipping information to orders ([cbc98b1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/cbc98b15e9679e347b68d99c2fa4ecb8ab9850c9))

## [1.6.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.5.0...v1.6.0) (2026-07-06)


### Features

* **customers:** add sorting and quote history ([1517b85](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/1517b85765d1e41fa6b32466d05cfbfee1307406))
* **quotes:** add Toolpath upload workflow ([b666ef5](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/b666ef5f5e9a0d091f4f8266841c4e42228aed9c))
* **quotes:** integrate Toolpath API upload and report links ([6e749bd](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/6e749bda2059b2cb3f70f759aca245795e7c6afd))
* **schema:** add toolpath fields to quote parts ([12a5dae](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/12a5dae9a11169c05ca1f01a3b76f787a8acd866))
* **toolpath:** add public API client ([66050c4](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/66050c485104760f991c4287638c1fdcb6607a0e))


### Bug Fixes

* async uploads via queue worker ([6ac5176](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/6ac51763b45fdaaaa3f7b1f4a053deceb46b2ceb))
* integrate Toolpath API ([6e749bd](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/6e749bda2059b2cb3f70f759aca245795e7c6afd))
* line item soft delete with restore ([33a5f3d](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/33a5f3d588568060fb1e96725ff81d8c703b578a))
* **security:** update undici override ([9441433](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/9441433d7e7d6f98fb0a302c6ea37cab455c5ad4))
* **settings:** show Toolpath feature flag ([2cdcd90](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/2cdcd9076038e34305368fdcd11e6defade3ba79))
* **toolpath:** address PR review feedback on reliability and UX ([907f411](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/907f4111295e46bda690f6965620bc337f29149e))
* **toolpath:** harden report route and upload payload validation ([42d7b15](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/42d7b15c75c4213b4d6f4c05393439df7395dc54))
* **toolpath:** prevent key_strict_fifo queue blockage on failed jobs ([#145](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/145)) ([3e76a89](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/3e76a89368eb9bb6521b69babdccce2b667b3eeb))
* **toolpath:** rate limits, report URLs, icon, and cut-config loading ([fa1eea1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/fa1eea1d9bc2d1ec094049fcfbaea69e79e1631e))

## [1.5.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.4.2...v1.5.0) (2026-06-16)


### Features

* **attachments:** add clipboard image paste uploads to all attachment areas ([648ae97](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/648ae97ffb68adb756feb85174286ea7f1bc6d08))


### Bug Fixes

* **orders:** hotfix handle Remix-serialized dates in business-day calculations ([27a56dc](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/27a56dce9c635c24cb63dc755b90b9cd4c5b6357))
* **quotes:** add business-day delivery window and rename order ship dates ([7c27e41](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/7c27e41c7e9221e62d04903db47b5da926cedc78))

## [1.4.2](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.4.1...v1.4.2) (2026-05-24)


### Bug Fixes

* add thumbnail filtering with feature flag ([43b6551](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/43b6551d5447b9fbd012423e5bd5d6b3f93bafbd))
* cleanup known DB connection errors ([3433fbb](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/3433fbb9bf305f2f59c2124a4c4753090decb85a))

## [1.4.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.4.0...v1.4.1) (2026-05-07)


### Bug Fixes

* add pricing template to quote PDF and fix line item naming bug ([b16bb79](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/b16bb792f00a8161d6c6266cbbf37f8a60736c07))

## [1.4.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.14...v1.4.0) (2026-05-01)


### Features

* add auto address collection via stripe at quote -&gt; order conversion ([c18c86c](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/c18c86ccc4b93047745769c1d158ac1226480329))


### Bug Fixes

* More Email Visibility ([34bdcb6](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/34bdcb6f2f32a892ae4c005fb931644a3cb0d7c4))
* quote address hotfix ([8271604](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/8271604d3ee045d697235a1b545eef7ba9157292))

## [1.3.14](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.13...v1.3.14) (2026-04-28)


### Bug Fixes

* add email sending capabilities ([4d57aa0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/4d57aa0b3e894dfb9f66021edff1ebca7d718ada))
* correct worker build copy ([1a95aa6](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/1a95aa68722a2dafab497600696b3812f0fd599d))
* track build-worker.mjs for Docker/CI builds ([ea80a87](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/ea80a87072cedce795f2e7bc2e55ed2182a23bb6))

## [1.3.13](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.12...v1.3.13) (2026-04-20)


### Bug Fixes

* make line items wayyy better ([b1af8ea](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/b1af8ea847a5b1ddba70fee70767b54f8ab56801))

## [1.3.12](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.11...v1.3.12) (2026-04-03)


### Bug Fixes

* add global PDF presets and packing slit template ([34f2efa](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/34f2efa75c19cde90c111d05c740c1ea7b7c84e7))

## [1.3.11](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.10...v1.3.11) (2026-04-03)


### Bug Fixes

* stripe payment links not updating with revised quote ([eebdf03](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/eebdf038a9a913657a661b87b59c63d89f3e4a0f))

## [1.3.10](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.9...v1.3.10) (2026-03-30)


### Bug Fixes

* add admin flyout for modifying part files, thumbnails, and mesh generation ([8b5222c](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/8b5222c7720b372d043504345fb155c4eb43d706))

## [1.3.9](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.8...v1.3.9) (2026-03-19)


### Bug Fixes

* add dotenv to build dependencies ([f7dd611](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/f7dd611ca58eb2f48fad0617e3659e2ede5702ed))
* add queue worker and scheduling service ([5319815](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/53198156cce98661a8bfcb9e1b81c079c3d9b54f))

## [1.3.8](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.7...v1.3.8) (2026-03-13)


### Bug Fixes

* add admin dashboard with user management ([ef1ecae](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/ef1ecae0a000d2a4108bfb52fb3ee48438548164))
* add stripe payment link management for quotes ([9c6dc7e](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/9c6dc7e19e28cd013bc77a09d2cd5d8bbdf5ab00))

## [1.3.7](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.6...v1.3.7) (2026-03-06)


### Bug Fixes

* add bulk export functionality and allow notes even when quotes are locked ([6da428a](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/6da428a15ba81908f696fb868fabdc44dcc4b52b))

## [1.3.6](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.5...v1.3.6) (2026-03-01)


### Bug Fixes

* add mobile layout, remove email integration, and refactor ui with more reusable components ([04d48ea](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/04d48ea4e4cf852b40c28e1f928f5e5a35ec4266))
* attachment duplication feature flag ui ([18420af](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/18420affe879754df0203470eb6d6164c14c587e))

## [1.3.5](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.4...v1.3.5) (2026-02-20)


### Bug Fixes

* refactor individual download routes into one unified proxy download route ([fbc9cdb](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/fbc9cdb1a225b22c1442a42bc807d11843bf516e))

## [1.3.4](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.3...v1.3.4) (2026-02-18)


### Bug Fixes

* quote duplication hotffix ([6244126](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/6244126e1d27078477d634dbda6216a447b46c0e))

## [1.3.3](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.2...v1.3.3) (2026-02-12)


### Bug Fixes

* add quote part attributes ([1fb6dbc](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/1fb6dbca92eaa4dbad145eed06c0cb1c73b1d821))

## [1.3.2](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.1...v1.3.2) (2026-02-11)


### Bug Fixes

* ui bug resolving prod version to "vvX.X.X" instead of "vX.X.X" ([022a4e2](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/022a4e236006d889bc79cb220d84e10ee44b8b54))

## [1.3.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.3.0...v1.3.1) (2026-02-10)


### Bug Fixes

* add duplicating quotes/orders and fix orphaned quote part bug ([0a55307](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/0a55307a50c341c244c9aee4c052a3af04f0d131))

## [1.3.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.2.1...v1.3.0) (2026-01-31)


### Features

* **email:** add postmark reconciliation system with scheduled sync ([be633e8](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/be633e8b7abe26a5905b36d65ab29f1008df7fa2))
* replace top navbar with sidebar navigation and migrate from Gmail to Postmark ([448a5ee](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/448a5eeed78f818eded9e407ee64371503792657))


### Bug Fixes

* clean up types and remove abandoned functions (linting/typechecking) ([5337946](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/5337946fa575bf8b85157018113061e120bac833))
* prep for email deployment ([#79](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/79)) ([9a8d707](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/9a8d707bcf791fc4f3972bae28a3f011e815f1fb))
* remove unused imports and changed to proper type assertions ([3a91dc6](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/3a91dc6703281834f0fc33138045de3cbafdd8ee))
* update fastxml parser to clear CVE-2026-25128 ([#78](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/78)) ([f2c567d](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/f2c567db77725e8e283d849779ebd5d8f11d4323))

## [1.2.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.2.0...v1.2.1) (2025-12-14)


### Bug Fixes

* add 3d part dimensions to viewer modal ([061a855](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/061a855182d2924cdcd44749b5a3a3843d6345cd))
* add drawing viewer/thumbnails to order details page line items ([990c777](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/990c777df41ed5416d9337e6d05684000f4dacf0))
* correct quote PDF to use current date instead of quote created date ([55a453f](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/55a453f04895b6a278c6cc6d618ca677db104579))
* externalize mupdf to resolve runtime WASM error ([1df465e](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/1df465e79dbbee0c337f73f0e55174c8cbf0a206))
* fix lint ([11ed002](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/11ed002f92fbd43aedd66a7c93d90aeb843a69c9))
* fix quote calculator working only once ([127cd79](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/127cd7920ec216f8e00b9b4778355ad9367c078b))
* fix scroll behaviour on price calculator modal ([d8e63bf](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/d8e63bf42ea423c02f02cac0c7bf04f27793ed92))
* **quotes:** add mode support to calculator modal for single vs all parts pricing ([cecf6b6](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/cecf6b63ba246b771e94dc45efa3e3a88b92c921))
* resolve lint and typecheck errors ([bb31bc3](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/bb31bc3cf849406edf275a1911a4b617045e9d52))
* update part dimensions for order parts too ([d6114bf](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/d6114bf13509c8b718a6e7f567ec5fac51ee8479))
* update vite build target to es2022 to support top-level await ([b43d2c5](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/b43d2c574b8c995d97a6bd67f85329d7f2a39021))

## [1.2.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.1.1...v1.2.0) (2025-12-11)


### Features

* implement CAD version control and React Email templates ([a6f498c](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/a6f498c9fe1cb1b7f2bc0463e3196c9d08ad7c7e))

## [1.1.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.1.0...v1.1.1) (2025-12-11)


### Bug Fixes

* email integration and fix duplicate order# bug ([00a861a](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/00a861af4772a7cba202b614ced745d7c4cd088b))

## [1.1.0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.0.1...v1.1.0) (2025-12-06)


### Features

* better in-app versioning ([505d815](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/505d81520af346b7627e67915ff46cd4692c01a2))

## [1.0.1](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/compare/v1.0.0...v1.0.1) (2025-11-26)


### Bug Fixes

* add automated deployment pipeline ([4de6c91](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/4de6c91f0c8f83699285aff2aefd6c64a457ea5d))

## 1.0.0 (2025-11-25)


### Bug Fixes

* change docker image to alpine and install chromium ([#50](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/50)) ([7b095d6](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/7b095d69475bf18b32e13a74c370f5b8d2ab02a6))
* PDF downloading issues after refactor ([af9f4d0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/af9f4d07abb1677a6c5e9e79d69b2cb91037b86d))
* PDF generator hotfix ([5522f11](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/5522f11c03e30f88a3e425cf8aca14e65311f02d))
* remove Error object from AbortController.abort() call ([8bb703f](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/8bb703f4b77f074470762086838377941e958f5f))
* replace AbortSignal with Promise.race timeout approach ([ea9ac82](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/ea9ac8237a3feb8e62fdf09749b2a694102566e3))
* resolve stream reader conflict in conversion service timeout handling ([#37](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/37)) ([4dba386](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/4dba38636fb16cc3e8b934591cb09af8fffb7eab))
* temporarily remove timeout to isolate polyfill issues ([f1362dd](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/f1362dd9f352b321ed12f78bbb44cc9c4c40c5f4))
* update line item event logs ([#42](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/issues/42)) ([42ea6d0](https://github.com/SubtractManufacturing/Subtract-Admin-Dashboard/commit/42ea6d0f4a39cc35116cb5d404f967ba8a5c951d))
