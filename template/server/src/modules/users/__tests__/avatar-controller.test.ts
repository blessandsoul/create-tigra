import { beforeEach, expect, it, vi } from 'vitest';
import type { FastifyReply } from 'fastify';
import type { Multipart } from '@fastify/multipart';
import type { AuthenticatedRequest } from '@shared/types/index.js';
import { usersController } from '../users.controller.js';
import { usersService } from '../users.service.js';

vi.mock('../users.service.js', () => ({ usersService: { uploadAvatar: vi.fn() } }));

const image = Buffer.from('fixture image buffer');
const first = {
  type: 'file', filename: 'fixture.png', mimetype: 'image/png',
  file: { truncated: false },
  toBuffer: async (): Promise<Buffer> => image,
} as Multipart;

function fixture(parts: () => AsyncGenerator<Multipart>): AuthenticatedRequest {
  return {
    targetUserId: 'fixture-user',
    user: { userId: 'fixture-user' },
    file: async (): Promise<Multipart> => first,
    parts,
  } as unknown as AuthenticatedRequest;
}
const reply = { send: vi.fn() } as unknown as FastifyReply;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(usersService.uploadAvatar).mockResolvedValue({ avatarUrl: '/uploads/fixture.webp' });
});

it.each(['FST_FIELDS_LIMIT', 'FST_FILES_LIMIT'])('waits for a late %s before publishing', async code => {
  const request = fixture(async function* () {
    yield first;
    throw Object.assign(new Error('Multipart limit fixture'), { code, statusCode: 413 });
  });
  await expect(usersController.uploadAvatar(request, reply)).rejects.toMatchObject({ code, statusCode: 413 });
  expect(usersService.uploadAvatar).not.toHaveBeenCalled();
});

it('rejects a field that the parser truncated after the first file', async () => {
  const request = fixture(async function* () {
    yield first;
    yield { type: 'field', fieldnameTruncated: false, valueTruncated: true } as Multipart;
  });
  await expect(usersController.uploadAvatar(request, reply)).rejects.toMatchObject({
    code: 'MULTIPART_LIMIT', statusCode: 413,
  });
  expect(usersService.uploadAvatar).not.toHaveBeenCalled();
});
