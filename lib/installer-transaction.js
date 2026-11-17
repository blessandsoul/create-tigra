import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rmdir, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createParents, INSTALL_PREFIX, INSTALL_STATE, pathParts, privateInstallerPath, projectPath } from './project-files.js';

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const ownerPattern = new RegExp(`^owner-([1-9][0-9]*)-${uuid}$`);
const journalPattern = new RegExp(`^${uuid}$`);
const digestPattern = /^[a-f0-9]{64}$/;
const hash = (buffer) => buffer === null ? null : createHash('sha256').update(buffer).digest('hex');
const folder = (file) => path.posix.dirname(file);
const stateFile = (file) => `${INSTALL_STATE}/${file}`;

function normalizedFile(relative) {
  const parts = pathParts(relative);
  if (parts.some((part) => part.toLowerCase().startsWith(INSTALL_PREFIX))) {
    throw new Error('An installer plan cannot change installer state');
  }
  return parts.join('/');
}

async function readSnapshot(root, file) {
  const entry = await projectPath(root, file, 'file');
  return entry.stat
    ? { before: await readFile(entry.file), mode: entry.stat.mode & 0o777 }
    : { before: null, mode: null };
}

function ownerAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    return true; // Insufficient permissions or ambiguous ownership must not steal a lock.
  }
}

/** Publish a nonempty directory so no process can observe a lock without an owner.
 *  Recovery claims a dead owner's unique filename with one rename. */
async function takeLock(root) {
  const mine = `owner-${process.pid}-${randomUUID()}`;
  const candidate = privateInstallerPath(root, 'candidate');
  await mkdir(candidate, { mode: 0o700 });
  try {
    await writeFile(path.join(candidate, mine), '', { flag: 'wx', mode: 0o600 });
    const lock = await projectPath(root, INSTALL_STATE, 'directory');
    if (!lock.stat) {
      try {
        await rename(candidate, lock.file);
        return lock.file;
      } catch (error) {
        if (!(await projectPath(root, INSTALL_STATE, 'directory')).stat) throw error;
      }
    }

    const owners = (await readdir(lock.file)).filter((entry) => entry.startsWith('owner-'));
    const owner = owners.length === 1 && ownerPattern.exec(owners[0]);
    const pid = Number(owner?.[1]);
    if (!owner || !Number.isSafeInteger(pid) || pid > 0x7fffffff || ownerAlive(pid)) {
      throw new Error('Another installer owns this project lock. Retry after it exits.');
    }
    const prior = await projectPath(root, stateFile(owner[0]), 'file');
    if (!prior.stat) throw new Error('The installer lock changed. Retry the command.');
    // Only one requester can move this exact filename, even if both read the old PID.
    await rename(prior.file, path.join(lock.file, mine)).catch((error) => {
      if (error.code === 'ENOENT') throw new Error('Another installer claimed recovery. Retry after it exits.');
      throw error;
    });
    return lock.file;
  } finally {
    await rm(candidate, { recursive: true, force: true });
  }
}

function tempFile(file, id, index) {
  return path.posix.join(folder(file), `${INSTALL_PREFIX}-${id}-${index}.local`);
}

/** The journal owns the temporary filename. Exclusive open and rename keep writes whole. */
async function replaceFile(root, file, temp, contents, mode, expected) {
  const destination = await projectPath(root, file, 'file');
  const staging = await projectPath(root, temp, 'file');
  const handle = await open(staging.file, 'wx', 0o600);
  try {
    await handle.writeFile(contents);
    if (mode !== null) await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (expected !== undefined && hash((await readSnapshot(root, file)).before) !== expected) {
    throw new Error(`Project file changed before publication: ${file}`);
  }
  await projectPath(root, file, 'file');
  await rename(staging.file, destination.file);
}

function parseJournal(buffer) {
  const journal = JSON.parse(buffer.toString());
  if (!journal || !journalPattern.test(journal.id ?? '') || !Array.isArray(journal.entries) ||
      !Array.isArray(journal.directories)) throw new Error('Invalid installer recovery journal');
  const files = new Set();
  const directoryCandidates = new Set();
  for (const entry of journal.entries) {
    const file = normalizedFile(entry.file);
    if (file !== entry.file || files.has(file.toLowerCase()) || !digestPattern.test(entry.after ?? '') ||
        (entry.original !== null && (typeof entry.original !== 'string' ||
          !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777))) {
      throw new Error('Invalid installer recovery journal entry');
    }
    files.add(file.toLowerCase());
    for (let dir = folder(file); dir !== '.'; dir = folder(dir)) directoryCandidates.add(dir);
  }
  if (journal.directories.some((dir) => !directoryCandidates.has(dir))) {
    throw new Error('Invalid installer recovery directories');
  }
  return journal;
}

/** Verify all files before restoring any. An intervening edit keeps the journal for inspection. */
async function recover(root) {
  const data = await readSnapshot(root, stateFile('journal.json'));
  if (!data.before) return;
  const journal = parseJournal(data.before);
  if ((await projectPath(root, stateFile('committed'), 'file')).stat) return;

  const changes = [];
  for (const [index, entry] of journal.entries.entries()) {
    const original = entry.original === null ? null : Buffer.from(entry.original, 'base64');
    const current = await readSnapshot(root, entry.file);
    const currentHash = hash(current.before);
    if (currentHash !== entry.after && currentHash !== hash(original)) {
      throw new Error(`Preserving intervening edit at ${entry.file}. Restore the installer-owned version and retry recovery.`);
    }
    changes.push({ ...entry, original, changed: currentHash !== hash(original), temp: tempFile(entry.file, journal.id, index) });
  }
  for (const change of changes.reverse()) {
    const temp = await projectPath(root, change.temp, 'file');
    if (temp.stat) await unlink(temp.file);
    if (!change.changed) continue;
    if (change.original === null) {
      if (hash((await readSnapshot(root, change.file)).before) !== change.after) {
        throw new Error(`Project file changed during recovery: ${change.file}`);
      }
      await unlink((await projectPath(root, change.file, 'file')).file);
    } else {
      await replaceFile(root, change.file, change.temp, change.original, change.mode, change.after);
    }
  }
  for (const dir of [...journal.directories].sort((a, b) => b.length - a.length)) {
    const entry = await projectPath(root, dir, 'directory');
    if (entry.stat) await rmdir(entry.file).catch((error) => {
      if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    });
  }
}

async function releaseLock(root, lock) {
  // Retire the directory while it still has an owner. A competing installer
  // sees the whole lock or no lock, and can never reuse the retired path.
  await projectPath(root, INSTALL_STATE, 'directory');
  const retired = privateInstallerPath(root, 'finished');
  await rename(lock, retired);
  await rm(retired, { recursive: true, force: true });
}

/** A patcher reads only guarded files and returns its ordered write set.
 *  No project source file is touched until the full plan and journal are ready. */
export async function installModule(project, plan) {
  const root = await realpath(project);
  const lock = await takeLock(root);
  let keepJournal = false;
  try {
    try {
      await recover(root);
    } catch (error) {
      keepJournal = true;
      throw error;
    }
    for (const name of ['journal.json', 'journal.tmp', 'committed']) {
      const entry = await projectPath(root, stateFile(name), 'file');
      if (entry.stat) await unlink(entry.file);
    }

    const snapshots = new Map();
    async function snapshot(file) {
      const relative = normalizedFile(file);
      if (!snapshots.has(relative)) snapshots.set(relative, await readSnapshot(root, relative));
      return snapshots.get(relative);
    }
    const files = {
      read: async (file, encoding) => {
        const { before } = await snapshot(file);
        if (before === null) throw new Error(`Missing project file: ${file}`);
        return encoding ? before.toString(encoding) : before;
      },
      exists: async (file) => Boolean((await projectPath(root, normalizedFile(file))).stat),
      list: async (dir) => {
        const entry = await projectPath(root, normalizedFile(dir), 'directory');
        return readdir(entry.file, { withFileTypes: true });
      },
      stage: async (paths, transform) => {
        // Legacy AST transforms get a private, allowlisted copy of their inputs.
        // They keep their existing file paths and cannot publish to the checkout.
        const stage = await mkdtemp(path.join(lock, 'patch-'));
        for (const file of paths) {
          const { before } = await snapshot(file);
          if (before === null) continue;
          await createParents(stage, file);
          await writeFile(path.join(stage, file), before, { mode: 0o600, flag: 'wx' });
        }
        await transform(stage);
        const writes = new Map();
        for (const file of paths) {
          const { before: original } = await snapshot(file);
          const { before } = await readSnapshot(stage, file);
          if (before && (original === null || !before.equals(original))) writes.set(file, before);
        }
        return writes;
      },
    };
    const writes = await plan(files);
    if (!writes?.size) return false;

    const id = randomUUID();
    const directories = new Set();
    const entries = [];
    for (const [relative, content] of writes) {
      const file = normalizedFile(relative);
      const saved = await snapshot(file);
      const current = await readSnapshot(root, file);
      if (hash(current.before) !== hash(saved.before) || current.mode !== saved.mode) {
        throw new Error(`Project file changed during installer preflight: ${file}`);
      }
      for (let dir = folder(file); dir !== '.'; dir = folder(dir)) {
        if (!(await projectPath(root, dir, 'directory')).stat) directories.add(dir);
      }
      const data = Buffer.from(content);
      entries.push({ file, original: saved.before?.toString('base64') ?? null, mode: saved.mode, after: hash(data), data });
    }
    const journal = JSON.stringify({
      id, directories: [...directories], entries: entries.map(({ data, ...entry }) => entry),
    });
    parseJournal(Buffer.from(journal));
    await replaceFile(root, stateFile('journal.json'), stateFile('journal.tmp'), journal, null);
    try {
      for (const [index, entry] of entries.entries()) {
        const current = await readSnapshot(root, entry.file);
        const original = await snapshot(entry.file);
        if (hash(current.before) !== hash(original.before) || current.mode !== original.mode) {
          throw new Error(`Project file changed during installation: ${entry.file}`);
        }
        await createParents(root, entry.file);
        // Match ordinary source-file creation for new payloads. The journal
        // and its temporary files keep private permissions via replaceFile.
        const mode = entry.mode ?? (0o666 & ~process.umask());
        await replaceFile(root, entry.file, tempFile(entry.file, id, index), entry.data, mode, hash(original.before));
      }
      await writeFile(path.join(lock, 'committed'), '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      try {
        await recover(root);
      } catch (recoveryError) {
        keepJournal = true;
        throw recoveryError;
      }
      throw error;
    }
    return true;
  } finally {
    // Preserve a conflicted recovery journal for inspection after the CLI exits.
    if (!keepJournal) await releaseLock(root, lock);
  }
}
