import { createWriteStream } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { join, relative, sep, isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';

export async function archive(build: string, output: string) {
  const root = await realpath('.');
  const path = await realpath(build);
  const rel = relative(root, path);
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) {
    throw Error('Invalid build directory');
  }
  const files: string[] = [];

  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (
        [
          '.DS_Store',
          '__MACOSX',
          '.git',
          'node_modules',
          'surf-deployer-config.json',
          'deploy-config.json',
          'vk-deploy-config.json',
        ].includes(entry.name) ||
        entry.name.startsWith('.env')
      ) {
        continue;
      }
      const name = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(name);
      } else if (entry.isFile()) {
        files.push(name);
      } else {
        throw Error('Unsupported file in build');
      }
    }
  }
  await walk(path);
  if (!files.length) {
    throw Error('Empty build');
  }
  const zip = new yazl.ZipFile();
  const target = createWriteStream(output, { flags: 'wx', mode: 0o600 });
  zip.on('error', (err) => target.destroy(err));
  const done = pipeline(zip.outputStream, target);
  for (const file of files.sort()) {
    zip.addFile(file, relative(path, file).split(sep).join('/'));
  }
  zip.end();
  await done;
}
