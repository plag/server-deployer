import Fastify, { type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { digest, type Config, type Project } from './config.ts';
import { publish, restore, validateZip, versions, type Paths } from './storage.ts';
import { failureMessage, type Runner } from './vkma.ts';
import type { Status, Result } from '../shared/api.ts';

type Job = {
  id: string;
  user: string;
  owner: string;
  project: Project;
  state: Status;
  started: number;
  timer?: NodeJS.Timeout;
  submit?: (code: string) => void;
};

type Log = (event: Record<string, unknown>) => void;

type Options = { dirs: Paths; readConfig: () => Config; run: Runner; log: Log };
const bad = (error: string) => ({ error });
const busy = bad('server is busy');

export async function createService({ dirs, readConfig, run, log }: Options) {
  let config = readConfig();
  let current: Job | undefined;
  let restoring = false;
  let maintenanceUntil = 0;

  const occupied = () => !!current || restoring || Date.now() < maintenanceUntil;
  const api = Fastify({
    bodyLimit: 1024,
    requestTimeout: 900_000,
    exposeHeadRoutes: false,
  });
  const admin = Fastify({ bodyLimit: 1024 });
  // The local Nginx listener replaces the incoming X-Real-IP header.
  await api.register(rateLimit, {
    max: 180,
    timeWindow: '1 minute',
    keyGenerator: (req) => String(req.headers['x-real-ip'] ?? req.ip),
  });

  for (const app of [api, admin]) {
    app.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
      const code = error.statusCode ?? 500;
      reply.code(code).send(bad(code >= 500 ? 'internal error' : 'invalid request'));
    });
    app.setNotFoundHandler((req, reply) => reply.code(404).send(bad('unknown route')));
  }

  const clear = async (dir: string) => {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      log({ event: 'cleanup failed' });
    }
  };

  function release(job: Job, reason: string) {
    if (current !== job) {
      return;
    }
    clearTimeout(job.timer);
    current = undefined;
    const result = job.state;
    log({
      event: 'finished',
      work_id: job.id,
      project: job.project.project,
      user: job.user,
      reason,
      status: result.status,
      ...(result.status === 'success'
        ? { version: result.version, platforms: Object.keys(result.urls.dev ?? {}) }
        : result.status === 'failed'
          ? { error: result.error }
          : {}),
      duration_sec: 'duration_sec' in result ? result.duration_sec : undefined,
    });
  }

  function confirm(job: Job, signal: AbortSignal) {
    job.state = { status: 'awaiting_confirmation', confirmation: 'code' };
    const limit = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    return new Promise<string>((resolve, reject) => {
      const expired = () => {
        job.submit = undefined;
        reject(Error('Confirmation expired'));
      };
      if (limit.aborted) {
        return expired();
      }
      limit.addEventListener('abort', expired, { once: true });
      job.submit = (code) => {
        limit.removeEventListener('abort', expired);
        job.submit = undefined;
        job.state = { status: 'processing' };
        resolve(code);
      };
    });
  }

  async function execute(job: Job, dir: string, settings: Config) {
    const bundle = join(dir, 'bundle.zip');
    const project = job.project;
    const base = () => ({
      app_id: project.app_id,
      duration_sec: Math.round((Date.now() - job.started) / 1000),
    });
    let result: Result;
    let phase = 'validate';
    try {
      job.state = { status: 'validating' };
      await validateZip(bundle, project.entrypoint);
      phase = 'publish';
      await publish(dirs, project, settings.backup, bundle);
      phase = 'vk';
      const info = await run({
        project,
        bundle,
        report: (state) => {
          job.state = state;
        },
        confirm: (signal) => confirm(job, signal),
        trace: (id) => log({ event: 'vk-upload', work_id: job.id, trace_id: id }),
      });
      result = { ...base(), status: 'success', ...info };
    } catch (e) {
      let error = failureMessage(e);

      if (phase === 'validate') {
        error = 'Некорректный ZIP или отсутствует ' + project.entrypoint;
      } else if (phase === 'publish') {
        error = 'Не удалось сохранить архив или резервную копию.';
      }
      result = { ...base(), status: 'failed', error };
    }
    await clear(dir);
    job.state = result;
    job.timer = setTimeout(() => release(job, 'expired'), settings.result_ttl_sec * 1000);
    job.timer.unref();
  }

  function user(req: FastifyRequest) {
    const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
    if (!token) {
      return;
    }
    const hash = digest(token);
    return config.users.find((u) => u.enabled && u.token_hash === hash);
  }

  function lookup(req: FastifyRequest) {
    const owner = user(req);
    const { work_id } = req.query as { work_id?: string };
    if (!current || current.id !== work_id || owner?.token_hash !== current.owner) {
      return undefined;
    }

    if (!owner.projects.includes(current.project.project)) {
      return undefined;
    }

    return current;
  }

  api.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (req.routeOptions.url !== '/health' && !user(req)) {
      return reply.code(401).send(bad('unauthorized'));
    }
  });

  api.get('/health', { config: { rateLimit: false } }, async () => ({ ok: true }));

  api.addContentTypeParser('application/zip', (req, stream, done) => done(null, stream));

  api.post(
    '/upload',
    { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const account = user(req);
      const settings = config;
      const project = settings.projects.find(
        (p) => p.project === (req.query as { project?: string }).project,
      );
      if (!account || !project || !account.projects.includes(project.project)) {
        return reply.code(403).send(bad('project forbidden'));
      }
      if (occupied()) {
        return reply.code(409).send(busy);
      }
      if (req.body !== req.raw) {
        return reply.code(415).send(bad('expected application/zip'));
      }
      const max = settings.max_upload_mb * 1024 ** 2;
      if (Number(req.headers['content-length']) > max) {
        return reply.code(413).send(bad('archive too large'));
      }
      const job: Job = {
        id: randomUUID(),
        owner: account.token_hash,
        user: account.name,
        project,
        state: { status: 'accepted' },
        started: Date.now(),
      };
      current = job;
      let dir: string | undefined;
      let size = 0;
      try {
        dir = await mkdtemp(join(dirs.temp, 'job-'));
        const limit = new Transform({
          transform(chunk, enc, done) {
            size += chunk.length;
            if (size > max) {
              done(Error('too large'));
            } else {
              done(null, chunk);
            }
          },
        });
        await pipeline(
          req.raw,
          limit,
          createWriteStream(join(dir, 'bundle.zip'), { flags: 'wx', mode: 0o600 }),
          { signal: AbortSignal.timeout(900_000) },
        );
      } catch {
        if (dir) {
          await clear(dir);
        }
        current = undefined;
        return reply
          .code(size > max ? 413 : 400)
          .send(bad(size > max ? 'archive too large' : 'upload failed'));
      }
      log({
        event: 'accepted',
        user: job.user,
        project: project.project,
        work_id: job.id,
        bytes: size,
      });
      void execute(job, dir, settings);
      return reply.code(202).send({ status: 'accepted', work_id: job.id });
    },
  );

  api.get('/status', async (req, reply) => {
    const job = lookup(req);
    if (!job) {
      return reply.code(404).send(bad('unknown work_id'));
    }
    const state = job.state;
    if (state.status === 'success' || state.status === 'failed') {
      reply.raw.once('finish', () => release(job, 'delivered'));
    }
    return state;
  });

  api.post('/confirm', async (req, reply) => {
    const job = lookup(req);
    if (!job) {
      return reply.code(404).send(bad('unknown work_id'));
    }
    const code = (req.body as { code?: unknown } | null)?.code;
    if (typeof code !== 'string' || !/^[\w-]{1,32}$/.test(code)) {
      return reply.code(400).send(bad('invalid code'));
    }
    if (!job.submit) {
      return reply.code(409).send(bad('confirmation not requested'));
    }
    job.submit(code);
    return { ok: true };
  });

  // Only the private Unix listener exposes operator commands.
  admin.post('/drain', async (req, reply) => {
    if (occupied()) {
      return reply.code(409).send(busy);
    }
    maintenanceUntil = Date.now() + 120_000;
    return { ok: true };
  });

  admin.post('/reload', async () => {
    config = readConfig();
    return { ok: true };
  });

  admin.get<{ Params: { key: string } }>('/backups/:key', async (req, reply) => {
    const p = config.projects.find((p) => p.project === req.params.key);
    if (!p) {
      return reply.code(404).send(bad('unknown project'));
    }
    return { versions: await versions(dirs, p) };
  });

  admin.post<{ Params: { key: string; version: string } }>(
    '/restore/:key/:version',
    async (req, reply) => {
      const p = config.projects.find((p) => p.project === req.params.key);
      if (!p) {
        return reply.code(404).send(bad('unknown project'));
      }
      if (occupied()) {
        return reply.code(409).send(busy);
      }
      restoring = true;
      try {
        await restore(dirs, p, config.backup, req.params.version);
        log({ event: 'restore', project: p.project, version: req.params.version });
        return { ok: true };
      } finally {
        restoring = false;
      }
    },
  );
  return { api, admin };
}
