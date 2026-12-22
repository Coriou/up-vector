# Maintenance Runbook

How up-vector stays trustworthy without heroics. The system has two layers:

1. **Always-on automation** (GitHub Actions + Dependabot) — watches everything that
   floats outside our lockfile and turns every signal into a labeled GitHub issue.
2. **Scheduled deep audits** (agent fan-out) — adversarial review passes that hunt
   for what automation cannot see: behavioral bugs, parity gaps, unsafe edge cases.

Principles:

- Nothing floats silently: Bun, Redis Stack, the SDK, and the npm advisory DB are
  all either pinned or canaried. A floating version is allowed only as an explicit
  canary whose job is to fail loudly.
- Pins never move because a version exists. They move when the corresponding
  canary proves the new version green.
- Every automated signal lands as an issue with a stable label. No signal lives
  only in a log nobody reads.

Verified on 2026-12-09 with Bun **1.4.5**, Hono **4.13.24**, Zod **4.6.7**
and SDK **1.2.6**. The baseline has **500 tests** (355 unit, 68 integration,
77 SDK compatibility). See the [December maintenance report](audits/2026-12-09-maintenance.md)
for backend versions, migration rehearsal, checks and limitations. The
[October review](audits/2026-10-28-astra-audit.md) recorded 495 tests.

## Automation inventory

| Mechanism | When | Watches | Failure signal |
|---|---|---|---|
| `test.yml` | every PR and code pushes to main | Bun 1.4.5 with Redis Stack `7.4.0-v8`, Redis `8.2.13` and Redis `8.12.2`, plus data upgrades to `8.12.2` | red CI on the PR |
| `compat.yml` | Mon 09:00 UTC | `@upstash/vector@latest` against us | issue labeled `sdk-compat` |
| `maintenance.yml` | Mon 09:30 UTC | npm advisory DB, `bun@latest`, `redis:8.2`, `redis:latest`, Docker artifact | issues labeled `security` / `maintenance` |
| `dependabot.yml` | weekly | bun deps, GitHub Actions pins, Dockerfile base image, compose Redis pin | PRs labeled `dependencies` |

## Triage playbook

### `sdk-compat` issue (Upstash shipped an SDK change)

1. Read the workflow log; identify failing tests.
2. Diff the SDK changelog between our pin and the failing version.
3. Dense-surface behavior change → fix forward in `src/`, extend
   `tests/compatibility/`, merge. Breaking change outside our dense scope →
   pin the last-green SDK version via a Dependabot `ignore` rule and open a
   tracking issue describing the gap.
4. Do not leave main red past Monday — downstream users mirror this check.

### `security` issue (`bun audit` found advisories)

1. For each advisory, check whether we actually exercise the vulnerable code
   path (e.g. which Hono middlewares/helpers `src/server.ts` mounts).
2. Fix available within existing semver range → bump, run `./scripts/test-all.sh`,
   merge same week. Moderate-or-worse with no fix → assess exploitability of our
   specific surface, document the analysis in the issue, decide mitigation.
3. Reference point: hono advisories GHSA-8j4g-w8fx-2239, GHSA-f23p-vx2j-j53r,
   GHSA-79qm-7rj5-m7r9, GHSA-54fx-42gc-7vw4 were all resolved by 4.12.34;
   we ship 5.0.5. The 2026-10-28 audit also resolves the six advisories
   tracked by #44 (and earlier subsets #38/#30). The December update resolves the five Hono advisories in #52. Both PR Test and Maintenance now require a clean audit.

### `maintenance` issue (canary or smoke failed)

- **canary-bun failed** → newer Bun broke something. Hold `BUN_PIN`
  (`maintenance.yml`, `test.yml`, `compat.yml`) and the Dockerfile base tag;
  reproduce locally with `bun@latest`; bump only after a green full gate.
- **canary-redis failed** → the job name gives the image. Compare it with the pins in
  `test.yml` and `docker-compose.redis8.yml`. Run the full gate on the pinned backend with
  `UPVECTOR_TEST_REDIS8=1 ./scripts/test-all.sh`. Keep the last working patch
  until the failure is understood. Test CI also exercises the legacy Stack pin.
- **docker-smoke failed** → the artifact path users actually deploy is broken.
  This is a release blocker; fix before anything ships.

### Dependabot PRs

- Merge after CI green. `@upstash/vector` PRs always get individual review —
  the SDK is our compatibility contract, never batch it with tooling bumps.
- `typescript` majors get their own review: read the release notes and check
  that `bun run typecheck` still rejects a deliberate error.
- The Redis override follows the latest stable release. Update `Redis latest`
  and the upgrade checks in `test.yml` alongside `docker-compose.redis8.yml`.
  Dependabot does not see the `Redis 8.2` row, so update its patch by hand.

## Release gate

Before tagging or publishing any release:

- [ ] `./scripts/test-all.sh` fully green; record counts in the release notes
- [ ] `bun audit --json` clean
- [ ] Latest `test.yml`, `compat.yml`, and `maintenance.yml` runs for the exact
      final main SHA green (dispatch missing runs; older green SHAs do not qualify)
- [ ] Docker build + `./scripts/docker-smoke.sh` green (assert health, auth, stored query result)
- [ ] `README.md` / `CLAUDE.md` env tables and test counts still truthful

## Local gate isolation

`./scripts/test-all.sh` allocates a unique Compose project and disposable volume,
selects available loopback ports, verifies Redis identity and API listener ownership, and cleans up only its own
server and containers (also on failure). It supplies a fresh test token and a fake embedding provider; it does not reuse the deployment
Redis URL or token. Select another Bun through PATH to run the same complete gate
as a runtime canary. The Docker smoke script uses a private network and no host
ports, and accepts optional image and Redis tag arguments.

## Moving from Redis Stack to Redis 8

Redis ended maintenance for Stack 7.4 in December 2025. The base Compose file
keeps its existing volume mapping for installed systems. For new installations
use the Redis 8 override in Quick Start, which selects Redis 8.12. Standard releases like
8.12 receive fixes until six months after the next minor release, so plan to
keep updating. Redis 8.2 is also tested and has extended support through
September 2030. To stay on it, set `image: redis:8.2.13` for the `redis`
service in your own Compose override. [Upstream notice](https://github.com/redis-stack) ·
[Redis version support](https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/).

1. Inventory your Redis configuration, persistence mode, modules and other
   clients sharing the instance. Follow the [standalone Redis upgrade guide](https://redis.io/docs/latest/operate/oss_and_stack/install/upgrade/standalone/).
   A shared database requires checking each client's data and commands.
2. Take a consistent backup and verify that it restores in isolation. For the
   default standalone RDB setup, export a snapshot using `redis-cli --rdb`.
   Treat dumps as production data. Protect them like the original database.
3. Rehearse on a separate project/network and fresh volume. With
   `-f docker-compose.yml -f docker-compose.redis8.yml`, Compose maps
   `redis8-data` to `/data`. An unseeded volume starts an empty database.
   Restore the snapshot as `/data/dump.rdb` before first startup. Keep the
   same metric, dimension and embedding configuration as the source.
4. Check Redis startup logs, authenticated `/info` counts and dimensions,
   representative fetches (data, metadata and vector), and indexed searches in
   each namespace. Verify application writes and query readiness in rehearsal.
5. For cutover, pause writers, take a final backup, restore to a fresh target,
   rerun the checks, then direct traffic to the new instance. Record the
   images, configuration, backup location and counts used.
6. Retain the old Stack volume and backup. Before accepting new writes you
   can switch back to that untouched instance. After accepting writes,
   reconcile those writes before rollback. A Redis 8 volume is unsuitable
   for an in-place downgrade.

### Updating the Redis 8 override

The `redis8-data` volume is upgraded when a newer Redis first starts on it.
Do not expect an older Redis to read it afterwards. Before pulling a version of
`docker-compose.redis8.yml` with a newer image, export a snapshot with
`redis-cli --rdb` and note the `/info` counts. After the restart compare the
counts and a few queries. To go back, restore that snapshot into a new volume.

## Deep audit (the workflowz)

The deterministic, re-runnable procedure lives in
[`docs/workflows/deep-audit.md`](./workflows/deep-audit.md): finder
dimensions and prompts, refuter rules (default-refute), synthesis and exit
criteria, and the scope-guardrails list. Execute it with the agent harness
as a parallel fan-out — or any agent runner, including a future scheduled CI
job — exactly as written.

Cadence: quarterly, before notable releases, and after upstream majors (SDK,
Bun, Redis Stack). Past runs land in `docs/audits/` — latest:
[2026-09-06](./audits/2026-09-06-deep-audit.md) (17 raw findings, 12
survivors, 8 fixed in-pass with regression tests, 3 open issues #22 #23
#24, 5 refuted).

## Manual GHCR publication

`publish.yml` publishes **linux/amd64 only**, using the repository's automatic
`GITHUB_TOKEN` with `contents: read`, `actions: read`, and `packages: write`.
No personal token or npm publication is needed. It runs only on manual dispatch
from `main`, checks out the exact dispatch SHA, and serializes publications.
It builds locally and runs `scripts/docker-smoke.sh` on that exact image before
registry login. OCI source/revision labels identify the repository and commit.

After merging an approved PR, record the final main SHA and dispatch the gates:

```sh
gh api repos/Coriou/up-vector/git/ref/heads/main --jq '.object.sha'
gh workflow run test.yml --repo Coriou/up-vector --ref main
gh workflow run compat.yml --repo Coriou/up-vector --ref main
gh workflow run maintenance.yml --repo Coriou/up-vector --ref main
```

Inspect the runs in Actions (or `gh run list --repo Coriou/up-vector --branch main
--commit <full-main-sha>`). **Test**, **SDK Compatibility (latest)**, and
**Maintenance** must each have their latest run for that same SHA completed with
`success`. PR merge-ref checks and older green commits do not qualify. If main
moves, repeat for the new SHA. No workflow waits for gates: missing, pending,
failed, or cancelled runs cause a clear publication failure before any push.

Only after all three gates are green, dispatch:

```sh
gh workflow run publish.yml --repo Coriou/up-vector --ref main
```

The workflow rechecks gates/main after smoke, pushes `sha-<full-40-character-sha>`
and then `latest`, and records the GHCR `sha256` digest in its step summary.
Tags are mutable; deploy the recorded `ghcr.io/coriou/up-vector@sha256:...`
reference when immutable identity matters. Pushes are not transactional: if
`latest` fails after the SHA tag succeeds, the summary still records the digest.
No Git version tag or GitHub release is created. Concurrent commits to main can
still occur after the final check; keep main stable during publication.

The [October publication](https://github.com/Coriou/up-vector/actions/runs/40669180595)
completed successfully for `b997de1`. For later releases, verify the registry
digest from that release's own workflow summary. If repository ownership or
visibility changes, check public package visibility and grant the repository
Actions access to the package.

To reproduce the local artifact check on an amd64 Docker host at the target SHA:

```sh
docker build --pull --no-cache --platform linux/amd64 -t up-vector:release-check .
./scripts/docker-smoke.sh up-vector:release-check 7.4.0-v8
```

The gate script uses GitHub's [workflow-run API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow);
token-based publication follows GitHub's [GHCR guidance](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images).
