## [0.6.0-beta.3](https://github.com/samlfair/votive/compare/v0.6.0-beta.2...v0.6.0-beta.3) (2026-12-10)

### Features

* run under bun, on bun:sqlite where node:sqlite is missing ([1740362](https://github.com/samlfair/votive/commit/174036263455a9692894f3a765141deb8e4bbe59))

### Bug Fixes

* answer a request url that doesn't parse with 400 instead of crashing ([97dc546](https://github.com/samlfair/votive/commit/97dc546ceed6354026d423f3c45e29cb4425cb23))

## [0.6.0-beta.2](https://github.com/samlfair/votive/compare/v0.6.0-beta.0...v0.6.0-beta.2) (2026-12-04)

### Bug Fixes

* never read or watch node_modules, and watch no dot-folder but the URL store ([14b0811](https://github.com/samlfair/votive/commit/14b081186e91fda71fa46f4d4752764cc32f6d4a))
* write again a target that another write staled while it was being written ([0f56a89](https://github.com/samlfair/votive/commit/0f56a8930c5a79f8807b78235d515f60d0aef097))
