import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { env } from '@config/env.js';
import { sendEmail } from '@libs/email.js';
import { enqueueAuthMail, startAuthMailWorker } from './auth-mail-queue.js';
import { findUserByEmail } from './auth.repo.js';
import { issueRecoveryToken } from './recovery.store.js';

const stream = 'pw-recovery:jobs';
const group = 'password-recovery';

export function enqueueRecovery(email: string): Promise<void> {
  return enqueueAuthMail(stream, email, 'public', 1_000, 'Password reset');
}

async function deliver(id: string, email: string): Promise<void> {
  const user = await findUserByEmail(email);
  if (!user) return;

  // The job ID and account pin the same link across retries. The scoped HMAC
  // keeps the link unpredictable to anyone who can only read Redis.
  const token = createHmac('sha256', env.JWT_SECRET)
    .update(`tigra/password-recovery/v1/${id}/${user.id}`)
    .digest('hex');
  if (!await issueRecoveryToken(user.id, token, id)) return;

  const link = `${env.CLIENT_URL}/reset-password?token=${token}`;
  // Redis IDs can overlap across deployments that share one Resend account.
  const deliveryKey = createHmac('sha256', env.JWT_SECRET)
    .update(`tigra/password-recovery-delivery/v1/${env.CLIENT_URL}/${id}`)
    .digest('hex');
  await sendEmail({
    to: user.email,
    subject: 'Reset your password',
    html: `<p>We received a request to reset your password.</p>
      <p><a href="${link}">Reset password</a></p>
      <p>The link expires in one hour. If you did not request a reset, you can ignore this email.</p>`,
    idempotencyKey: `password-recovery/${deliveryKey}`,
  });
}

export function startPasswordRecoveryJob(app: FastifyInstance): void {
  startAuthMailWorker(app, stream, group, deliver);
}
