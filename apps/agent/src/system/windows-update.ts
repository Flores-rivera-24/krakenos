/**
 * Actualización en Windows: el agente (sin privilegios) NO instala nada. Deja la petición en
 * `<datos>\data\updates` (los mismos ficheros que el modo paquete, más `manifest-anterior.json(.sig)`) y arranca
 * la tarea programada `\KrakenOS\Actualizar`, que corre como SYSTEM (`packaging/windows/installer/actualizar.mjs`),
 * lo verifica todo por su cuenta y escribe su estado en `%ProgramData%\KrakenOS-admin\estado\actualizacion.json`
 * (legible por el servicio, no escribible). Aquí solo se pide y se lee ese estado.
 */

import { execFile } from 'node:child_process';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import {
  UPDATE_STEPS,
  UPDATE_STEP_CODES,
  type UpdateResult,
  type UpdateStepResult,
} from '@krakenos/types';
import { StillInstalledError, UpdateBlockedError } from './node-requirement.js';
import {
  MANIFEST_MAX,
  REPO,
  SIG_MAX,
  stageVerifiedRelease,
  TARGET,
  defaultPackageTransport,
  type PackageTransport,
} from './package-update.js';
import { artifactFor, UPDATE_PUBLIC_KEY_PEM, verifyAndParse } from './update-manifest.js';
import type { UpdateRunner } from './update-orchestrator.js';

export const TASK_NAME = '\\KrakenOS\\Actualizar';
/** Una tarea que no escribe `done` en este tiempo ya no cuenta como en curso (el tope de la tarea es PT2H, el del instalador 15 min). */
export const TASK_STATE_TTL_MS = 90 * 60_000;
const ACK_TIMEOUT_MS = 60_000;
const ACK_POLL_MS = 1000;

export type TaskPhase = 'verifying' | 'installing' | 'checking' | 'rolling-back' | 'done';
const PHASES: readonly TaskPhase[] = [
  'verifying',
  'installing',
  'checking',
  'rolling-back',
  'done',
];

/** Forma que escribe `escribirEstado` en `actualizar.mjs`. */
export interface TaskState {
  schema: 1;
  phase: TaskPhase;
  startedAt: string;
  fromVersion: string;
  targetVersion: string | null;
  result: UpdateResult | null;
}

const isStep = (s: unknown): s is UpdateStepResult => {
  if (!s || typeof s !== 'object') return false;
  const o = s as Record<string, unknown>;
  return (
    (UPDATE_STEPS as readonly unknown[]).includes(o.step) &&
    (o.status === 'ok' || o.status === 'failed' || o.status === 'skipped') &&
    (o.detail === undefined || typeof o.detail === 'string') &&
    (o.code === undefined || (UPDATE_STEP_CODES as readonly unknown[]).includes(o.code))
  );
};

function isResult(r: unknown): r is UpdateResult {
  if (!r || typeof r !== 'object') return false;
  const o = r as Record<string, unknown>;
  return (
    typeof o.ok === 'boolean' &&
    typeof o.rolledBack === 'boolean' &&
    typeof o.fromVersion === 'string' &&
    (o.targetVersion === null || typeof o.targetVersion === 'string') &&
    typeof o.finishedAt === 'string' &&
    Array.isArray(o.steps) &&
    o.steps.every(isStep)
  );
}

/** Parseo defensivo: el fichero lo escribe otro proceso; lo que no cuadra con el contrato se descarta. */
export function parseTaskState(raw: string): TaskState | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || o.schema !== 1) return null;
  if (!(PHASES as readonly unknown[]).includes(o.phase)) return null;
  if (typeof o.startedAt !== 'string' || Number.isNaN(Date.parse(o.startedAt))) return null;
  if (typeof o.fromVersion !== 'string') return null;
  if (o.targetVersion !== null && typeof o.targetVersion !== 'string') return null;
  if (o.result !== null && !isResult(o.result)) return null;
  return o as unknown as TaskState;
}

export function taskInProgress(s: TaskState | null, now: number): boolean {
  return s !== null && s.phase !== 'done' && now - Date.parse(s.startedAt) < TASK_STATE_TTL_MS;
}

/** El resultado más reciente por `finishedAt` (el del agente, `update-result.json`, o el de la tarea). */
export function newestResult(a: UpdateResult | null, b: UpdateResult | null): UpdateResult | null {
  if (!a || !b) return a ?? b;
  return Date.parse(b.finishedAt) > Date.parse(a.finishedAt) ? b : a;
}

export function taskStateFile(env: { ProgramData?: string | undefined } = process.env): string {
  return win32.join(
    env.ProgramData ?? 'C:\\ProgramData',
    'KrakenOS-admin',
    'estado',
    'actualizacion.json',
  );
}

export async function readTaskState(file = taskStateFile()): Promise<TaskState | null> {
  try {
    return parseTaskState(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** ¿Existe (y puede el servicio consultar) la tarea de actualización? Sin ella el instalador es de una versión anterior. */
export function createTaskProbe(): () => Promise<boolean> {
  return () =>
    new Promise((resolve) => {
      execFile(
        'schtasks',
        ['/Query', '/TN', TASK_NAME],
        { timeout: 5000, windowsHide: true },
        (err) => resolve(!err),
      );
    });
}

/** Arranca la tarea (el servicio solo tiene derecho a leerla y ejecutarla). Sin shell. */
export function runUpdateTask(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'schtasks',
      ['/Run', '/TN', TASK_NAME],
      { timeout: 15_000, windowsHide: true },
      (err) =>
        err
          ? reject(new Error(`No se pudo arrancar la tarea de actualización: ${err.message}`))
          : resolve(),
    );
  });
}

export interface WindowsUpdateRunnerOptions {
  repo: string;
  installed: string;
  stagingDir: string;
  dbFile: string;
  snapshot: (dbFile: string, destFile: string) => Promise<void>;
  transport?: PackageTransport;
  publicKeyPem?: string;
  runTask?: () => Promise<void>;
  readState?: () => Promise<TaskState | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  ackTimeoutMs?: number;
}

export class WindowsUpdateRunner implements UpdateRunner {
  constructor(private readonly opts: WindowsUpdateRunnerOptions) {}

  async backup(): Promise<void> {
    await this.opts.snapshot(this.opts.dbFile, `${this.opts.dbFile}.pre-update`);
  }

  async fetch(targetVersion: string): Promise<void> {
    const { repo, installed, stagingDir } = this.opts;
    const transport = this.opts.transport ?? defaultPackageTransport;
    const publicKeyPem = this.opts.publicKeyPem ?? UPDATE_PUBLIC_KEY_PEM;
    try {
      // El instalador anterior se comprueba ANTES de pedir el nuevo: sin él no se baja nada.
      const previous = await this.loadPrevious(transport, publicKeyPem);
      const staged = await stageVerifiedRelease({
        repo,
        installed,
        platform: 'win-x64',
        stagingDir,
        targetVersion,
        transport,
        publicKeyPem,
      });
      // La tarea instala `KrakenOS-Setup-<v>-x64.exe`: un manifiesto firmado con otro nombre no sirve.
      if (staged.pkg.split(/[\\/]/).pop() !== `KrakenOS-Setup-${targetVersion}-x64.exe`)
        throw new UpdateBlockedError('BAD_PACKAGE', 'El nombre del instalador no es el esperado.');
      await writeFile(join(stagingDir, 'manifest-anterior.json'), previous.bytes, { mode: 0o600 });
      await writeFile(join(stagingDir, 'manifest-anterior.json.sig'), previous.sig, {
        mode: 0o600,
      });
    } catch (err) {
      // Una petición a medias no se deja: un arranque suelto de la tarea no debe encontrarla.
      for (const f of await readdir(stagingDir).catch(() => [] as string[]))
        await rm(join(stagingDir, f), { force: true }).catch(() => {});
      throw err;
    }
  }

  /** El instalador anterior es lo que vuelve si algo falla: su manifiesto firmado va con la petición. */
  private async loadPrevious(
    transport: PackageTransport,
    publicKeyPem: string,
  ): Promise<{ bytes: Buffer; sig: Buffer }> {
    const { repo, installed } = this.opts;
    if (!REPO.test(repo) || !TARGET.test(installed))
      throw new UpdateBlockedError(
        'INSTALL_REFUSED',
        'No se puede localizar la versión instalada.',
      );
    const base = `https://github.com/${repo}/releases/download/v${installed}`;
    const refused = (m: string) => new UpdateBlockedError('INSTALL_REFUSED', m);
    let bytes: Buffer;
    let sig: Buffer;
    try {
      bytes = await transport.getBytes(`${base}/manifest.json`, MANIFEST_MAX);
      sig = await transport.getBytes(`${base}/manifest.json.sig`, SIG_MAX);
    } catch {
      throw refused(
        'No se pudo obtener el manifiesto de la versión instalada; sin él no se actualiza.',
      );
    }
    const manifest = verifyAndParse(bytes, sig.toString('utf8'), publicKeyPem);
    if (manifest.version !== installed)
      throw refused(`El manifiesto anterior es de la ${manifest.version}, no de la ${installed}.`);
    try {
      artifactFor(manifest, 'win-x64');
    } catch {
      throw refused(
        `La versión instalada (${installed}) no tiene instalador de Windows al que volver.`,
      );
    }
    return { bytes, sig };
  }

  /** Arranca la tarea y espera el acuse: un estado escrito DESPUÉS de pedirla. Lo demás lo hace SYSTEM. */
  async apply(): Promise<void> {
    const now = this.opts.now ?? Date.now;
    const sleep = this.opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    const readState = this.opts.readState ?? readTaskState;
    const start = now();
    await (this.opts.runTask ?? runUpdateTask)();
    const limit = this.opts.ackTimeoutMs ?? ACK_TIMEOUT_MS;
    while (now() - start < limit) {
      const s = await readState();
      if (s && Date.parse(s.startedAt) >= start - 1000) return;
      await sleep(ACK_POLL_MS);
    }
    throw new Error('La tarea de actualización no acusó recibo a tiempo.');
  }

  // El instalador migra y reinicia el servicio por su cuenta, y el resultado es el que escribe la tarea.
  async migrate(): Promise<void> {
    throw new Error('El modo Windows no tiene paso migrate.');
  }
  async restart(): Promise<void> {
    throw new Error('El modo Windows no tiene paso restart.');
  }
  async healthcheck(): Promise<boolean> {
    throw new Error('El modo Windows no tiene paso healthcheck.');
  }

  // Solo se llega aquí si la tarea no arrancó: no se instaló nada. Si arrancó, la revierte ella.
  async rollback(): Promise<void> {
    throw new StillInstalledError(
      'la tarea de actualización no llegó a arrancar; no se instaló nada',
    );
  }
}
