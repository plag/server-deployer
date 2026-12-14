import { openAsBlob } from 'node:fs';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { slug, type Status, type Progress, type Result } from '../shared/api.ts';
import { archive } from './archive.ts';

type Client = { server_url: string; project: string; token: string; build_dir?: string };

export class ClientError extends Error {}

export async function config(): Promise<Client> {
  try {
    const c = JSON.parse(await readFile('surf-deployer-config.json', 'utf8'));
    const url = new URL(c.server_url);
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      typeof c.project === 'string' &&
      slug.test(c.project) &&
      typeof c.token === 'string' &&
      /^[\w-]{32,128}$/.test(c.token) &&
      (c.build_dir === undefined || (typeof c.build_dir === 'string' && c.build_dir.trim()))
    ) {
      return { ...c, server_url: url.href.replace(/\/+$/, '') };
    }
  } catch {
    // JSON and URL errors may contain the supplied credentials.
  }
  throw new ClientError(
    'Проверьте surf-deployer-config.json в корне проекта и HTTPS-адрес сервера.',
  );
}

const messages = {
  accepted: 'Архив принят',
  validating: 'Проверка и сохранение ZIP',
  preparing: 'Подготовка VK Hosting',
  uploading: 'Загрузка в VK Hosting',
  processing: 'Обработка в VK Hosting',
  retrying: 'Повтор запроса',
  awaiting_confirmation: 'Подтвердите деплой в приложении VK',
};

function progress(s: Progress) {
  const attempt = s.attempt && s.attempt > 1 ? ' (попытка ' + s.attempt + '/3)' : '';
  return (
    (s.message ?? messages[s.status]) +
    (s.progress === undefined ? '' : ' ' + s.progress + '%') +
    attempt
  );
}

async function ask() {
  if (!process.stdin.isTTY) {
    throw new ClientError('Для подтверждения VK нужен интерактивный терминал.');
  }
  const output = new Writable({
    write(chunk, encoding, done) {
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  process.stdout.write('Введите код подтверждения VK (ввод скрыт): ');
  try {
    return (await rl.question('', { signal: AbortSignal.timeout(180000) })).trim();
  } finally {
    rl.close();
    process.stdout.write('\n');
  }
}

export function summary(result: Result) {
  if (result.status === 'failed') {
    throw new ClientError(result.error);
  }
  const lines = [
    `Деплой завершён за ${result.duration_sec} с.`,
    `App ID ${result.app_id} · версия ${result.version ?? '—'}`,
  ];
  const labels: Record<string, string> = {
    vk_app_desktop_dev_url: 'Web',
    vk_app_dev_url: 'Mobile',
    vk_mini_app_mvk_dev_url: 'MVK',
  };
  for (const [env, urls] of Object.entries(result.urls)) {
    for (const [platform, url] of Object.entries(urls ?? {})) {
      lines.push(env.toUpperCase() + ' ' + (labels[platform] ?? platform) + '  ' + url);
    }
  }
  if (result.test_group_url) {
    lines.push('Тестовая группа  ' + result.test_group_url);
  }
  if (!Object.keys(result.urls.dev ?? {}).length) {
    lines.push('VK не сообщил об изменении DEV URL. Проверьте настройки приложения.');
  } else {
    lines.push(
      'Не забудьте перенести обновлённые DEV URL в основные URL соответствующих платформ.',
    );
  }
  lines.push('https://dev.vk.ru/ru/admin/app-settings/' + result.app_id + '/platform');
  return lines.join('\n');
}

export async function deployGame(
  c: Client,
  send = fetch,
  print = (line: string) => console.log(line),
  wait = () => delay(1000),
  prompt = ask,
) {
  async function request(path: string, body?: Blob | string) {
    const headers = new Headers({ Authorization: 'Bearer ' + c.token });
    if (typeof body === 'string') {
      headers.set('Content-Type', 'application/json');
    }
    const res = await send(c.server_url + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(body instanceof Blob ? 900000 : 15000),
    });
    if (!res.ok) {
      if (res.status >= 500 && !body) {
        throw Error('temporary');
      }
      const errors: Record<number, string> = {
        400: 'Проверьте данные запроса',
        401: 'Токен недействителен',
        403: 'Нет доступа к проекту',
        404: 'unknown work_id',
        409: body instanceof Blob ? 'server is busy' : 'Подтверждение уже не ожидается',
        413: 'Слишком большой архив',
        429: 'Превышен лимит запросов',
      };
      throw new ClientError(errors[res.status] ?? 'Ошибка HTTP ' + res.status);
    }
    return res.json();
  }

  const dir = await mkdtemp(join(tmpdir(), 'surf-'));
  let id: string;
  try {
    const file = join(dir, 'build.zip');
    const build = c.build_dir ?? 'dist';
    print('Проект ' + c.project + ' · упаковка ' + build);
    try {
      await archive(build, file);
    } catch {
      throw new ClientError(
        'Не удалось упаковать сборку. Проверьте build_dir, файлы и символические ссылки.',
      );
    }
    const blob = await openAsBlob(file, { type: 'application/zip' });
    print('Загрузка на сервер · ' + (blob.size / 1024 ** 2).toFixed(1) + ' МиБ');
    const response = await request(
      '/upload?project=' + encodeURIComponent(c.project),
      blob,
    );
    if (typeof response.work_id !== 'string' || !response.work_id) {
      throw new ClientError('Сервер не вернул work_id.');
    }
    id = encodeURIComponent(response.work_id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  let last = '';
  let failures = 0;
  for (;;) {
    await wait();
    let state: Status;
    try {
      state = await request('/status?work_id=' + id);
      failures = 0;
    } catch (e) {
      if (e instanceof ClientError || ++failures > 10) {
        throw e;
      }
      if (failures === 1) {
        print('Нет связи. Повторяю запрос статуса…');
      }
      continue;
    }
    if (state.status === 'success' || state.status === 'failed') {
      print(summary(state));
      return;
    }
    if (state.confirmation === 'code') {
      const code = await prompt();
      await request('/confirm?work_id=' + id, JSON.stringify({ code }));
      continue;
    }
    const message = progress(state);
    if (message !== last) {
      print(message);
    }
    last = message;
  }
}
