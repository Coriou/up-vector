# December 2026 maintenance verification

The starting point was a clean checkout of `origin/main` at
`b997de1bd9ade6d9fe2a491b3a5612dc9c4cbc77`. Its frozen install, typecheck,
lint, production build and all 495 tests passed on Bun 1.4.4 and Redis Stack
7.4.0-v8. The baseline image passed the linux/amd64 smoke test.

## Dependency and advisory reconciliation

| Component | October baseline | December selection |
| --- | --- | --- |
| Hono | 4.13.14 | 4.13.24, newest patch on 4.x. The 5.x migration is separate. |
| Zod | 4.6.7 | 4.6.7 |
| Bun runtime and types | 1.4.4 | 1.4.5 in CI, Docker and local verification |
| Biome | 2.6.3 | 2.6.10, including matching schema |
| Upstash Vector SDK | 1.2.3 | 1.2.6 |
| TypeScript | 6.0.3 | 6.0.3, retaining the documented 7.x hold |
| Database | Stack 7.4.0-v8 (Redis 7.4.7) | Existing-volume compatibility plus an opt-in Redis 8.2.13 backend on a separate volume |

The original lockfile had four moderate Hono advisories and one low advisory.
The routing advisory matters here because authentication uses wildcard
middleware. The other four involve mount, CSS, CSRF and form validation
helpers outside the application's request path. Hono 4.13.24 resolves all
five. Frozen install succeeded and `bun audit --json` returned `{}`. The
green December 7 Maintenance run had recorded the advisories without failing.
[Security issue and advisory links](https://github.com/Coriou/up-vector/issues/52) ·
[December 7 Maintenance run](https://github.com/Coriou/up-vector/actions/runs/47791695663).

The SDK upgrade received a separate tarball and upstream source review.
Version 1.2.6 retains the endpoint inventory and changes URL encoding,
batch result normalization and client-side error/retry handling. Three added
SDK tests cover encoded namespace names, a namespace named `__proto__`,
and empty query batches. Names containing colon or Redis glob metacharacters
remain restricted. [SDK comparison](https://github.com/upstash/vector-js/compare/v1.2.3...v1.2.6).

The update incorporates the version changes proposed in Dependabot PRs
#56, #57, #62 and #63. It advances Hono one patch beyond #60. PR and issue
disposition belongs to the reviewed merge.

## Container package assessment

The first linux/amd64 Bun 1.4.5 candidate had 27 installed Alpine 3.24
packages. Comparing APK origin/version against the official main and community
security databases identified 14 distinct CVEs with available fixes in
BusyBox, OpenSSL and zlib. Installing curl alone left those packages at the
base image versions. Runtime builds now upgrade inherited APKs, and manual
publication always pulls the base and builds without layer cache. This check
covers advisories with Alpine package fixes. It does not assess the Bun binary
or establish whether a particular CVE is reachable through up-vector.
[Alpine main secdb](https://secdb.alpinelinux.org/v3.24/main.json) ·
[Alpine community secdb](https://secdb.alpinelinux.org/v3.24/community.json).

The rebuilt linux/amd64 image ID was
`sha256:26ee58da59a2fb6ab044664d8c437849e6b49375f5985a778f43b8ba4498d18c`.
All 27 APKs matched the Alpine 3.24 package indexes on December 9. The 19
installed source packages had zero outstanding CVEs with a published Alpine
fix in those feeds. The image contains BusyBox 1.37.0-r32, OpenSSL 3.5.10-r0
and zlib 1.4-r0.

## Application and operational fixes

- `/info` previously omitted a namespace named `__proto__` and could report
  a successful zero count after Redis denied `FT.INFO`. It now uses a
  prototype-free namespace map and propagates unexpected Redis failures.
  Missing indexes after a reset still report zero. Each request issues at
  most 32 concurrent index-info reads.
- The weekly security audit now records advisories and fails the exact-SHA
  release gate. It rejects malformed or contradictory registry results. PR
  CI also audits its lockfile. Notification jobs can identify the repository
  without a checkout. SDK canary code runs with read-only permissions and
  reporting runs separately. All three external actions are pinned by commit.
- Local tests verify the Redis process identity and API listener ownership,
  bind both to loopback and use fresh credentials. An occupied-port check
  rejected both the API and Redis cases before contacting the sentinel.
- Compose forwards configured application settings including the metrics
  scrape token, embedding settings and request limits. A rendered Compose
  configuration with synthetic values confirmed the settings and the separate
  Redis 8 data mount. A fresh copy of the example environment requires the
  operator to supply a token. Docker excludes local `.env.*` files from build context.
- The Docker smoke test checks finite scores and each returned vector
  component. Cleanup uses the IDs of resources created by that invocation.

## Redis support and persistence

The Stack pin and its floating latest tag still resolve to
`sha256:798ab84d9f266936b034ab11c4d04a2b8e4b441884c5aa7d17ac951eefdf742a`.
Upstream stopped shipping Stack maintenance updates in December 2025. The
weekly database canary now tracks the extended-support Redis 8.2 line.
The opt-in `redis:8.2.13` multi-platform manifest resolved to
`sha256:6958cfe3442d4b115602fcba225504639ce0044f8839dd7f0923220ce9acfc15`.
Existing operators must restore and verify a backup before cutover.
[Migration runbook](../RUNBOOK.md#moving-from-redis-stack-to-redis-82) ·
[Upstream Stack maintenance notice](https://github.com/redis-stack).

A single-node RDB migration rehearsal seeded three vectors through the API on
Stack 7.4.0-v8, including the same ID in two namespaces, Unicode metadata and
raw text. A freshly started Redis 8.2.13 loaded the snapshot on a separate
volume. A cold API process reported dimension 4 and the correct counts. Fetch
returned all fields and each indexed self-match scored 1 within 1e-6. The
original API still returned the source records after the restore. The fixture
exercised the application image before the Alpine-only refresh. Coverage
excludes AOF, clusters, other modules, production scale and live cutover.

## Verification

| Local gate | Result |
| --- | --- |
| Untouched October main, Bun 1.4.4, Stack 7.4.0-v8 | 353 unit, 68 integration, 74 SDK tests passed |
| December code, Bun 1.4.5, Stack 7.4.0-v8 | 355 unit, 68 integration, 77 SDK tests passed |
| December code, Bun 1.4.5, Redis 8.2.13 | 355 unit, 68 integration, 77 SDK tests passed |
| Frozen install, typecheck, Biome, Bun production bundle | Passed |
| linux/amd64 rebuilt production image running as `bun` | Readiness, unauthenticated 401, upsert, indexed ID, metadata, vector components and finite self-match score passed |
| Actionlint, ShellCheck, shell syntax and whitespace | Passed |
| Audit workflow shell | Old and new lockfiles returned five and zero advisories. Nine fixtures covered clean, advisory and infrastructure failures. Four cases checked notification selection. |

GitHub ran all three workflows successfully against branch revision
`d14a2e1`. The publication runbook requires fresh checks on the final main
commit after merge. [Test](https://github.com/Coriou/up-vector/actions/runs/48266421682) ·
[SDK Compatibility](https://github.com/Coriou/up-vector/actions/runs/48266532831) ·
[Maintenance](https://github.com/Coriou/up-vector/actions/runs/48266533926).

## Scope and outstanding risks

This was a dependency sync, SDK review, targeted defensive review and
production-artifact check. The separate quarterly five-finder audit remains
outstanding. The local SDK suites use the deterministic embedding provider.
Cloud model behavior and live production datasets were outside this pass.

Open issues include namespace reset/rename against concurrent writes
(#16/#24), already-issued operations at timeout (#13), memory use during
range enumeration and concurrent upserts (#3/#17), body upload deadlines
(#22), short filtered result sets (#4), timing-sensitive tests (#5), and
dimension reporting before the first write (#23). A merge, production
database cutover and image publication are separate operator actions.
