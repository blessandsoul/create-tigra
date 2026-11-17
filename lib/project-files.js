import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, rename, rmdir, rm } from 'node:fs/promises';
import path from 'node:path';

// Existing Tigra checkouts already ignore .env.*.local. Recovery can contain
// original dotenv bytes and must be private there before a scaffold upgrade.
export const INSTALL_PREFIX = '.env.create-tigra-install';
export const INSTALL_STATE = `${INSTALL_PREFIX}.local`;

export function privateInstallerPath(root, label) {
  return path.join(root, `${INSTALL_PREFIX}-${label}-${randomUUID()}.local`);
}

export function pathParts(relative) {
  const parts = relative.split(/[\\/]/);
  if (parts.some((part) => !part || part === '.' || part === '..' || /[:\0]/.test(part) ||
      (process.platform === 'win32' && (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) {
    throw new Error('Invalid project-relative path');
  }
  return parts;
}

export function nextModuleMigration(entries, module, now = new Date()) {
  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const suffix = `_${module}`;
  const latest = names.at(-1);
  if (names.some((name) => name.endsWith(suffix))) throw new Error(`A ${module} migration already exists.`);
  const prefix = (date) => date.toISOString().slice(0, 19).replace(/\D/g, '');
  let candidate = `${prefix(now)}${suffix}`;
  const date = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_/.exec(latest ?? '');
  if (date && date[0].slice(0, -1) >= prefix(now)) {
    const [, year, month, day, hour, minute, second] = date;
    const previous = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
    if (Number.isFinite(previous)) candidate = `${prefix(new Date(previous + 1000))}${suffix}`;
  }
  if (latest && latest >= candidate) throw new Error(`Cannot place the ${module} migration after the existing migrations.`);
  return candidate;
}

/** Inspect every existing component, including the leaf, without following links. */
export async function projectPath(root, relative, kind) {
  const parts = pathParts(relative);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const leaf = index === parts.length - 1;
    const stat = await lstat(current).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) return { file: path.join(root, ...parts), stat: null };
    const valid = leaf && kind !== 'directory'
      ? (stat.isFile() && stat.nlink === 1) || (!kind && stat.isDirectory())
      : stat.isDirectory();
    if (stat.isSymbolicLink() || !valid) throw new Error(`Unsafe project path: ${relative}`);
    if (leaf) return { file: current, stat };
  }
}

export async function createParents(root, relative) {
  const parts = pathParts(relative);
  for (let length = 1; length < parts.length; length++) {
    const dir = await projectPath(root, parts.slice(0, length).join('/'), 'directory');
    if (!dir.stat) await mkdir(dir.file);
  }
}

/** Keep failed generation private. A nonempty destination always wins a competing rename. */
export async function stageScaffold(parent, name, generate) {
  const root = await realpath(parent);
  const target = await projectPath(root, name, 'directory');
  if (target.stat && (await readdir(target.file)).length) {
    throw new Error(`Directory "${name}" already exists and is not empty.`);
  }
  const stage = privateInstallerPath(root, 'scaffold');
  await mkdir(stage, { mode: 0o700 });
  try {
    await generate(stage);
    const current = await projectPath(root, name, 'directory');
    if (current.stat && (!target.stat || current.stat.dev !== target.stat.dev || current.stat.ino !== target.stat.ino)) {
      throw new Error(`Directory "${name}" changed during generation.`);
    }
    // Keep the scratch tree private until publication and give the finished
    // checkout the same directory permissions as an ordinary scaffold.
    await chmod(stage, (current.stat?.mode ?? (0o777 & ~process.umask())) & 0o777);
    if (current.stat) {
      // rmdir refuses a directory another process has populated while we generated.
      await rmdir(current.file);
    }
    try {
      await rename(stage, target.file);
    } catch (error) {
      if (current.stat) await mkdir(target.file).catch(() => {});
      throw error;
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
