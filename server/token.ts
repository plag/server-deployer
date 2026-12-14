import { randomBytes } from 'node:crypto';
import { writeFileSync, renameSync } from 'node:fs';
import { loadConfig, readJson, digest, configError, settings } from './config.ts';
import { slug } from '../shared/api.ts';

function main() {
  const [name, ...projects] = process.argv.slice(2);
  const file = 'deploy-config.json';
  const config = loadConfig('.');
  if (
    !name ||
    !slug.test(name) ||
    !projects.length ||
    projects.some((k) => !config.projects.some((p) => p.project === k))
  ) {
    console.error('npm run token:generate -- <user> <project> [project ...]');
    process.exitCode = 1;
    return;
  }
  if (config.users.some((u) => u.name === name)) {
    console.error(
      'User already exists. Use a new name or remove the old entry explicitly.',
    );
    process.exitCode = 1;
    return;
  }
  const token = randomBytes(32).toString('base64url');
  const data = settings.parse(readJson('.', file));
  data.users.push({
    name,
    projects: [...new Set(projects)],
    enabled: true,
    token_hash: digest(token),
  });
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(tmp, file);
  console.log('Token (shown once):', token);
}
try {
  main();
} catch (error) {
  console.error(configError(error));
  process.exitCode = 1;
}
