import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { slug } from '../shared/api.ts';

const id = z.string().regex(slug);
const user = z.strictObject({
  name: id,
  token_hash: z.string().regex(/^[a-f0-9]{64}$/),
  projects: z.array(id).min(1),
  enabled: z.boolean().default(true),
});

export const settings = z.strictObject({
  max_upload_mb: z.int().min(1).max(500).default(500),
  result_ttl_sec: z.int().min(1).max(3600).default(60),
  backup: z
    .strictObject({
      keep_versions: z.int().min(1).max(100).default(5),
      timezone: z
        .string()
        .refine((zone) => {
          try {
            new Intl.DateTimeFormat('en', { timeZone: zone });
            return true;
          } catch {
            return false;
          }
        })
        .default('Europe/Moscow'),
    })
    .prefault({}),
  users: z.array(user),
});

const project = z
  .object({
    name: z.string().min(1),
    project: id.optional(),
    zip_url: z.url({ protocol: /^https$/ }),
    app_id: z.int().positive(),
    access_token: z
      .string()
      .trim()
      .min(1)
      .refine((v) => !v.startsWith('<')),
    entrypoint: z
      .string()
      .regex(/^[\w./-]+$/)
      .refine((v) => v.split('/').every((p) => p && p !== '.' && p !== '..'))
      .default('index.html'),
    platforms: z
      .array(z.enum(['web', 'mobile', 'mvk']))
      .min(1)
      .default(['web', 'mobile', 'mvk']),
    environment: z.literal('dev').default('dev'),
    update_prod: z.literal(false).optional(),
    update_dev: z.literal(true).optional(),
    queue_timeout_sec: z.int().min(1).max(7200).default(3600),
  })
  .transform((value) => {
    const url = new URL(value.zip_url);
    const match = /^\/hosting-upload-files\/([a-zA-Z0-9_-]+)\.zip$/.exec(url.pathname);
    if (!match || url.search || url.hash || url.username || url.password) {
      throw Error('Invalid zip_url');
    }
    // Legacy build.zip remains "build". Both build_example and example_build map to "example".
    const key = value.project ?? match[1]!.replace(/^build_|_build$/g, '');
    return { ...value, project: id.parse(key), filename: match[1] + '.zip' };
  });

export type Project = z.infer<typeof project>;

export type Settings = z.infer<typeof settings>;

export type Config = Settings & { projects: Project[] };

export function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function readJson(directory: string, file: string): unknown {
  try {
    return JSON.parse(readFileSync(join(directory, file), 'utf8'));
  } catch {
    throw Error('Cannot read ' + file);
  }
}

export function loadConfig(directory: string): Config {
  const projects = z
    .array(project)
    .min(1)
    .parse(readJson(directory, 'vk-deploy-config.json'));
  const config = settings.parse(readJson(directory, 'deploy-config.json'));
  const unique = (values: string[]) => new Set(values).size === values.length;
  if (
    !unique(projects.map((p) => p.project)) ||
    !unique(projects.map((p) => p.filename)) ||
    !unique(config.users.map((u) => u.name)) ||
    !unique(config.users.map((u) => u.token_hash))
  ) {
    throw Error('Duplicate project, filename or user');
  }
  if (
    config.users.some((u) =>
      u.projects.some((key) => !projects.some((p) => p.project === key)),
    )
  ) {
    throw Error('Unknown user project');
  }
  return { ...config, projects };
}

export function configError(error: unknown) {
  if (error instanceof z.ZodError) {
    return 'Invalid config fields: ' + error.issues.map((i) => i.path.join('.')).join(', ');
  }
  return error instanceof Error &&
    /^(Cannot read |Invalid zip_url|Duplicate project|Unknown user project)/.test(
      error.message,
    )
    ? error.message
    : 'Invalid configuration';
}
