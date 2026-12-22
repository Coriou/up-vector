# Runbook

Moving and updating the Redis data behind up-vector. For everything else see
[Maintenance](MAINTENANCE.md) and the [project annex](MAINTENANCE-ANNEX.md).

<a id="moving-from-redis-stack-to-redis-82"></a>

## Moving from Redis Stack to Redis 8

Redis ended maintenance for Stack 7.4 in December 2025. The base Compose file
keeps its existing volume mapping for installed systems. For new installations
use the Redis 8 override in Quick Start, which selects Redis 8.12. Standard releases like
8.12 receive fixes until six months after the next minor release, so plan to
keep updating. Redis 8.2 is also tested and has extended support until
1 September 2030. To stay on 8.2, keep the same volume and set
`image: redis:8.2.13` for the `redis` service in a final Compose override.
Check the effective image with `docker compose config --images` before starting. [Upstream notice](https://github.com/redis-stack) ·
[Redis version support](https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/).

1. Inventory your Redis configuration, persistence mode, modules and other
   clients sharing the instance. Follow the [standalone Redis upgrade guide](https://redis.io/docs/latest/operate/oss_and_stack/install/upgrade/standalone/).
   A shared database requires checking each client's data and commands.
2. Take a consistent backup and verify that it restores in isolation. For the
   default standalone RDB setup, run `redis-cli --rdb backup.rdb` against the source.
   Treat dumps as production data. Protect them like the original database.
3. Rehearse on a separate project/network and fresh volume. With
   `-f docker-compose.yml -f docker-compose.redis8.yml`, Compose maps
   `redis8-data` to `/data`. An unseeded volume starts an empty database.
   Restore the snapshot as `/data/dump.rdb` before first startup. Keep the
   same metric, dimension and embedding configuration as the source.
4. Check Redis startup logs, authenticated `/info` counts and reported dimension,
   representative fetches (data, metadata and vector), and indexed searches in
   each namespace. Verify application writes and query readiness in rehearsal.
5. For cutover, pause writers, drain pending requests and [finish any renames](../README.md#namespace-changes-and-recovery).
   Take a final backup, restore to a fresh target,
   rerun the checks, then direct traffic to the new instance. Record the
   images, configuration, backup location and counts used.
6. Retain the old Stack volume and backup. Before accepting new writes you
   can switch back to that untouched instance. After accepting writes,
   reconcile those writes before rollback. A Redis 8 volume is unsuitable
   for an in-place downgrade.

### Updating the Redis 8 override

The override now selects Redis 8.12.2 instead of 8.2.13. It reuses `redis8-data`.
Once 8.12 writes to that volume, 8.2 may be unable to read it.

1. Before starting the new image, record the current image, configuration and
   namespace counts. Rehearse the upgrade and restore on an isolated copy as above.
2. Pause writers, drain requests, finish pending renames and take a final,
   verified backup. Keep the original volume untouched. Start the new image on
   a fresh volume restored from the backup.
3. Compare counts, fetches and indexed searches before reopening writes.
   For rollback use the original image with its untouched volume or a fresh
   restore. Reconcile any writes accepted since the backup before switching back.

## Manual GHCR publication

Moved to the [project annex](MAINTENANCE-ANNEX.md#manual-ghcr-publication).
