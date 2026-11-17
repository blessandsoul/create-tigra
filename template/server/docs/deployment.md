# Deploying

The server and the client deploy as two Coolify applications from their own Dockerfiles. The setup checklist is in
the main README ("Deploying to Coolify"); this page explains what a deploy does and the rules that follow from it.

## What a deploy does

1. Coolify builds the image. The server's build compiles libvips (see "Build time" below), installs the exact
   lockfile, builds the code and proves that sharp works in the final image.
2. Coolify starts a **new** container next to the one that is serving. Its start command:
   - refuses to start when the image has no Prisma migrations;
   - runs `prisma migrate deploy`, which applies the migrations the database does not have yet. A database it cannot
     reach stops the start here;
   - starts the server. In production the server also refuses to start when it cannot reach Redis within 10 s.
3. Coolify waits for the image's Docker `HEALTHCHECK` (server: `/api/v1/live`, client: `/healthz`), then sends traffic
   to the new container and stops the old one. The server finishes its in-flight requests and closes within 8 s
   (Docker's limit is 10 s).

If the new container never becomes healthy (a failed migration, no Redis, a crash), Coolify keeps the old container
serving, and the deploy shows as failed.

## Migrations: expand, deploy, contract

Between steps 2 and 3 the **old** code runs against the **new** schema, and nothing can roll a migration back: a
redeploy of an older commit only runs `migrate deploy` again, which moves forward. So every migration must work with
the code that is still running:

1. **Expand.** Add tables, columns (nullable or with a default) and indexes. Deploy.
2. **Move the code** to the new shape, and backfill data if needed. Deploy.
3. **Contract**, in a later deploy: drop or rename only what no running code uses any more.

Never in the same deploy as the code that stops using it:

- drop a column or a table;
- rename one: Prisma writes a rename as drop + add, losing the data unless you edit the migration. To rename only in
  the code, keep the database name with `@map` / `@@map`;
- change a column's type, or make it required without a default.

The old container would read or write the old shape for the length of the switch and fail.

Before a risky migration, back up the database (on Coolify: the database's Backups tab, run a backup now). To undo
one, write a new forward migration, or restore the backup, losing what was written since.

## Rolling back the code

Redeploy the previous commit, or use Coolify's rollback on the Deployments tab. That is safe as long as the schema
still suits the old code, which is what expand / deploy / contract guarantees.

## Build time: libvips

Both images compile libvips, the image library behind sharp, from source. sharp's prebuilt binaries need x86-64-v2
CPU features that some VPS CPUs lack; the images build libvips for baseline x86-64, so they run on any x86-64 server.

Uncached, the compile takes about 6 to 7 minutes of the server's CPU per application (measured on a shared VPS:
6.2 to 6.6 minutes, about 8.5 minutes for the whole server deploy), and other apps on the same server can slow down
meanwhile. Docker keeps the compiled stage in that server's build cache, and a later deploy that reuses it finishes
in 1 to 2 minutes. Expect the long build on the first deploy of each application to a server (the two do not share
it on Coolify), after a change to a build-time variable (the client's `NEXT_PUBLIC_*` values), after the server's
build cache was cleaned up, and when the base image or `LIBVIPS_VERSION` changes. Other deploys may hit the cache,
but do not count on it.

The fix for later: build the libvips stage once into a base image in a registry (it needs CI to publish it) and
start both Dockerfiles from it. Until then, deploy when the server is quiet if its other apps are sensitive to load.

## Password recovery

The API accepts recovery requests into Redis. API replicas share the stream and
resume pending jobs after a restart, provided Redis retains its data. Keep the
JWT secret and email configuration consistent across replicas so a retried job
uses the same link and delivery key. The worker discards jobs older than five
minutes and retries a failed or abandoned delivery once. Redis unavailability
or a full queue returns the same 503 for any address.

When adopting this change in an existing app, switch the recovery routes over
to the new version together. Existing unexpired links whose fingerprints still
match their current pointer remain usable.

## Admin account changes

Upgrade all API replicas and the `make-admin` command in the same release.
They share a MySQL transaction policy for account changes. The last-admin
check counts only accounts that can sign in under the current verification
setting. A new installation can still bootstrap its first admin with
`make-admin`.

## Session rotation and cookie scope

New projects create `retired_refresh_tokens` in their initial schema. For an existing
project, copy `prisma/retrofits/20261116000000_retired_refresh_tokens` into its
`prisma/migrations` directory and merge the Prisma model before generating the
client. Run `prisma migrate deploy` ahead of the server rollout. Keep the applied
initial migration from that project. The new table accepts the existing sessions
as they rotate. Finish the API rollout together so every replica records rotations.

When changing `COOKIE_DOMAIN`, set `COOKIE_LEGACY_DOMAINS` to the comma-separated
previous scopes. The API can clear a cookie from a scope that matches its own
hostname. For a move to an unrelated site, clear cookies from the former API
origin and revoke its server-side sessions during the cutover.

## Authenticated API caching

Authenticated API responses and auth endpoints use `Cache-Control: private,
no-store`. Configure fronting caches to honor these headers and clear any
previously cached account responses during rollout.

## Profile and avatar writes

API replicas serving the same avatars must share the public upload volume.
Avatar responses use `Cache-Control: no-store` so later requests see replacements
and deletions. Configure the CDN to honor this policy for the avatar path.
Serve avatars directly or use `unoptimized` on Next.js images for avatars to
bypass the image optimizer's cache. Shared caches holding copies from the
former one-year policy can be purged during rollout. Previously cached browser
copies can remain fresh until their original cache entry expires or is evicted.
For existing apps, copy `prisma/retrofits/20261116000100_avatar_cleanup`
into the project's `prisma/migrations` directory and merge the Prisma
model. Apply the forward migration before switching replicas together.
The new job retries detached avatar files when storage is temporarily
unavailable. Existing avatar URLs are kept.

## Deleted account purge

Copy `prisma/retrofits/20261117000000_account_purge` into the migration history of
an existing app, add the Prisma field, and apply the migration before running
the new server. New scaffolds create the column in their initial migration.
Stop the old replicas before enabling the new purge and restore writers. They
must all honor the claim before a worker deletes retained media. A claimed
account stays eligible for purge retry when storage is unavailable, and its
restore endpoint returns `409 USER_PURGE_IN_PROGRESS` until removal.
