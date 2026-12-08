# Render PostgreSQL cutover

The web service and `toysrus-monopoly-db-1gb` must be in the same Render workspace
and Oregon region. The Blueprint references the existing database by name; it
does not create another database. `DATABASE_URL` is resolved privately by Render.
Keep the existing data disk and one web instance during this migration.

## Before applying the Blueprint plan

1. Run `npm run lint`, `npm run build` and `npm test`.
2. Run the PostgreSQL integration tests against a disposable PostgreSQL 18 database:
   `TEST_DATABASE_URL=... npm test`. Tests use uniquely named schemas and remove
   only those schemas. They do not need Supabase-specific roles.
3. Publish the tested migration code and `render.yaml` together. Use `[skip render]`
   to stage the release without automatically redeploying the application.
4. Review the Render Blueprint plan. It should only bind the existing database
   and set `MIGRATE_SQLITE_TO_POSTGRES=true`. It must not change compute, instance
   count, disk, region, or create additional resources. Keep auto-sync disabled.
5. Apply only after the reviewed plan is approved. Schedule this outside live
   gameplay: attaching a persistent disk prevents a zero-downtime deployment.

## Startup migration and verification

The old web instance must stop before the new one reads the shared disk. Before
accepting HTTP or socket traffic, startup checks SQLite integrity, makes and
verifies a private native backup under `data/backups`, and copies all seven tables
in one PostgreSQL transaction. This includes every room, historical answer,
event and audit record, custom question, player credential hash and host hash.
All copied rows are compared with the source before commit. The original SQLite
file is left untouched. No game restart or participant deletion is performed.

A private `game_storage_migrations` row records the successful source checksum,
backup path, per-table counts and room versions. Its presence prevents future
deployments from importing stale SQLite again, even if the migration flag remains
enabled. An occupied destination without this marker is rejected, not overwritten.
Any failed insert or validation rolls back the target transaction and startup
fails instead of silently serving an empty SQLite game.

After deployment, verify `/api/health` reports `postgresql`, verify every room's
version and data against the migration counts, and check the formal room's
question bank, roster and board through the host view. Test one reversible
question save and reload before load testing. Export backups before major events.

## Recovery

If migration fails before commit, do not delete either database. Correct the
reported issue and retry; the original SQLite file and native backup remain.
If PostgreSQL was already used after cutover, SQLite is now an older snapshot:
do not switch back to it without exporting and reconciling the new PostgreSQL
writes. Removing `DATABASE_URL` alone after gameplay would discard those writes
from the served game. Render managed backups and a separate logical export are
the appropriate recovery sources for post-cutover data.

Database migration does not certify 1200-player capacity. Test login, persistent
connections, simultaneous answers, state broadcasts, host controls and the full
game separately, with server metrics and a load generator outside a personal VPN.
