import { beforeEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { env } from '@config/env.js';
import { enqueueRecovery, startPasswordRecoveryJob } from '../recovery.queue.js';
import { findUserByEmail } from '../auth.repo.js';
import { issueRecoveryToken } from '../recovery.store.js';
import { sendEmail } from '@libs/email.js';
import { startRecurringJob } from '@/jobs/schedule.js';
import { testUsers } from '@/test/setup.js';

const redis = vi.hoisted(() => ({
  status: 'ready',
  eval: vi.fn(),
  xgroup: vi.fn(),
  xautoclaim: vi.fn(),
  xreadgroup: vi.fn(),
  xpending: vi.fn(),
}));
vi.mock('@libs/redis.js', () => ({ getRedis: (): typeof redis => redis }));
vi.mock('../auth.repo.js');
vi.mock('../recovery.store.js');
vi.mock('@libs/email.js');
vi.mock('@/jobs/schedule.js');

const address = 'test@example.com';
const user = testUsers.validUser;
let id: string;

beforeEach(() => {
  vi.resetAllMocks();
  redis.status = 'ready';
  id = `${Date.now()}-0`;
  redis.eval.mockResolvedValue(0);
  redis.xgroup.mockResolvedValue('OK');
  redis.xautoclaim.mockResolvedValue(['0-0', [], []]);
  redis.xreadgroup.mockResolvedValue(null);
  vi.mocked(findUserByEmail).mockResolvedValue(user);
  vi.mocked(issueRecoveryToken).mockResolvedValue(true);
});

function worker(): { run: () => Promise<unknown>; close: () => Promise<void>; consumer: () => string } {
  const addHook = vi.fn();
  startPasswordRecoveryJob({ addHook } as unknown as FastifyInstance);
  const run = vi.mocked(startRecurringJob).mock.lastCall![1].run;
  return {
    run,
    close: addHook.mock.lastCall![1] as () => Promise<void>,
    consumer: () => redis.xautoclaim.mock.lastCall?.[2] as string,
  };
}

function claim(attempt: number, entry = id): void {
  redis.xpending.mockImplementation(async () => [[entry, redis.xautoclaim.mock.lastCall![2], 0, attempt]]);
}

function newJob(entry = id, fields = ['email', address]): void {
  redis.xreadgroup.mockResolvedValueOnce([['pw-recovery:jobs', [[entry, fields]]]]);
}

it('admits requests independently of account lookup', async () => {
  await expect(enqueueRecovery(address)).resolves.toBeUndefined();
  expect(findUserByEmail).not.toHaveBeenCalled();
});

it('maps quota and admission failure to their public errors', async () => {
  redis.eval.mockResolvedValueOnce(20_000).mockResolvedValueOnce(-1).mockRejectedValueOnce(new Error('private'));
  await expect(enqueueRecovery(address)).rejects.toMatchObject({ code: 'EMAIL_RATE_LIMITED', retryAfterSeconds: 20 });
  await expect(enqueueRecovery(address)).rejects.toMatchObject({ statusCode: 503 });
  await expect(enqueueRecovery(address)).rejects.toMatchObject({ statusCode: 503 });
});

it('sends only to the stored account address and finishes delivery', async () => {
  const job = worker();
  newJob();
  claim(1);
  await job.run();
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
    to: user.email, idempotencyKey: expect.stringMatching(/^password-recovery\/[0-9a-f]{64}$/),
  }));
  expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'pw-recovery:jobs', 'password-recovery', id, job.consumer());
});

it('keeps delivery keys distinct when deployments share a mail provider', async () => {
  const job = worker();
  newJob();
  claim(1);
  await job.run();

  const originalUrl = env.CLIENT_URL;
  try {
    env.CLIENT_URL = 'https://other-deployment.example.test';
    newJob(); // Independent Redis streams can assign the same ID.
    await job.run();
  } finally {
    env.CLIENT_URL = originalUrl;
  }
  const keys = vi.mocked(sendEmail).mock.calls.map(([message]) => message.idempotencyKey);
  expect(new Set(keys).size).toBe(2);
});

it('handles unknown accounts and obsolete generations without sending email', async () => {
  const job = worker();
  newJob();
  claim(1);
  vi.mocked(findUserByEmail).mockResolvedValueOnce(null);
  await job.run();
  newJob();
  vi.mocked(issueRecoveryToken).mockResolvedValueOnce(false);
  await job.run();
  expect(sendEmail).not.toHaveBeenCalled();
  expect(redis.eval).toHaveBeenCalledTimes(2);
});

it('preserves a failed delivery for a single retry with the same link and key', async () => {
  const job = worker();
  newJob();
  claim(1);
  vi.mocked(sendEmail).mockRejectedValueOnce(new Error('fixture failure'));
  await job.run();
  expect(redis.eval).not.toHaveBeenCalled();

  redis.xautoclaim.mockResolvedValueOnce(['0-0', [[id, ['email', address]]], []]);
  claim(2);
  await job.run();
  expect(vi.mocked(sendEmail).mock.calls[1]?.[0]).toEqual(vi.mocked(sendEmail).mock.calls[0]?.[0]);
  expect(redis.eval).toHaveBeenCalledTimes(1);
});

it('discards expired and exhausted jobs without looking up any account', async () => {
  const job = worker();
  const expired = `${Date.now() - 301_000}-0`;
  newJob(expired);
  claim(1, expired);
  await job.run();
  newJob();
  claim(3);
  await job.run();
  expect(findUserByEmail).not.toHaveBeenCalled();
  expect(redis.eval).toHaveBeenCalledTimes(2);
});

it('joins an existing group and stops picking up work when closing', async () => {
  const job = worker();
  redis.xgroup.mockRejectedValueOnce(new Error('BUSYGROUP consumer already exists'));
  await job.run();
  expect(redis.xautoclaim).toHaveBeenCalledTimes(1);
  await job.close();
  await job.run();
  expect(redis.xautoclaim).toHaveBeenCalledTimes(1);
});

it('does not send a job whose lease already belongs to another worker', async () => {
  const job = worker();
  newJob();
  redis.xpending.mockResolvedValue([[id, 'other-worker', 0, 2]]);
  await job.run();
  expect(sendEmail).not.toHaveBeenCalled();
  expect(redis.eval).not.toHaveBeenCalled();
});
