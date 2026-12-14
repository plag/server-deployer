import { chmod, rm, readdir, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createService } from './app.ts';
import { loadConfig, configError } from './config.ts';
import { paths } from './storage.ts';
import { vkRunner } from './vkma.ts';

async function main() {
  const socket = '/run/surf-deployer/admin.sock';
  const { api, admin } = await createService({
    dirs: paths,
    readConfig: () => loadConfig('/etc/surf-deployer/current'),
    run: vkRunner(),
    log: (event) =>
      console.log(JSON.stringify({ ...event, time: new Date().toISOString() })),
  });
  await mkdir(paths.temp, { recursive: true, mode: 0o700 });
  if ((await stat(paths.temp)).dev !== (await stat(paths.builds)).dev) {
    throw Error('Separate filesystems');
  }
  for (const name of await readdir(paths.temp)) {
    if (/^job-[\w-]+$/.test(name)) {
      await rm(join(paths.temp, name), { recursive: true, force: true });
    }
  }
  await rm(socket, { force: true });
  await admin.listen({ path: socket });
  await chmod(socket, 0o600);
  await api.listen({ host: 'localhost', port: 3100 });
}
main().catch((e) => {
  console.error('Startup failed', configError(e));
  process.exit(1);
});
