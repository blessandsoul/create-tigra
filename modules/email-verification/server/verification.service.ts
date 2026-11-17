import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { User } from '@prisma/client';
import { signAccessToken, generateRefreshToken, getRefreshTokenExpiresAt } from '@libs/auth.js';
import { sendEmail } from '@libs/email.js';
import { logger } from '@libs/logger.js';
import { env } from '@config/env.js';
import { ACCOUNT_DEACTIVATED } from '@libs/account-status.js';
import { runAccountMutation } from '@libs/account-mutation.js';
import type { EmailQuotaBucket } from '@libs/email-quota.js';
import { assertRedisReady } from '@libs/redis-required.js';
import { BadRequestError, ForbiddenError, NotFoundError, ServiceUnavailableError } from '@shared/errors/errors.js';
import { enqueueAuthMail, startAuthMailWorker } from './auth-mail-queue.js';
import { authLinkStore } from './auth-link-store.js';
import * as authRepo from './auth.repo.js';
import { sessionRepository } from './session.repo.js';
import { sanitizeUser, type AuthResult } from './auth.service.js';

const stream = 'email-verification:jobs';
const verificationLinks = authLinkStore('verify:', 'verify-user:', 'verify-order:');

/** Public callers only wait for admission, regardless of whether mail will be sent. */
export function sendVerification(
  email: string,
  { quota = 'public' }: { quota?: EmailQuotaBucket | 'none' } = {},
): Promise<void> {
  // Public resends share their address quota with recovery. Reserve the last
  // 200 slots for first registration and callers who have proved a password.
  return enqueueAuthMail(stream, email, quota, quota === 'public' ? 800 : 1_000, 'Email verification');
}

export function startEmailVerificationJob(app: FastifyInstance): void {
  startAuthMailWorker(app, stream, 'email-verification', deliverVerification);
}

async function deliverVerification(id: string, email: string): Promise<void> {
  const user = await authRepo.findUserByEmail(email);
  if (!user?.isActive || user.emailVerifiedAt) return;

  // A retry must reuse the same link, body and provider key. Avoid embedding
  // editable profile fields in the mail body because they can change mid-retry.
  const token = createHmac('sha256', env.JWT_SECRET)
    .update('tigra/email-verification/v1/' + id + '/' + user.id).digest('hex');
  if (!await verificationLinks.issue(user.id, token, id)) return;
  const deliveryKey = createHmac('sha256', env.JWT_SECRET)
    .update('tigra/email-verification-delivery/v1/' + env.CLIENT_URL + '/' + id).digest('hex');
  const verifyUrl = env.CLIENT_URL + '/verify-account?token=' + token;

  await sendEmail({
    to: user.email,
    subject: 'Verify your account',
    idempotencyKey: 'email-verification/' + deliveryKey,
    html: `
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f4f3ee; padding: 40px 20px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;">
          <tr>
            <td align="center">
              <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 480px; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.06); border-left: 4px solid #c15f3c;">
                <tr>
                  <td style="padding: 40px;">
                    <p style="margin: 0 0 20px; font-size: 12px; font-weight: 600; color: #c15f3c; text-transform: uppercase; letter-spacing: 1.5px;">Account Verification</p>
                    <h1 style="margin: 0 0 8px; font-size: 22px; font-weight: 600; color: #1a170f;">Verify your account</h1>
                    <p style="margin: 0 0 28px; font-size: 15px; color: #6b6560; line-height: 1.6;">
                      Hello, please verify your email address to activate your account and get started.
                    </p>
                    <a href="${verifyUrl}" style="display: inline-block; background-color: #1a170f; color: #ffffff; padding: 14px 32px; border-radius: 10px; text-decoration: none; font-size: 15px; font-weight: 600;">
                      Verify account &rarr;
                    </a>
                    <p style="margin: 28px 0 0; font-size: 13px; color: #9b958e; line-height: 1.6;">
                      This link expires in 1 hour. If you didn't create an account, you can safely ignore this email.
                    </p>
                  </td>
                </tr>
                <tr>
                  <td style="padding: 0 40px 32px;">
                    <div style="border-top: 1px solid #e8e6e1; padding-top: 20px;">
                      <p style="margin: 0; font-size: 12px; color: #b5b0a8; line-height: 1.5;">
                        If the button doesn't work, copy this link:<br/>
                        <a href="${verifyUrl}" style="color: #c15f3c; text-decoration: underline; word-break: break-all;">${verifyUrl}</a>
                      </p>
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
    `,
  });
  logger.info({ userId: user.id }, '[AUTH] Verification email sent');
}

type VerificationResult =
  | { kind: 'invalid' | 'deleted' | 'inactive' | 'verified' }
  | { kind: 'success'; user: User; sessionId: string };

function verifyUnavailable(): ServiceUnavailableError {
  return new ServiceUnavailableError('Email verification is temporarily unavailable. Please try again.');
}

function newLinkRequired(): ServiceUnavailableError {
  return new ServiceUnavailableError('Verification did not complete. Please request a new verification link.', 'VERIFICATION_RETRY');
}

export async function verifyAccount(
  token: string,
  deviceInfo?: string,
  ipAddress?: string,
): Promise<AuthResult> {
  assertRedisReady('Email verification');
  const invalid = (): BadRequestError => new BadRequestError('Invalid or expired verification token', 'INVALID_VERIFICATION_TOKEN');
  const userId = await verificationLinks.findOwner(token).catch(() => { throw verifyUnavailable(); });
  if (!userId) throw invalid();

  const refreshToken = generateRefreshToken();
  const expiresAt = getRefreshTokenExpiresAt();
  let consumed = false;
  let result: VerificationResult;
  try {
    result = await runAccountMutation<VerificationResult>(async tx => {
      // The account row orders verification against ban, deletion and sign-in.
      // A transaction retry may proceed only before the irreversible Redis step.
      if (consumed) throw newLinkRequired();
      const account = await authRepo.lockUser(tx, userId);
      consumed = await verificationLinks.consume(userId, token).catch(() => { throw newLinkRequired(); });
      if (!consumed) return { kind: 'invalid' };
      if (!account || account.deletedAt) return { kind: 'deleted' };
      if (!account.isActive) return { kind: 'inactive' };
      if (account.emailVerifiedAt) return { kind: 'verified' };

      const user = await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
      const session = await sessionRepository.createSession({ userId, deviceInfo, ipAddress, expiresAt }, tx);
      await authRepo.createRefreshToken({ token: refreshToken, userId, sessionId: session.id, expiresAt }, tx);
      return { kind: 'success', user, sessionId: session.id };
    });
  } catch (error) {
    // MySQL can roll back even after Redis consumed the link. Never reinstate
    // the old link, since a newer one might already have been issued.
    if (consumed) {
      logger.warn({ userId }, '[AUTH] Verification transaction did not complete');
      throw newLinkRequired();
    }
    throw error;
  }

  switch (result.kind) {
    case 'invalid': throw invalid();
    case 'deleted': throw new NotFoundError('User not found', 'USER_NOT_FOUND');
    case 'inactive': throw new ForbiddenError(
      'This account has been deactivated. Contact support if you think this is a mistake.', ACCOUNT_DEACTIVATED,
    );
    case 'verified': throw new BadRequestError('This email address is already verified', 'ALREADY_VERIFIED');
    case 'success': break;
  }

  const { user, sessionId } = result;
  const accessToken = signAccessToken({ userId, role: user.role, sessionId });
  logger.info({ userId }, '[AUTH] Account verified');

  // Send welcome email (best-effort — don't fail verification if email fails)
  const safeName = user.firstName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const dashboardUrl = `${env.CLIENT_URL}/dashboard`;

  try {
    await sendEmail({
      to: user.email,
      subject: 'Welcome — your account is verified!',
      html: `
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f4f3ee; padding: 40px 20px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;">
          <tr>
            <td align="center">
              <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 480px; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.06); border-left: 4px solid #c15f3c;">
                <tr>
                  <td style="padding: 40px;">
                    <p style="margin: 0 0 20px; font-size: 12px; font-weight: 600; color: #c15f3c; text-transform: uppercase; letter-spacing: 1.5px;">Welcome</p>
                    <h1 style="margin: 0 0 8px; font-size: 22px; font-weight: 600; color: #1a170f;">You're all set!</h1>
                    <p style="margin: 0 0 28px; font-size: 15px; color: #6b6560; line-height: 1.6;">
                      Hi ${safeName}, your account has been verified. You can now access all features of the app.
                    </p>
                    <a href="${dashboardUrl}" style="display: inline-block; background-color: #1a170f; color: #ffffff; padding: 14px 32px; border-radius: 10px; text-decoration: none; font-size: 15px; font-weight: 600;">
                      Go to dashboard &rarr;
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      `,
    });
  } catch {
    logger.error({ userId }, '[AUTH] Failed to send welcome email');
  }

  return { user: sanitizeUser(user), accessToken, refreshToken };
}
