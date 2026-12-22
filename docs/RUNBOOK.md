# Runbook

Moving and updating the Redis data behind up-vector. For everything else see
[Maintenance](MAINTENANCE.md) and the [project annex](MAINTENANCE-ANNEX.md).

<a id="moving-from-redis-stack-to-redis-82"></a>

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

## Manual GHCR publication

Moved to the [project annex](MAINTENANCE-ANNEX.md#manual-ghcr-publication).
