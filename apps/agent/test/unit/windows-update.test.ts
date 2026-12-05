import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UpdateResult } from '@krakenos/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error — script de utilidad en JS puro (fuera del tsconfig del agente).
import { escribirEstado } from '../../../../packaging/windows/installer/actualizar-fs.mjs';
import type { PackageTransport } from '../../src/system/package-update.js';
import { orchestrateUpdate, WINDOWS_STEPS } from '../../src/system/update-orchestrator.js';
import {
  newestResult,
  parseTaskState,
  taskInProgress,
  taskStateFile,
  TASK_STATE_TTL_MS,
  WindowsUpdateRunner,
  type TaskState,
} from '../../src/system/windows-update.js';

const REPO = 'dueno/krakenos';
const T0 = Date.parse('2026-11-25T12:00:00.000Z');
const EXE = Buffer.from('instalador-nuevo');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const sigOf = (b: Buffer) => sign(null, b, privateKey).toString('base64');

function manifest(version: string, platform = 'win-x64', minFrom = '0.2.0') {
  return Buffer.from(
    JSON.stringify({
      schema: 1,
      version,
      minFrom,
      artifacts: [
        {
          platform,
          name: `KrakenOS-Setup-${version}-x64.exe`,
          sha256: sha(EXE),
          size: EXE.length,
        },
      ],
    }),
  );
}

const resultado = (finishedAt: string): UpdateResult => ({
  ok: true,
  rolledBack: false,
  fromVersion: '0.2.0',
  targetVersion: '0.3.0',
  steps: [{ step: 'apply', status: 'ok' }],
  finishedAt,
});
const estado = (over: Partial<TaskState> = {}): TaskState => ({
  schema: 1,
  phase: 'installing',
  startedAt: '2026-11-25T10:00:00.000Z',
  fromVersion: '0.2.0',
  targetVersion: '0.3.0',
  result: null,
  ...over,
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'winupd-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('estado de la tarea', () => {
  it('contrato: parseTaskState acepta lo que escribe escribirEstado de actualizar.mjs', async () => {
    const e = {
      schema: 1,
      phase: 'done',
      startedAt: '2026-11-25T10:00:00.000Z',
      fromVersion: '0.2.0',
      targetVersion: '0.3.0',
      result: {
        ok: false,
        rolledBack: true,
        fromVersion: '0.2.0',
        targetVersion: '0.3.0',
        steps: [
          { step: 'apply', status: 'failed', code: 'BAD_PACKAGE', detail: 'x' },
          { step: 'rollback', status: 'ok', code: 'STILL_INSTALLED' },
        ],
        finishedAt: '2026-11-25T10:05:00.000Z',
      },
    };
    await escribirEstado(fsp, dir, e);
    const raw = await readFile(join(dir, 'actualizacion.json'), 'utf8');
    expect(parseTaskState(raw)).toEqual(e);
  });

  it.each([
    ['JSON roto', '{no'],
    ['schema distinto de 1', JSON.stringify(estado({ schema: 2 as never }))],
    ['fase desconocida', JSON.stringify(estado({ phase: 'volando' as never }))],
    [
      'paso desconocido',
      JSON.stringify(
        estado({
          phase: 'done',
          result: { ...resultado('x'), steps: [{ step: 'zzz' as never, status: 'ok' }] },
        }),
      ),
    ],
    [
      'código desconocido',
      JSON.stringify(
        estado({
          phase: 'done',
          result: {
            ...resultado('x'),
            steps: [{ step: 'apply', status: 'failed', code: 'NOPE' as never }],
          },
        }),
      ),
    ],
  ])('parseTaskState descarta %s', (_n, raw) => {
    expect(parseTaskState(raw)).toBeNull();
  });

  it('taskInProgress: en curso solo sin done y con menos de 90 min', () => {
    const t0 = Date.parse('2026-11-25T10:00:00.000Z');
    expect(taskInProgress(null, t0)).toBe(false);
    expect(taskInProgress(estado(), t0 + 1000)).toBe(true);
    expect(taskInProgress(estado(), t0 + TASK_STATE_TTL_MS + 1)).toBe(false);
    expect(taskInProgress(estado({ phase: 'done' }), t0 + 1000)).toBe(false);
  });

  it('newestResult elige por finishedAt', () => {
    const a = resultado('2026-11-25T10:00:00.000Z');
    const b = resultado('2026-11-25T11:00:00.000Z');
    expect(newestResult(a, b)).toBe(b);
    expect(newestResult(b, a)).toBe(b);
    expect(newestResult(null, a)).toBe(a);
    expect(newestResult(a, null)).toBe(a);
    expect(newestResult(null, null)).toBeNull();
  });

  it('taskStateFile cuelga de ProgramData\\KrakenOS-admin\\estado', () => {
    expect(taskStateFile({ ProgramData: 'D:\\PD' })).toBe(
      'D:\\PD\\KrakenOS-admin\\estado\\actualizacion.json',
    );
  });
});

describe('WindowsUpdateRunner', () => {
  function build(
    o: {
      installedManifest?: Buffer;
      readState?: () => Promise<TaskState | null>;
      runTask?: () => Promise<void>;
      ackTimeoutMs?: number;
    } = {},
  ) {
    const urls: string[] = [];
    const ms: Record<string, Buffer> = {
      '0.3.0': manifest('0.3.0'),
      '0.2.0': o.installedManifest ?? manifest('0.2.0', 'win-x64', '0.1.0'),
    };
    const transport: PackageTransport = {
      async getBytes(url) {
        urls.push(url);
        const v = /\/v([\d.]+)\//.exec(url)![1]!;
        return url.endsWith('.sig') ? Buffer.from(sigOf(ms[v]!)) : ms[v]!;
      },
      async download(url, dest) {
        urls.push(url);
        await writeFile(dest, EXE);
        return { sha256: sha(EXE), size: EXE.length };
      },
    };
    let t = T0;
    const calls = { task: 0 };
    const runner = new WindowsUpdateRunner({
      repo: REPO,
      installed: '0.2.0',
      stagingDir: join(dir, 'updates'),
      dbFile: join(dir, 'dev.db'),
      snapshot: async () => {},
      transport,
      publicKeyPem: pem,
      runTask:
        o.runTask ??
        (async () => {
          calls.task++;
        }),
      readState: o.readState ?? (async () => null),
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      ...(o.ackTimeoutMs ? { ackTimeoutMs: o.ackTimeoutMs } : {}),
    });
    return { runner, urls, calls };
  }
  const staged = () =>
    readdir(join(dir, 'updates'))
      .catch(() => [] as string[])
      .then((f) => f.sort());

  it('fetch deja manifest, sig, .exe y manifest-anterior verificados', async () => {
    const { runner } = build();
    await runner.fetch('0.3.0');
    expect(await staged()).toEqual([
      'KrakenOS-Setup-0.3.0-x64.exe',
      'manifest-anterior.json',
      'manifest-anterior.json.sig',
      'manifest.json',
      'manifest.json.sig',
    ]);
    expect(await readFile(join(dir, 'updates', 'manifest-anterior.json'))).toEqual(
      manifest('0.2.0', 'win-x64', '0.1.0'),
    );
  });

  it('cada petición borra los restos de la anterior (también un manifest-anterior viejo)', async () => {
    await mkdir(join(dir, 'updates'), { recursive: true });
    await writeFile(join(dir, 'updates', 'manifest.json'), 'viejo');
    await writeFile(join(dir, 'updates', 'KrakenOS-Setup-0.2.5-x64.exe'), 'viejo');
    await writeFile(join(dir, 'updates', 'manifest-anterior.json.sig'), 'viejo');
    const { runner } = build();
    await runner.fetch('0.3.0');
    expect(await readFile(join(dir, 'updates', 'manifest.json'))).toEqual(manifest('0.3.0'));
    expect(await staged()).not.toContain('KrakenOS-Setup-0.2.5-x64.exe');
    expect(
      (await readFile(join(dir, 'updates', 'manifest-anterior.json.sig'), 'utf8')).length,
    ).toBeGreaterThan(5);
  });

  it('la instalada sin artefacto win-x64 → INSTALL_REFUSED y no queda ninguna petición', async () => {
    const { runner, urls } = build({ installedManifest: manifest('0.2.0', 'deb-amd64', '0.1.0') });
    await expect(runner.fetch('0.3.0')).rejects.toMatchObject({ code: 'INSTALL_REFUSED' });
    // el .exe nuevo ni se pide: el anterior se comprueba antes
    expect(urls.some((u) => u.endsWith('.exe'))).toBe(false);
    expect(await staged()).toEqual([]);
  });

  it('el manifiesto anterior de otra versión → INSTALL_REFUSED', async () => {
    const { runner } = build({ installedManifest: manifest('0.1.5', 'win-x64', '0.1.0') });
    // el transporte de prueba sirve por versión de la URL: se falsifica la respuesta
    (runner as unknown as { opts: { transport: PackageTransport } }).opts.transport = {
      async getBytes(url) {
        const m = url.includes('/v0.3.0/') ? manifest('0.3.0') : manifest('0.1.5');
        return url.endsWith('.sig') ? Buffer.from(sigOf(m)) : m;
      },
      async download(_u, dest) {
        await writeFile(dest, EXE);
        return { sha256: sha(EXE), size: EXE.length };
      },
    };
    await expect(runner.fetch('0.3.0')).rejects.toMatchObject({ code: 'INSTALL_REFUSED' });
    expect(await staged()).toEqual([]);
  });

  it('apply: acuse a los 2 s → resuelve', async () => {
    let reads = 0;
    const { runner, calls } = build({
      // el reloj de la prueba arranca en T0: el estado aparece tras dos sondeos de 1 s
      readState: async () =>
        ++reads < 3
          ? null
          : estado({ phase: 'verifying', startedAt: new Date(T0 + 2000).toISOString() }),
    });
    await expect(runner.apply()).resolves.toBeUndefined();
    expect(calls.task).toBe(1);
  });

  it('apply: sin acuse en 60 s → falla y rollback dice STILL_INSTALLED', async () => {
    const { runner, calls } = build({ readState: async () => null });
    await expect(runner.apply()).rejects.toThrow(/no arrancó|acuse|tarea/i);
    expect(calls.task).toBe(1);
    await expect(runner.rollback()).rejects.toMatchObject({ code: 'STILL_INSTALLED' });
  });

  it('un estado anterior (done de otra petición) no cuenta como acuse', async () => {
    const { runner } = build({
      readState: async () => estado({ phase: 'done', startedAt: '1970-01-01T00:00:00.000Z' }),
    });
    await expect(runner.apply()).rejects.toThrow();
  });

  it('orquestado con WINDOWS_STEPS: sin acuse el resultado no es rolledBack y dice STILL_INSTALLED', async () => {
    const { runner } = build({ readState: async () => null });
    const r = await orchestrateUpdate(runner, '0.2.0', '0.3.0', { steps: WINDOWS_STEPS });
    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(false);
    expect(r.steps.map((s) => s.step)).toEqual(['backup', 'fetch', 'apply', 'rollback']);
    expect(r.steps.at(-1)).toMatchObject({ step: 'rollback', code: 'STILL_INSTALLED' });
  });
});
