/**
 * Users Controller
 *
 * Request handlers for user endpoints.
 */

import type { FastifyRequest, FastifyReply } from 'fastify';
import { usersService } from './users.service.js';
import { validateFileSize } from '@libs/storage/file-validator.js';
import { successResponse } from '@shared/responses/successResponse.js';
import { clearAuthCookies } from '@libs/cookies.js';
import { ChangePasswordSchema, AdminChangePasswordSchema, DeleteAccountSchema } from './users.schemas.js';
import type { UpdateProfileInput } from './users.schemas.js';
import type { AuthenticatedRequest } from '@shared/types/index.js';
import { logger } from '@libs/logger.js';
import { AppError } from '@shared/errors/AppError.js';
import { BadRequestError } from '@shared/errors/errors.js';

/**
 * Users Controller Class
 *
 * Handles HTTP requests for user operations.
 */
class UsersController {
  /**
   * Upload avatar handler
   *
   * POST /api/v1/users/avatar
   * Requires: multipart/form-data with file field
   * Auth: Required (JWT)
   *
   * @param request - Fastify request (authenticated)
   * @param reply - Fastify reply
   */
  async uploadAvatar(request: AuthenticatedRequest, reply: FastifyReply): Promise<void> {
    let image: { buffer: Buffer; filename: string; mimetype: string } | undefined;
    // The parser enforces the part, field and one-file caps throughout the form.
    // Save only after it finishes so a limit after the image has the same effect
    // as a limit before it. Only the bounded image buffer reaches the service.
    for await (const part of request.parts()) {
      if (part.type === 'field') {
        if (part.fieldnameTruncated || part.valueTruncated) {
          throw new AppError('MULTIPART_LIMIT', 'A form field exceeds the upload limit', 413);
        }
        continue;
      }
      const buffer = await part.toBuffer();
      validateFileSize(buffer, part.file.truncated);
      image = { buffer, filename: part.filename, mimetype: part.mimetype };
    }

    if (request.raw.aborted) throw new BadRequestError('Avatar upload did not finish', 'INVALID_MULTIPART');
    if (!image) throw new BadRequestError('No file uploaded', 'NO_FILE');

    // Get target user ID (set by resolveMe or resolveTargetUser middleware)
    const userId = request.targetUserId!;

    logger.info({
      msg: 'Avatar upload request',
      userId,
      filename: image.filename,
      mimetype: image.mimetype,
      size: image.buffer.length,
    });

    // Call service to process and save avatar
    const { avatarUrl } = await usersService.uploadAvatar(userId, image.buffer, image.filename, request.user);

    return reply.send(successResponse('Avatar uploaded successfully', { avatarUrl }));
  }

  /**
   * Delete avatar handler
   *
   * DELETE /api/v1/users/avatar
   * Auth: Required (JWT)
   *
   * @param request - Fastify request (authenticated)
   * @param reply - Fastify reply
   */
  async deleteAvatar(request: AuthenticatedRequest, reply: FastifyReply): Promise<void> {
    // Get target user ID (set by resolveMe or resolveTargetUser middleware)
    const userId = request.targetUserId!;

    logger.info({ msg: 'Avatar delete request', userId });

    // Call service to delete avatar
    await usersService.deleteAvatar(userId, request.user);

    return reply.send(successResponse('Avatar deleted successfully', null));
  }

  /**
   * Update profile handler
   *
   * PATCH /api/v1/users/me
   * Auth: Required (JWT)
   *
   * @param request - Fastify request (authenticated)
   * @param reply - Fastify reply
   */
  async updateProfile(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const userId = request.targetUserId!;
    const body = request.body as UpdateProfileInput;

    logger.info({ msg: 'Update profile request', userId });

    const updatedUser = await usersService.updateProfile(userId, body, request.user);

    return reply.send(successResponse('Profile updated successfully', updatedUser));
  }

  /**
   * Change password handler
   *
   * PATCH /api/v1/users/me/password
   * Auth: Required (JWT)
   *
   * @param request - Fastify request (authenticated)
   * @param reply - Fastify reply
   */
  async changePassword(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const userId = request.targetUserId!;
    const isAdminAction = request.isAdminAction ?? false;

    if (isAdminAction) {
      const parsed = AdminChangePasswordSchema.parse(request.body);
      logger.info({ msg: 'Admin change password request', targetUserId: userId, adminUserId: request.user.userId });
      await usersService.changePassword(userId, parsed, request.user);
    } else {
      const parsed = ChangePasswordSchema.parse(request.body);
      logger.info({ msg: 'Change password request', userId });
      // Keep the device that asked signed in; every other session ends.
      await usersService.changePassword(userId, parsed, request.user);
    }

    return reply.send(successResponse('Password changed successfully', null));
  }

  /**
   * Delete account handler
   *
   * DELETE /api/v1/users/me
   * Auth: Required (JWT)
   *
   * @param request - Fastify request (authenticated)
   * @param reply - Fastify reply
   */
  async deleteAccount(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const userId = request.targetUserId!;
    const isAdminAction = request.isAdminAction ?? false;

    if (isAdminAction) {
      logger.info({ msg: 'Admin delete account request', targetUserId: userId, adminUserId: request.user.userId });
      await usersService.deleteAccount(userId, request.user);
    } else {
      const parsed = DeleteAccountSchema.parse(request.body);
      logger.info({ msg: 'Delete account request', userId });
      await usersService.deleteAccount(userId, request.user, parsed.password);
    }

    // Only clear cookies if the user is deleting their OWN account
    if (!isAdminAction) {
      clearAuthCookies(reply);
    }

    return reply.send(successResponse('Account deleted successfully', null));
  }
}

// Export singleton instance
export const usersController = new UsersController();
