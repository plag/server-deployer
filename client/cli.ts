#!/usr/bin/env node
import { config, deployGame, ClientError } from './deploy.ts';
try {
  await deployGame(await config());
} catch (error) {
  console.error(
    error instanceof ClientError
      ? error.message
      : 'Ошибка соединения или истекло время ожидания. Проверьте доступность сервера.',
  );
  process.exitCode = 1;
}
