import { configError, loadConfig } from './config.ts';
try {
  const cfg = loadConfig(process.argv[2] ?? '.');
  console.log('Projects:', cfg.projects.map((p) => p.project).join(', '));
  console.log('Users:', cfg.users.length);
} catch (e) {
  console.error(configError(e));
  process.exitCode = 1;
}
