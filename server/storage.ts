import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  rename,
  unlink,
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { Readable } from 'node:stream';
import yauzl from 'yauzl';
import type { Project, Settings } from './config.ts';

export const paths = {
  builds: '/var/www/html/builds',
  backups: '/var/www/builds-backup',
  temp: '/var/lib/surf-deployer/incoming',
};

export type Paths = typeof paths;

type Retention = Settings['backup'];

// yauzl 3.4 exposes promise-based streaming APIs ahead of its DefinitelyTyped declarations.
type Archive = yauzl.ZipFile & {
  eachEntry(): AsyncIterable<yauzl.Entry>;
  openReadStreamPromise(entry: yauzl.Entry): Promise<Readable>;
};
const zipReader = yauzl as typeof yauzl & {
  openPromise(path: string, options: yauzl.Options): Promise<Archive>;
};

export async function validateZip(file: string, entrypoint: string) {
  const zip = await zipReader.openPromise(file, {
    strictFileNames: true,
    autoClose: false,
  });
  try {
    let bytes = 0;
    const names = new Set<string>();
    let found = false;
    if (zip.entryCount > 50000) {
      throw Error('Too many entries');
    }
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      bytes += entry.uncompressedSize;
      if (
        bytes > 2 * 1024 ** 3 ||
        entry.isEncrypted() ||
        ![0, 8].includes(entry.compressionMethod) ||
        ![0, 0o040000, 0o100000].includes(type) ||
        names.has(name) ||
        /[\x00-\x1f\\:]/.test(name) ||
        name
          .replace(/\/$/, '')
          .split('/')
          .some((part) => !part || part === '.' || part === '..')
      ) {
        throw Error('Invalid ZIP entry');
      }
      names.add(name);
      if (name.endsWith('/')) {
        if (entry.uncompressedSize !== 0) {
          throw Error('Invalid directory');
        }
        continue;
      }
      let checksum = 0;
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        checksum = crc32(chunk, checksum);
      }
      if (checksum !== entry.crc32) {
        throw Error('Invalid CRC');
      }
      if (name === entrypoint && entry.uncompressedSize > 0) {
        found = true;
      }
    }
    if (!found) {
      throw Error('Missing entrypoint');
    }
  } finally {
    zip.close();
  }
}

export function stamp(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return [p.year, p.month, p.day].join('-') + '_' + [p.hour, p.minute, p.second].join('-');
}
export const versionPattern = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;

export async function versions(dirs: Paths, p: Project) {
  const dir = join(dirs.backups, p.project);
  const entries = await readdir(dir, { withFileTypes: true }).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') {
        return [];
      }
      throw e;
    },
  );
  const suffix = '_' + p.filename;
  const files = await Promise.all(
    entries
      .filter((e) => e.isFile() && e.name.endsWith(suffix))
      .map(async (e) => ({
        version: e.name.slice(0, -suffix.length),
        saved: (await lstat(join(dir, e.name))).mtimeMs,
      })),
  );
  return files
    .filter((e) => versionPattern.test(e.version))
    .sort(
      (a, b) =>
        b.saved - a.saved || b.version.localeCompare(a.version, 'en', { numeric: true }),
    )
    .map((e) => e.version);
}

async function backup(current: string, dir: string, p: Project, policy: Retention) {
  const info = await lstat(current).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') {
      throw e;
    }
  });
  if (!info) {
    return;
  }
  if (!info.isFile()) {
    throw Error('Expected regular file');
  }
  // mtime is also available for old ZIPs uploaded via SCP.
  const base = stamp(info.mtime, policy.timezone);
  const tmp = await mkdtemp(join(dir, '.saving-'));
  try {
    const copy = join(tmp, 'saved.zip');
    await copyFile(current, copy, constants.COPYFILE_FICLONE);
    await chmod(copy, 0o600);
    for (let i = 0; ; i++) {
      const version = i ? base + '-' + i : base;
      const path = join(dir, version + '_' + p.filename);
      try {
        await link(copy, path);
        return path;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw e;
        }
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// Keep a private input for VK retries, independent of the public file.
export async function publish(dirs: Paths, p: Project, policy: Retention, source: string) {
  const current = join(dirs.builds, p.filename);
  const dir = join(dirs.backups, p.project);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const staged = source + '.public';
  await copyFile(source, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  await chmod(staged, 0o644);
  const saved = await backup(current, dir, p, policy);
  try {
    await rename(staged, current);
  } catch (e) {
    if (saved) {
      await unlink(saved);
    }
    throw e;
  }
  const old = (await versions(dirs, p)).slice(policy.keep_versions);
  for (const version of old) {
    await unlink(join(dir, version + '_' + p.filename));
  }
}

export async function restore(dirs: Paths, p: Project, policy: Retention, version: string) {
  if (!versionPattern.test(version) || !(await versions(dirs, p)).includes(version)) {
    throw Error('Unknown backup');
  }
  const dir = await mkdtemp(join(dirs.temp, 'job-'));
  try {
    const source = join(dir, 'restore.zip');
    await copyFile(join(dirs.backups, p.project, version + '_' + p.filename), source);
    await validateZip(source, p.entrypoint);
    await publish(dirs, p, policy, source);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
