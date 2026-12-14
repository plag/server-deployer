import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { deploy, DeployError, type FetchLike } from '@vkma.dev/deploy';
import type { Project } from './config.ts';
import type { Progress, Published } from '../shared/api.ts';

export type Deployment = {
  project: Project;
  bundle: string;
  report: (state: Progress) => void;
  confirm: (signal: AbortSignal) => Promise<string>;
  trace: (id: string) => void;
};

export type Runner = (job: Deployment) => Promise<Published>;

export function failureMessage(error: unknown) {
  if (error instanceof DeployError) {
    if (error.code === 5) {
      return 'VK отклонил токен. Обратитесь к администратору.';
    }
    if (error.code === 'E_QUEUE_TIMEOUT') {
      return 'Истекло время ожидания очереди VK.';
    }
    if (error.kind === 'aborted') {
      return 'Истекло время ожидания VK или подтверждения.';
    }
    if (
      typeof error.code === 'number' ||
      /^E_[A-Z_]+$|^HTTP_\d+$/.test(String(error.code))
    ) {
      return 'Ошибка VK (' + error.code + ').';
    }
  }
  return 'Не удалось завершить деплой.';
}

export function vkRunner(
  transport: FetchLike = fetch,
  sleep = (ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }),
): Runner {
  return async ({ project: p, bundle, report, confirm, trace }) => {
    const signal = AbortSignal.timeout((p.queue_timeout_sec + 1800) * 1000);
    for (let attempt = 1; ; attempt++) {
      report({ status: 'preparing', attempt });
      let rejected = false;
      let created = false;
      let published = false;
      let push = false;
      const fetchImpl: FetchLike = async (url, init) => {
        if (init?.method === 'POST') {
          const id = randomUUID();
          trace(id);
          const headers = new Headers(init.headers);
          headers.set('X-Trace-Id', id);
          return transport(url, { ...init, headers });
        }
        // Keep the same queue key, cursor and VKMA deadline on transient long-poll failures.
        if (new URL(url).searchParams.get('act') !== 'a_check') {
          return transport(url, init);
        }
        const pollSignal = init?.signal ?? signal;
        for (;;) {
          pollSignal.throwIfAborted();
          try {
            const response = await transport(url, init);
            if (![429, 500, 502, 503, 504].includes(response.status)) {
              const text = await response.text();
              report(
                push
                  ? { status: 'awaiting_confirmation', confirmation: 'push', attempt }
                  : { status: 'processing', attempt },
              );
              return new Response(text || null, { status: response.status });
            }
            await response.body?.cancel();
          } catch (err) {
            if (pollSignal.aborted) {
              throw err;
            }
          }
          report({
            status: 'retrying',
            attempt,
            message: 'Связь с очередью VK прервалась. Повтор через 5 с.',
          });
          await sleep(5000, pollSignal);
        }
      };
      try {
        const result = await deploy(
          {
            appId: p.app_id,
            accessToken: p.access_token,
            bundle,
            endpoints: Object.fromEntries(p.platforms.map((k) => [k, p.entrypoint])),
            environment: 'dev',
            updateProd: false,
            updateDev: true,
            queueTimeoutSec: p.queue_timeout_sec,
          },
          {
            env: {},
            signal,
            fetchImpl,
            confirmCode: () => confirm(signal),
            onEvent(e) {
              switch (e.type) {
                case 'upload:start':
                  report({ status: 'uploading', progress: 0, attempt });
                  break;
                case 'upload:progress':
                  report({
                    status: 'uploading',
                    progress: Math.floor((100 * e.sent) / e.total),
                    attempt,
                  });
                  break;
                case 'upload:done':
                  report({ status: 'processing', attempt });
                  break;
                case 'task:created':
                  created = true;
                  break;
                case 'http':
                  if (e.event.kind === 'retry') {
                    report({ status: 'retrying', attempt, message: 'Повтор запроса к VK' });
                  }
                  if (
                    !created &&
                    e.event.kind === 'response' &&
                    /"error_code"\s*:\s*4603\b/.test(
                      (e.event.body ?? '').replaceAll('\\"', '"'),
                    )
                  ) {
                    rejected = true;
                  }
              }
            },
            onQueueEvent(e) {
              if (e.urlUpdate || e.testGroupUrl) {
                published = true;
              }
              if (e.code === 203) {
                push = true;
                report({ status: 'awaiting_confirmation', confirmation: 'push', attempt });
              }
              if (e.code === 204) {
                push = false;
                report({ status: 'processing', attempt });
              }
            },
          },
        );
        return {
          urls: result.urls,
          version: result.version,
          test_group_url: result.testGroupUrl,
        };
      } catch (e) {
        const invalid =
          e instanceof DeployError &&
          e.kind === 'api' &&
          (rejected ||
            e.code === 4603 ||
            (e.code === 15 && /access denied: invalid file/i.test(e.message)));
        if (!invalid || published || attempt >= 3 || signal.aborted) {
          throw e;
        }
        report({
          status: 'retrying',
          attempt: attempt + 1,
          message: 'VK отклонил архив. Повтор через ' + attempt * 2 + ' с.',
        });
        await sleep(attempt * 2000, signal);
      }
    }
  };
}
