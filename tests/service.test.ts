import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  writeFile,
  readFile,
  mkdir,
  rm,
  readdir,
  copyFile,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createService } from '../server/app.ts';
import { digest, loadConfig, type Config } from '../server/config.ts';
import { publish, versions, validateZip, stamp } from '../server/storage.ts';
import { vkRunner, type Runner } from '../server/vkma.ts';
import { archive } from '../client/archive.ts';
import { deployGame } from '../client/deploy.ts';

const token = 'A'.repeat(43);
const other = 'B'.repeat(43);
const project = 'example-game';
const headers = { authorization: 'Bearer ' + token };

const upload = '/upload?project=' + project;

async function fixture(
  t: test.TestContext,
  run: Runner = async () => ({ urls: { dev: { web: 'https://example.org/' } } }),
) {
  const base = await mkdtemp(join(tmpdir(), 'surf-test-'));
  const dirs = {
    temp: join(base, 'work'),
    backups: join(base, 'saved'),
    builds: join(base, 'public'),
  };
  await Promise.all(Object.values(dirs).map((d) => mkdir(d)));
  const input = await mkdtemp(join(process.cwd(), '.test-'));
  t.after(async () => {
    await rm(base, { recursive: true });
    await rm(input, { recursive: true });
  });
  await writeFile(join(input, 'index.html'), 'sample');
  await writeFile(join(input, 'surf-deployer-config.json'), 'private');
  const file = join(base, 'input.zip');
  await archive(input, file);
  await validateZip(file, 'index.html');
  await assert.rejects(validateZip(file, 'surf-deployer-config.json'));
  const example = JSON.parse(await readFile('vk-deploy-config.json.example', 'utf8'));
  delete example[0].project;
  example[0].access_token = 'private-example';
  await writeFile(join(base, 'vk-deploy-config.json'), JSON.stringify(example));
  await copyFile('deploy-config.json.example', join(base, 'deploy-config.json'));
  let cfg: Config = loadConfig(base);
  cfg.users = [token, other].map((token, i) => ({
    name: 'user' + i,
    enabled: true,
    token_hash: digest(token),
    projects: [project],
  }));
  cfg.result_ttl_sec = 1;
  const logs: unknown[] = [];
  const { api, admin } = await createService({
    dirs,
    readConfig: () => cfg,
    run,
    log: (e) => logs.push(e),
  });
  t.after(async () => {
    await api.close();
    await admin.close();
  });
  const post = (payload: Buffer) =>
    api.inject({
      method: 'POST',
      url: upload,
      headers: { ...headers, 'content-type': 'application/zip' },
      payload,
    });
  const get = (id: string, h = headers) =>
    api.inject({ url: '/status?work_id=' + id, headers: h });
  const poll = async (id: string, expected: string) => {
    for (let i = 0; i < 200; i++) {
      const res = await get(id);
      const body = res.json();
      if (body.status === expected) {
        return body;
      }
      if (['success', 'failed'].includes(body.status) || res.statusCode !== 200) {
        assert.fail(JSON.stringify(body));
      }
      await delay(5);
    }
    assert.fail('timeout');
  };
  return {
    api,
    admin,
    dirs,
    post,
    get,
    poll,
    input,
    file,
    cfg,
    logs,
    p: cfg.projects[0]!,
    data: await readFile(file),
    reload: (c: Config) => {
      cfg = c;
    },
  };
}

test('single slot, auth, work ownership, confirmation and one-shot result', async (t) => {
  const f = await fixture(t, async ({ confirm }) => {
    assert.equal(await confirm(new AbortController().signal), 'sample');
    return { urls: { dev: { web: 'https://example.org/' } } };
  });
  assert.equal((await f.api.inject({ method: 'POST', url: upload })).statusCode, 401);
  assert.equal(
    (await f.api.inject({ method: 'POST', url: '/upload?project=other', headers }))
      .statusCode,
    403,
  );
  const start = await f.post(f.data);
  assert.equal(start.statusCode, 202, start.body);
  const id = start.json().work_id;
  assert.equal((await f.post(f.data)).statusCode, 409);
  assert.equal((await f.get(id, { authorization: 'Bearer ' + other })).statusCode, 404);
  await f.poll(id, 'awaiting_confirmation');
  const confirm = (key: string) =>
    f.api.inject({
      url: '/confirm?work_id=' + id,
      method: 'POST',
      headers: { authorization: 'Bearer ' + key },
      payload: { code: 'sample' },
    });
  assert.equal((await confirm(other)).statusCode, 404);
  assert.equal((await confirm(token)).statusCode, 200);
  assert.equal((await f.poll(id, 'success')).urls.dev.web, 'https://example.org/');
  assert.equal((await f.get(id)).statusCode, 404);
  assert.equal((await readdir(f.dirs.temp)).length, 0);
  assert.doesNotMatch(JSON.stringify(f.logs), /private-example|AAAAA|sample/);
  assert.equal((await f.admin.inject({ method: 'POST', url: '/drain' })).statusCode, 200);
  assert.equal((await f.post(f.data)).statusCode, 409);
});

test('failure, invalid zip, restart after idle TTL, safe log', async (t) => {
  const f = await fixture(t, async () => {
    throw Error('private-example');
  });
  const id = (await f.post(f.data)).json().work_id;
  await delay(150);
  assert.equal((await f.post(f.data)).statusCode, 409);
  await delay(1050);
  assert.equal((await f.get(id)).statusCode, 404);
  assert.match(JSON.stringify(f.logs), /expired/);
  assert.doesNotMatch(JSON.stringify(f.logs), /private-example/);
  const invalid = await f.post(Buffer.from('invalid'));
  await f.poll(invalid.json().work_id, 'failed');
  assert.deepEqual(await readFile(join(f.dirs.builds, f.p.filename)), f.data);
  assert.deepEqual(await versions(f.dirs, f.p), []);
});

test('last five backups, timestamp collisions, restore without launching VK', async (t) => {
  const f = await fixture(t);
  const current = join(f.dirs.builds, f.p.filename);
  const date = new Date('2026-01-01T12:34:56Z');
  assert.equal(stamp(date, 'Europe/Moscow'), '2026-01-01_15-34-56');
  const copies: Buffer[] = [];
  for (let i = 0; i < 8; i++) {
    await writeFile(join(f.input, 'index.html'), 'version ' + i);
    const file = f.file + i;
    await archive(f.input, file);
    copies.push(await readFile(file));
    await publish(f.dirs, f.p, f.cfg.backup, file);
    await utimes(current, date, date);
    await delay(5);
  }
  const list = (await f.admin.inject('/backups/' + project)).json().versions;
  assert.equal(list.length, 5);
  assert.deepEqual(await readFile(current), copies[7]);
  const restored = await f.admin.inject({
    method: 'POST',
    url: '/restore/' + project + '/' + list[4],
  });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual(await readFile(current), copies[2]);
  const after = await versions(f.dirs, f.p);
  assert.equal(after.length, 5);
  assert.deepEqual(
    await readFile(join(f.dirs.backups, project, after[0] + '_' + f.p.filename)),
    copies[7],
  );
});

test('VKMA uses dev, archive rejection retries, trace ID and same queue after disconnect', async (t) => {
  const f = await fixture(t);
  const waits: number[] = [];
  let uploads = 0;
  let polls = 0;
  let queue = '';
  const run = vkRunner(
    async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('getGoHostingUploadServer')) {
        assert.equal(u.searchParams.get('update_dev'), '1');
        assert.equal(u.searchParams.get('update_prod'), '0');
        assert.equal(u.searchParams.get('environment'), '1');
        return Response.json({ response: { upload_url: 'https://upload.example.org/' } });
      }
      if (init?.method === 'POST') {
        assert.ok(new Headers(init.headers).get('X-Trace-Id'));
        uploads++;
        return Response.json({ ok: true });
      }
      if (u.pathname.endsWith('createGoHostingTask')) {
        if (uploads === 1) {
          return Response.json({ error: { error_code: 4603 } });
        }
        if (uploads === 2) {
          return Response.json({
            error: { error_code: 15, error_msg: 'Access denied: invalid file' },
          });
        }
        return Response.json({ response: { version: 12 } });
      }
      if (u.pathname.endsWith('subscribeToHostingQueue')) {
        return Response.json({
          response: {
            base_url: 'https://queue.example.org/',
            key: 'sample',
            ts: 18,
            app_id: f.p.app_id,
          },
        });
      }
      if (++polls === 1) {
        queue = url;
        throw Error('network');
      }
      assert.equal(url, queue);
      if (polls === 2) {
        return new Response(null, { status: 503 });
      }
      return Response.json({
        ts: 19,
        events: [
          {
            data: {
              type: 'success',
              code: 201,
              message: { is_production: false, urls: { web: 'https://example.org/' } },
            },
          },
        ],
      });
    },
    async (ms) => {
      waits.push(ms);
    },
  );
  const result = await run({
    project: f.p,
    bundle: f.file,
    trace: () => {},
    report: () => {},
    confirm: async () => '',
  });
  assert.equal(result.version, 12);
  assert.equal(result.urls.dev?.web, 'https://example.org/');
  assert.deepEqual(waits, [2000, 4000, 5000, 5000]);
  assert.equal(uploads, 3);
});

test('CLI archive → API → URLs and app settings, token revocation', async (t) => {
  const f = await fixture(t);
  const out: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    const blob = init?.body as Blob | undefined;
    const res = await f.api.inject({
      method: init?.method === 'POST' ? 'POST' : 'GET',
      url: u.pathname + u.search,
      headers: {
        ...Object.fromEntries(new Headers(init?.headers)),
        ...(blob ? { 'content-type': blob.type } : {}),
      },
      payload: blob ? Buffer.from(await blob.arrayBuffer()) : undefined,
    });
    return new Response(res.body, { status: res.statusCode });
  };
  await deployGame(
    { token, build_dir: f.input, project, server_url: 'https://deploy.example.org' },
    transport,
    (s) => out.push(s),
    () => delay(10),
  );
  assert.match(out.join(' '), /https:\/\/example.org\//);
  assert.match(out.join(' '), /app-settings\/12345678\/platform/);
  f.reload({ ...f.cfg, users: [] });
  assert.equal((await f.admin.inject({ method: 'POST', url: '/reload' })).statusCode, 200);
  assert.equal((await f.post(f.data)).statusCode, 401);
});

test('real HTTP stream, oversized body, public health and admin isolation', async (t) => {
  const f = await fixture(t);
  f.cfg.max_upload_mb = 1;
  const url = await f.api.listen({ host: 'localhost', port: 0 });
  assert.equal((await fetch(url + '/health')).status, 200);
  assert.equal((await fetch(url + '/backups/' + project, { headers })).status, 404);
  const send = (file: Buffer) =>
    fetch(url + upload, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/zip' },
      body: new Uint8Array(file),
    });
  assert.equal((await send(Buffer.alloc(1024 ** 2 + 1))).status, 413);
  const response = await send(f.data);
  assert.equal(response.status, 202);
  const { work_id } = await response.json();
  await f.poll(work_id, 'success');
});

test('bad checksum and production config fail closed', async (t) => {
  const f = await fixture(t);
  const bad = Buffer.from(f.data);
  const central = bad.indexOf(Buffer.from([80, 75, 1, 2]));
  assert.ok(central > 0);
  bad.writeUInt32LE(0, central + 16);
  const work = (await f.post(bad)).json().work_id;
  await f.poll(work, 'failed');
  assert.deepEqual(await readdir(f.dirs.builds), []);
  assert.deepEqual(await readdir(f.dirs.backups), []);
  const example = JSON.parse(await readFile('vk-deploy-config.json.example', 'utf8'));
  example[0].access_token = 'private';
  example[0].environment = 'both';
  await writeFile(join(f.input, 'vk-deploy-config.json'), JSON.stringify(example));
  await copyFile('deploy-config.json.example', join(f.input, 'deploy-config.json'));
  assert.throws(() => loadConfig(f.input));
});

test('upload rate limit is isolated from status and health', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 15; i++) {
    const res = await f.api.inject({
      method: 'POST',
      url: '/upload?project=other',
      headers,
    });
    assert.equal(res.statusCode, 403);
  }

  assert.equal((await f.post(f.data)).statusCode, 429);
  assert.equal((await f.api.inject('/health')).statusCode, 200);
  assert.equal((await f.get('missing')).statusCode, 404);
});
