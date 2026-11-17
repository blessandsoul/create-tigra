import type { FastifyRequest, FastifyReply } from 'fastify';
import { successResponse } from '@shared/responses/successResponse.js';
import { UnauthorizedError, ForbiddenError } from '@shared/errors/errors.js';
import { isAppError } from '@shared/errors/AppError.js';
import { setAuthCookies, clearAuthCookies } from '@libs/cookies.js';
import { getClientIp } from '@libs/client-ip.js';
import type { JwtPayload } from '@shared/types/index.js';
import type {
  RegisterInput,
  LoginInput,
  ForgotPasswordInput,
  ResetPasswordInput,
} from './auth.schemas.js';
import * as authService from './auth.service.js';

export async function register(
  request: FastifyRequest<{ Body: RegisterInput }>,
  reply: FastifyReply,
): Promise<void> {
  const deviceInfo = request.headers['user-agent'];
  const ipAddress = getClientIp(request);

  const result = await authService.register(request.body, deviceInfo, ipAddress);

  if (result.requiresVerification) {
    reply.status(201).send(
      successResponse('Registration successful. Please verify your email address to continue.', { user: result.user }),
    );
    return;
  }

  setAuthCookies(reply, result.accessToken!, result.refreshToken!);
  reply.status(201).send(successResponse('User registered successfully', { user: result.user }));
}

export async function login(
  request: FastifyRequest<{ Body: LoginInput }>,
  reply: FastifyReply,
): Promise<void> {
  const deviceInfo = request.headers['user-agent'];
  const ipAddress = getClientIp(request);

  const result = await authService.login(request.body, deviceInfo, ipAddress);

  setAuthCookies(reply, result.accessToken, result.refreshToken);
  reply.send(successResponse('Logged in successfully', { user: result.user }));
}

export async function refresh(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const refreshToken = request.cookies.refresh_token;
  if (!refreshToken) {
    clearAuthCookies(reply);
    throw new UnauthorizedError('Refresh token not provided', 'MISSING_REFRESH_TOKEN');
  }

  try {
    const tokens = await authService.refresh(refreshToken);
    setAuthCookies(reply, tokens.accessToken, tokens.refreshToken);
    reply.send(successResponse('Token refreshed successfully', null));
  } catch (error) {
    // Session is definitively dead (refresh token revoked, user gone, inactive).
    // Clear all auth cookies so the browser stops replaying them — otherwise the
    // client keeps retrying refresh and middleware keeps redirecting, producing
    // an infinite loop that trips the rate limiter.
    // Except a lost race with a parallel refresh (REFRESH_TOKEN_ROTATED): that
    // browser already holds the winner's fresh cookies, and clearing them here
    // would sign it out.
    const lostRace = isAppError(error) && error.code === authService.REFRESH_TOKEN_ROTATED;
    if (!lostRace && (error instanceof UnauthorizedError || error instanceof ForbiddenError)) {
      clearAuthCookies(reply);
    }
    throw error;
  }
}

export async function logout(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  // Verify the cookie explicitly. Logout also accepts a refresh cookie when
  // the access cookie has expired, and works as an idempotent anonymous call.
  let accessSession: Pick<JwtPayload, 'userId' | 'sessionId'> | undefined;
  if (request.cookies.access_token) {
    try {
      const { userId, sessionId } = request.server.jwt.verify<JwtPayload>(request.cookies.access_token);
      if (typeof userId === 'string' && userId && typeof sessionId === 'string' && sessionId) {
        accessSession = { userId, sessionId };
      }
    } catch {
      // The refresh credential can still identify the session.
    }
  }
  await authService.logout(request.cookies.refresh_token, accessSession);

  clearAuthCookies(reply);
  reply.send(successResponse('Logged out successfully', null));
}

export async function me(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const user = await authService.getCurrentUser(request.user.userId);
  reply.send(successResponse('Current user retrieved', user));
}

export async function getSessions(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const sessions = await authService.getUserSessions(request.user.userId);
  reply.send(successResponse('User sessions retrieved', sessions));
}

export async function logoutAllSessions(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const count = await authService.logoutAllSessions(request.user);
  clearAuthCookies(reply);
  reply.send(
    successResponse(`Successfully logged out from ${count} session(s)`, { count }),
  );
}

export async function forgotPassword(
  request: FastifyRequest<{ Body: ForgotPasswordInput }>,
  reply: FastifyReply,
): Promise<void> {
  await authService.forgotPassword(request.body.email);
  // The queue accepts work before the worker determines whether an account exists.
  reply.send(successResponse('If an account exists with that email, a reset link has been sent', null));
}

export async function resetPassword(
  request: FastifyRequest<{ Body: ResetPasswordInput }>,
  reply: FastifyReply,
): Promise<void> {
  await authService.resetPassword(request.body.token, request.body.newPassword);
  reply.send(successResponse('Password reset successfully', null));
}
