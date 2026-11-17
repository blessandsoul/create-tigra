/**
 * File Storage Service
 *
 * Handles local file system operations for user-uploaded files.
 *
 * ── Two-tier storage (security: closes the @fastify/static over-exposure) ──────
 * PUBLIC tier  (UPLOAD_PUBLIC_DIR, default <cwd>/uploads/public):
 *   uploads/public/users/{userId}/<media-type>/ — avatars and other assets meant
 *   to be world-readable. THIS is the only directory @fastify/static serves at
 *   /uploads/, so a private file can never leak through the static mount.
 * PRIVATE tier (UPLOAD_PRIVATE_DIR, default <cwd>/uploads/private):
 *   uploads/private/users/{userId}/ — sensitive files. Lives OUTSIDE the static
 *   root and is reachable ONLY through the auth-gated, owner-scoped streaming
 *   route GET /api/v1/files/:filename (see src/modules/files/).
 *
 * Public avatar URLs look like `/uploads/users/{id}/avatar/avatar-<16 hex>.webp`:
 * the static mount serves UPLOAD_PUBLIC_DIR at prefix `/uploads/`.
 *
 * ── Public files never change under the same name ──────────────────────────
 * Every new avatar gets a NEW random filename, so a URL always means the same
 * bytes. Publishing under a fresh URL also lets replicas remove the previous
 * file without touching its replacement. Other public assets use immutable
 * caching and must follow the same rule: new content, new name.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import fs from 'fs/promises';
import path from 'path';
import { env } from '@config/env.js';
import { logger } from '@libs/logger.js';
import { InternalError } from '@shared/errors/errors.js';

export interface AvatarFile {
  userId: string;
  filename: string;
}

export function avatarFileUrl({ userId, filename }: AvatarFile): string {
  return `/uploads/users/${userId}/avatar/${filename}`;
}

function validAvatarFilename(filename: string): boolean {
  return /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.webp$/u.test(filename);
}

/** Only accept the stored URL for an exact avatar file owned by this account. */
export function avatarFileFromUrl(userId: string, url: string | null): AvatarFile | null {
  if (!url) return null;
  const filename = path.posix.basename(url);
  const file = { userId, filename };
  return validAvatarFilename(filename) && url === avatarFileUrl(file) ? file : null;
}

/** How uploadDirsOnContainerDisk looks at the disk (injectable for tests). */
export interface DiskProbe {
  exists(p: string): boolean;
  /** The filesystem device id of a path (fs.stat().dev). */
  device(p: string): number;
}

const realDisk: DiskProbe = {
  exists: (p) => existsSync(p),
  device: (p) => statSync(p).dev,
};

/**
 * Upload folders that sit on the container's own disk and would therefore be
 * lost on the next deploy (Coolify starts a fresh container each time).
 *
 * Only in production inside a Docker container (/.dockerenv exists): there the
 * container's writable layer is "/", and a folder on the same device as "/" is
 * not on a mounted volume. Never in dev or test, never outside a container (a
 * plain server's disk is persistent), and a folder that cannot be checked is
 * left out rather than guessed. The caller only warns: a project that stores
 * no files must still start.
 */
export function uploadDirsOnContainerDisk(
  dirs: readonly string[],
  nodeEnv: string,
  disk: DiskProbe = realDisk,
): string[] {
  if (nodeEnv !== 'production' || !disk.exists('/.dockerenv')) return [];
  try {
    const rootDevice = disk.device('/');
    return dirs.filter((dir) => {
      try {
        return disk.device(dir) === rootDevice;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

/**
 * File Storage Service
 *
 * Manages local file storage with per-user directories.
 * All user media lives under {tier}/users/{userId}/ for easy per-user cleanup.
 */
class FileStorageService {
  /** PUBLIC tier root — served as static files at /uploads/ (world-readable). */
  private readonly publicDir: string;
  /** PRIVATE tier root — NEVER served statically; auth-gated route only. */
  private readonly privateDir: string;
  /** {publicDir}/users — per-user public media. */
  private readonly publicUsersDir: string;
  /** {privateDir}/users — per-user private media. */
  private readonly privateUsersDir: string;

  constructor() {
    // Env-driven base paths, optional with <cwd>/uploads/{public,private}
    // defaults so a clean env still boots (see src/config/env.ts).
    this.publicDir = env.UPLOAD_PUBLIC_DIR ?? path.join(process.cwd(), 'uploads', 'public');
    this.privateDir = env.UPLOAD_PRIVATE_DIR ?? path.join(process.cwd(), 'uploads', 'private');
    this.publicUsersDir = path.join(this.publicDir, 'users');
    this.privateUsersDir = path.join(this.privateDir, 'users');
  }

  /** PUBLIC tier root — read by app.ts to scope the @fastify/static mount. */
  getPublicDir(): string {
    return this.publicDir;
  }

  /** PRIVATE tier root — read by the files route for path-containment checks. */
  getPrivateDir(): string {
    return this.privateDir;
  }

  /**
   * Gets the base PUBLIC directory for a user's media
   */
  private getUserDir(userId: string): string {
    return path.join(this.publicUsersDir, userId);
  }

  /**
   * Gets the PRIVATE per-user directory
   */
  private getUserPrivateDir(userId: string): string {
    return path.join(this.privateUsersDir, userId);
  }

  /**
   * Gets the avatar directory for a user (PUBLIC tier)
   */
  private getUserAvatarDir(userId: string): string {
    return path.join(this.getUserDir(userId), 'avatar');
  }

  allocateAvatar(userId: string): AvatarFile {
    return { userId, filename: `avatar-${randomBytes(8).toString('hex')}.webp` };
  }

  /** Rename only a complete optimized image, on the same volume as its final URL. */
  async publishAvatar(file: AvatarFile, buffer: Buffer): Promise<void> {
    const { image, temporary, dir } = this.avatarPaths(file);
    try {
      await this.ensureDirectoryExists(dir);
      await fs.writeFile(temporary, buffer, { flag: 'wx' });
      await fs.rename(temporary, image);
    } catch (error) {
      logger.error({ err: error, userId: file.userId, msg: 'Failed to publish avatar' });
      throw new InternalError('Failed to save avatar file', 'FILE_SAVE_FAILED');
    }
  }

  /** Only the queued file and its temporary sibling belong to this operation. */
  async removeAvatarFile(file: AvatarFile): Promise<void> {
    const { image, temporary, dir } = this.avatarPaths(file);
    await fs.rm(image, { force: true });
    await fs.rm(temporary, { force: true });
    try {
      await fs.rmdir(dir);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }

  private avatarPaths(file: AvatarFile): { image: string; temporary: string; dir: string } {
    if (!validAvatarFilename(file.filename)) throw new Error('Invalid stored avatar filename');
    const dir = this.getUserAvatarDir(file.userId);
    return { dir, image: path.join(dir, file.filename), temporary: path.join(dir, `.${file.filename}.tmp`) };
  }

  /**
   * Deletes all media for a user: the public directory (avatars) AND the
   * private directory (owner-only files).
   *
   * Used by the cleanup job when permanently purging deleted accounts, which
   * promises that nothing of the user remains. It used to delete only the
   * public tier, so private files outlived the account.
   * No-op for a directory that doesn't exist.
   *
   * @param userId - User's unique ID
   *
   * @example
   * ```typescript
   * await fileStorageService.deleteUserMedia(userId);
   * ```
   */
  async deleteUserMedia(userId: string): Promise<void> {
    try {
      for (const dir of [this.getUserDir(userId), this.getUserPrivateDir(userId)]) {
        // force tolerates missing media. Other filesystem errors must reach
        // the purge worker so it keeps the retry record in MySQL.
        await fs.rm(dir, { recursive: true, force: true });
      }

      logger.info({ msg: 'User media deleted successfully', userId });
    } catch (error) {
      logger.error({ err: error, msg: 'Failed to delete user media', userId });
      throw new InternalError('Failed to delete user media', 'FILE_DELETE_FAILED');
    }
  }

  /**
   * Sanitizes a single-segment filename for safe disk storage.
   *
   * Strips every path component (returns only the basename) and rejects any
   * remaining traversal/separator/null-byte chars, so the result can never
   * escape the user's private directory. This is a storage-side guard; the
   * files route applies its OWN validation + path-containment check on read.
   *
   * Returns null for an unusable name so reads can answer 404.
   */
  private sanitizePrivateFilename(filename: string): string | null {
    // Reject obvious traversal/separator/null-byte input up front.
    if (!filename || filename.includes('\0') || filename.includes('/') || filename.includes('\\')) {
      return null;
    }
    // Collapse to the basename and drop any leading dots so `..`/`.` can't slip
    // through; keep a conservative allowlist (letters, digits, . _ -).
    const base = path.basename(filename).replace(/^\.+/, '');
    return base.replace(/[^a-zA-Z0-9._-]/g, '') || null;
  }

  /**
   * Saves a PRIVATE file for a user (PRIVATE tier — never served statically).
   *
   * Writes to UPLOAD_PRIVATE_DIR/users/{userId}/<sanitized-filename>. The file
   * is reachable ONLY through the auth-gated, owner-scoped route
   * GET /api/v1/files/:filename — there is no static mount over this tier.
   *
   * @param userId - User's unique ID (the owner; scopes the directory)
   * @param filename - Desired filename (sanitized to a safe single segment)
   * @param buffer - File contents
   * @returns The sanitized filename and the owner-scoped absolute path
   */
  async savePrivateFile(
    userId: string,
    filename: string,
    buffer: Buffer
  ): Promise<{ filename: string; path: string }> {
    try {
      const safeName = this.sanitizePrivateFilename(filename);
      if (!safeName) throw new InternalError('Invalid private filename', 'INVALID_FILENAME');
      const userDir = this.getUserPrivateDir(userId);
      await this.ensureDirectoryExists(userDir);

      const filePath = path.join(userDir, safeName);
      await fs.writeFile(filePath, buffer);

      logger.info({
        msg: 'Private file saved successfully',
        userId,
        filename: safeName,
        fileSize: buffer.length,
      });

      return { filename: safeName, path: filePath };
    } catch (error) {
      if (error instanceof InternalError) throw error;
      logger.error({ err: error, msg: 'Failed to save private file', userId });
      throw new InternalError('Failed to save private file', 'FILE_SAVE_FAILED');
    }
  }

  /**
   * Resolves the absolute path of a PRIVATE file for a user.
   *
   * Owner-scoped by construction: the path is derived from the supplied userId
   * (the AUTHENTICATED user at the call site) — never a client-supplied owner.
   * Returns the path WITHOUT touching disk; the caller checks existence and
   * re-asserts path containment before streaming.
   *
   * @param userId - User's unique ID (the owner)
   * @param filename - File name within the user's private directory
   * @returns An owner-scoped absolute path, or null for an unusable name
   */
  getPrivateFilePath(userId: string, filename: string): string | null {
    const safeName = this.sanitizePrivateFilename(filename);
    return safeName ? path.join(this.getUserPrivateDir(userId), safeName) : null;
  }

  /**
   * Ensures a directory exists, creates it if not
   *
   * @param dirPath - Directory path
   * @private
   */
  private async ensureDirectoryExists(dirPath: string): Promise<void> {
    try {
      await fs.access(dirPath);
    } catch {
      // Directory doesn't exist, create it
      await fs.mkdir(dirPath, { recursive: true });
      logger.info({ msg: 'Created directory', dirPath });
    }
  }

  /**
   * Initializes the upload directory structure
   *
   * Creates BOTH tiers (public + private) and their per-user subdirectories if
   * they don't exist. Should be called at application startup. Creating the
   * public dir up front matters because @fastify/static is mounted on it.
   */
  async initialize(): Promise<void> {
    try {
      await this.ensureDirectoryExists(this.publicDir);
      await this.ensureDirectoryExists(this.publicUsersDir);
      await this.ensureDirectoryExists(this.privateDir);
      await this.ensureDirectoryExists(this.privateUsersDir);
      logger.info({
        msg: 'File storage initialized',
        publicDir: this.publicDir,
        privateDir: this.privateDir,
      });
    } catch (error) {
      logger.error({ err: error, msg: 'Failed to initialize file storage' });
      throw new InternalError('Failed to initialize file storage', 'STORAGE_INIT_FAILED');
    }
  }

  /**
   * Warns (once per tier, at boot) when an upload tier is not on a mounted
   * volume in a production container, so uploads would vanish on the next
   * deploy. The deploy step it points to is in the README and
   * .env.example.production. Never stops the server.
   */
  warnIfUploadsNotPersistent(): void {
    for (const dir of uploadDirsOnContainerDisk([this.publicDir, this.privateDir], env.NODE_ENV)) {
      logger.warn(
        { dir },
        `[STORAGE] ${dir} is not on a mounted volume: uploaded files will be lost on the next deploy. ` +
          'In Coolify add a volume mount at /app/uploads (Storages → Add Volume Mount).',
      );
    }
  }
}

// Export singleton instance
export const fileStorageService = new FileStorageService();
