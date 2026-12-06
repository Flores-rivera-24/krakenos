/**
 * Proceso actualizador (US-190). Entrypoint **independiente** del agente
 * (`dist/update-runner.js <version>`), lanzado detached por `UpdateService.apply()`.
 *
 * Vive en su propio proceso a propósito: el paso `restart` reinicia el servicio del
 * agente, lo que mataría al orquestador si corriera dentro de él; aquí sobrevive
 * para hacer el healthcheck y, si falla, el rollback. Es **one-shot**: corre la
 * secuencia una vez, escribe el resultado y sale → nunca entra en bucle de reinicio.
 *
 * La ejecución real (git/pnpm/systemctl) se verifica en el despliegue (US-86).
 */

import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { agentPaths } from './config/paths.js';
import { fileURLToPath } from 'node:url';
import type { UpdateResult } from '@krakenos/types';
import { SudoHelperRunner } from './privileged/runner.js';
import { detectDeployMode } from './system/deploy-mode.js';
import {
  localHealthUrl,
  PackageUpdateRunner,
  packageStagingDir,
  packagePlatform,
} from './system/package-update.js';
import { createDefaultSnapshot, ProcessUpdateRunner } from './system/process-update-runner.js';
import type { UpdateRunner } from './system/update-orchestrator.js';
import { orchestrateUpdate, PACKAGE_STEPS, WINDOWS_STEPS } from './system/update-orchestrator.js';
import { WindowsUpdateRunner } from './system/windows-update.js';
import { resolveDbFile } from './system/restore.js';

function readAgentVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const path = fileURLToPath(new URL(rel, import.meta.url));
      const pkg = JSON.parse(readFileSync(path, 'utf8')) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch {
      // siguiente candidato
    }
  }
  return '0.0.0';
}

async function main(): Promise<void> {
  const targetVersion = process.argv[2]?.replace(/^v/i, '') ?? '';
  const varDir = agentPaths().varDir;
  const lockFile = resolve(varDir, 'update.lock');
  const resultFile = resolve(varDir, 'update-result.json');
  const current = readAgentVersion();

  if (!targetVersion) {
    process.stderr.write('[update] Falta la versión objetivo\n');
    await rm(lockFile, { force: true });
    process.exit(1);
  }

  const port = Number(process.env.PORT ?? 3001);
  const mode = detectDeployMode();
  const packageMode = mode === 'package';
  const windowsMode = mode === 'windows-service';
  // Modo paquete: el servidor habla HTTPS si `HTTPS_ENABLED=true` (lo deja `tls auto`). En `systemd` el sondeo
  // sigue siendo HTTP (preexistente, anotado en BACKLOG).
  const healthUrl = packageMode
    ? localHealthUrl(process.env)
    : (process.env.KRAKENOS_HEALTH_URL ?? `http://127.0.0.1:${port}/health/ready`);
  const dbFile = resolveDbFile(process.env.DATABASE_URL ?? 'file:./dev.db');
  const runner: UpdateRunner = windowsMode
    ? new WindowsUpdateRunner({
        repo: process.env.UPDATE_CHECK_REPO ?? '',
        installed: current,
        stagingDir: packageStagingDir(agentPaths().dataDir),
        dbFile,
        snapshot: createDefaultSnapshot((m) => process.stderr.write(`${m}\n`)),
      })
    : packageMode
      ? new PackageUpdateRunner({
          repo: process.env.UPDATE_CHECK_REPO ?? '',
          installed: current,
          platform: packagePlatform(process.env),
          stagingDir: packageStagingDir(agentPaths().dataDir),
          dbFile,
          healthUrl,
          helper: new SudoHelperRunner({
            helperPath: process.env.WG_HELPER_PATH ?? '/usr/local/bin/krakenos-helper',
            // `pkg-update` instala un paquete con apt/pacman: con los 15 s de siempre se mataría a mitad.
            timeoutMs: 20 * 60_000,
          }),
          snapshot: createDefaultSnapshot((m) => process.stderr.write(`${m}\n`)),
        })
      : new ProcessUpdateRunner({
          repoDir: agentPaths().repoDir,
          serviceName: process.env.KRAKENOS_SERVICE_NAME ?? 'krakenos',
          healthUrl,
          dbFile,
        });

  let result: UpdateResult;
  try {
    result = await orchestrateUpdate(runner, current, targetVersion, {
      ...(windowsMode ? { steps: WINDOWS_STEPS } : packageMode ? { steps: PACKAGE_STEPS } : {}),
      onStep: (s) =>
        process.stdout.write(
          `[update] ${s.step}: ${s.status}${s.detail ? ` — ${s.detail}` : ''}\n`,
        ),
    });
  } catch (err) {
    // orchestrateUpdate no debería lanzar, pero si algo inesperado explota dejamos
    // constancia y limpiamos el lock igualmente.
    result = {
      ok: false,
      rolledBack: false,
      fromVersion: current,
      targetVersion,
      steps: [
        { step: 'backup', status: 'failed', detail: err instanceof Error ? err.message : 'error' },
      ],
      finishedAt: new Date().toISOString(),
    };
  }

  try {
    // En Windows, si el pedido salió bien el resultado final es el que escribe la tarea de SYSTEM (este proceso
    // muere con el servicio al instalar): escribir aquí un `ok` taparía un fallo posterior.
    if (!(windowsMode && result.ok)) {
      await mkdir(dirname(resultFile), { recursive: true });
      await writeFile(resultFile, JSON.stringify(result), 'utf8');
    }
  } finally {
    await rm(lockFile, { force: true });
  }
  process.exit(result.ok ? 0 : 1);
}

void main();
