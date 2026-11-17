# Account ban vs email verification

## Status

Fixed in the create-tigra scaffold. Projects generated earlier that installed the email-verification module must be patched manually (see the last section).

## Issue

`User.isActive` used to mean two different things:

- "deactivated by an administrator" (a ban), set by `PATCH /api/v1/admin/users/:userId/status`;
- "has not verified their email yet", set at registration when `REQUIRE_USER_VERIFICATION` is on.

The email-verification module treated every `isActive = false` account as unverified. A banned user could call the public `POST /auth/send-verification` with their own email, open the link and call `POST /auth/verify-account`, which set `isActive = true` and logged them in. The ban was undone without an administrator. A banned administrator got admin rights back the same way.

## Fix

The two states are now separate:

| Field | Meaning | Who changes it |
|---|---|---|
| `isActive` | Admin ban switch only (false = deactivated) | Admins (`toggleUserStatus`), soft delete |
| `emailVerifiedAt` | When the email was verified; `null` = unverified | Registration (when verification is off), the verify link, an admin activating an unverified user |

- Login, refresh and authenticated requests check current account status. A banned account gets `403 ACCOUNT_DEACTIVATED`. An unverified account gets `403 EMAIL_NOT_VERIFIED` while verification is required.
- Login checks account state only after the password is correct, so an anonymous caller cannot learn whether an email is banned or unverified.
- The verification worker sends links only for active, unverified accounts. Redemption takes the account lock and commits the email timestamp, session and refresh credential together. A ban ordered first prevents issuance. A ban ordered after verification revokes the newly committed credentials.
- The client sends only `EMAIL_NOT_VERIFIED` to `/verify-account`; a banned user is told the account is deactivated.

## Upgrade the verification module

Projects with the existing `emailVerifiedAt` field need no migration for this upgrade.

1. Port the scaffold’s account transaction and credential revocation for sign-in, refresh, bans and deletions first. Take the current `auth-link-store.ts` and `auth-mail-queue.ts`, their recovery callers, and the transaction-aware `createSession` and `createRefreshToken` repository methods.
2. Port the current client session transition and browser session listeners, then run `create-tigra add email-verification` if the module is absent. For an installed module, update its verification client hook and server service, remove the unused `markEmailVerified` export, and call `startEmailVerificationJob(app)` from the job registry. Retain the existing register and login send hooks.
3. Stop all old API replicas before starting the upgraded replicas with the same database, Redis and signing secret. Unexpired links remain valid when the fingerprint matches the existing current-token pointer. If redemption returns `503 VERIFICATION_RETRY`, request a new link.

## Patch an existing generated project

1. Add `emailVerifiedAt DateTime?` to `User` in `prisma/schema.prisma` and create a migration.
2. **Backfill, decided per project.** Existing rows with `isActive = true` can safely get `emailVerifiedAt = createdAt`. Rows with `isActive = false` are ambiguous (banned or never verified); list them and decide: leave banned users as they are, and for unverified users set `isActive = true` with `emailVerifiedAt = null` so they can still verify.
3. Port account-status checks and the current account mutation paths, then follow the module upgrade steps above.
4. Port the client error codes (`ACCOUNT_DEACTIVATED`, `EMAIL_NOT_VERIFIED`) and the register redirect on `!user.emailVerifiedAt`.
5. Test: ban a user, request a verification email for them, and verify with a token issued before the ban. Both must leave the account banned with no session.
