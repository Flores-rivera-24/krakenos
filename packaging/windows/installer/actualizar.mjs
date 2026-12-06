/**
 * `node actualizar.mjs [--recuperar]`: lo ejecutan como SYSTEM las tareas `\KrakenOS\Actualizar` y
 * `\KrakenOS\Recuperar`, con `KrakenOS-admin\bin\node-<sha12>.exe`. Vive en `Program Files` y SOLO usa
 * `import` estáticos (el instalador sobrescribe estos ficheros mientras corre).
 *
 * SYSTEM no ejecuta ni escribe nada que el servicio pueda modificar: la «petición» son los ficheros que
 * deja el agente en `<datos>\data\updates` (hostiles: se copian sin enlaces a `KrakenOS-admin` y solo se usa
 * la copia). La única escritura de SYSTEM en `<datos>` es restaurar `prisma\dev.db` con el servicio parado.
 * El estado (`estado\actualizacion.json`) lo lee el agente, que no puede escribirlo.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, constants as FS, readFileSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { get as httpsGet } from 'node:https';
import { uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { entornoSeguro, MARCA_HKLM, stopService, waitHealthy } from './steps.mjs';
import { carpetaReal, copiarSinEnlaces, escribirEstado } from './actualizar-fs.mjs';
import { adminDirOf } from './update-setup.mjs';

export { carpetaReal, copiarSinEnlaces, escribirEstado };

export const INSTALADOR_MAX_MS = 15 * 60_000;
export const SALUD_TRAS_INSTALAR_MS = 120_000;
export const SALUD_AL_RECUPERAR_MS = 5 * 60_000;
const MIB = 1024 * 1024;
const MAX_MANIFIESTO = 256 * 1024;
const MAX_FIRMA = 1024;
const MAX_EXE = 512 * MIB;
const MAX_BASE = 8 * 1024 * MIB;
const MARGEN_LIBRE = 512 * MIB;
// El mismo criterio que el manifiesto (`update-manifest.ts`): X.Y.Z sin ceros a la izquierda. Una versión se
// usa como nombre de carpeta ANTES de verificarse: nada que no sea esto llega a una ruta.
const PART = '(?:0|[1-9]\\d{0,8})';
const VERSION = new RegExp(`^${PART}\\.${PART}\\.${PART}$`);

const recortar = (s) => String(s).slice(0, 300);
// De una salida larga interesa el final (el último error), no el principio.
const cola = (s) => String(s).trim().slice(-300);
const rutaInstalador = (dir, v) => join(dir, `KrakenOS-Setup-${v}-x64.exe`);

export async function leerVersionInstalada(run) {
  const r = await run('reg.exe', ['query', MARCA_HKLM, '/v', 'Version']);
  if (r.code !== 0) return null;
  return /Version\s+REG_SZ\s+([0-9A-Za-z.+-]+)/i.exec(r.stdout)?.[1] ?? null;
}

export async function leerPuerto(fs, installDir) {
  const xml = await fs.readFile(join(installDir, 'service', 'KrakenOS-service.xml'), 'utf8');
  const m = /<env name="PORT" value="(\d+)"\s*\/>/.exec(xml);
  if (!m) throw new Error('el XML del servicio no trae PORT');
  return Number(m[1]);
}

const rutas = (ctx) => {
  const trabajo = join(ctx.adminDir, 'actualizacion');
  return {
    trabajo,
    anterior: join(trabajo, 'anterior'),
    peticion: join(trabajo, 'peticion'),
    lock: join(trabajo, 'en-curso.lock'),
    base: join(trabajo, 'dev.db.pre-update'),
    estadoDir: join(ctx.adminDir, 'estado'),
    instaladores: join(ctx.adminDir, 'instaladores'),
    updates: join(ctx.dataDir, 'data', 'updates'),
    prisma: join(ctx.dataDir, 'prisma'),
  };
};

async function leerEstado(ctx) {
  try {
    return JSON.parse(
      await ctx.fs.readFile(join(rutas(ctx).estadoDir, 'actualizacion.json'), 'utf8'),
    );
  } catch {
    return null;
  }
}

const resultado = (ctx, estado, ok, rolledBack, steps) => ({
  ok,
  rolledBack,
  fromVersion: estado.fromVersion,
  targetVersion: estado.targetVersion,
  steps,
  finishedAt: ctx.now().toISOString(),
});

const terminar = (ctx, estado, result) =>
  escribirEstado(ctx.fs, rutas(ctx).estadoDir, { ...estado, phase: 'done', result });

const fase = (ctx, estado, phase) => {
  estado.phase = phase;
  return escribirEstado(ctx.fs, rutas(ctx).estadoDir, estado);
};

/**
 * Ejecuta un instalador con tope; si se cuelga, mata el árbol. Devuelve el código (o `null` si venció).
 * Anota SIEMPRE cómo terminó (código y duración) y, si falló, lo que imprimió y el entorno de la tarea: un
 * `Abort` de NSIS sale con 2 sin más rastro, y el estado solo guarda «el instalador salió con 2».
 */
async function correrInstalador(ctx, exe) {
  const abiertas = await anotarVentanas(ctx).catch(() => []);
  await cerrarVentanas(ctx, abiertas).catch(() => {});
  const t0 = ctx.now().getTime();
  const r = await ctx.run(exe, ['/S'], { cwd: ctx.adminDir, timeoutMs: INSTALADOR_MAX_MS });
  ventanas(ctx).instalo = true;
  const ms = ctx.now().getTime() - t0;
  if (r.timedOut) {
    ctx.log(`el instalador no terminó en ${INSTALADOR_MAX_MS} ms: se mata el árbol`);
    await ctx.run('taskkill.exe', ['/T', '/F', '/PID', String(r.pid)]);
    return null;
  }
  ctx.log(`instalador ${basename(exe)} /S: salió con ${r.code} en ${ms} ms`);
  if (r.code !== 0) {
    ctx.log(`salida del instalador: ${cola(r.stdout ?? '') || '(vacía)'}`);
    ctx.log(`entorno de la tarea: ${ctx.entorno?.() ?? 'sin datos'}`);
  }
  return r.code;
}

// --- La ventana de escritorio (krakenos-window.exe) ---------------------------------------------------
// El instalador la cierra al actualizar y esto corre como SYSTEM en la sesión 0: no puede abrir nada en el
// escritorio de nadie. Se anotan los dueños ANTES de instalar y, tras el último instalador, se pide a una
// tarea programada con token interactivo de cada usuario (sin contraseña: solo corre con su sesión abierta)
// que la abra. NADA de esto cambia el resultado de la actualización: todo fallo es solo `ctx.log`.
const VENTANAS_MS = 30_000;
const EXE_VENTANA = 'krakenos-window.exe';
// Dueño `DOMINIO\usuario`: sin saltos de línea ni `|` (separador de la salida) y con un tope de longitud.
const DUENO = /^[^\\|\r\n\0]{1,128}\\[^\\|\r\n\0]{1,128}$/;
const normaRuta = (p) => String(p).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

// Sin datos del usuario en el texto: el programa y la tarea viajan por el entorno (`KR_*`).
const PS_ANOTAR =
  `$ErrorActionPreference='Stop'; ` +
  `Get-CimInstance Win32_Process -Filter "Name='${EXE_VENTANA}'" | ForEach-Object { ` +
  `$o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner; ` +
  `if ($_.ExecutablePath -and $o.User) { 'KRVENTANA|' + $_.ProcessId + '|' + $_.ExecutablePath + '|' + $o.Domain + '\\' + $o.User } }`;
const PS_RELANZAR =
  `$ErrorActionPreference='Stop'; ` +
  `$a = New-ScheduledTaskAction -Execute $env:KR_EXE; ` +
  `$p = New-ScheduledTaskPrincipal -UserId $env:KR_USER -LogonType Interactive; ` +
  `$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries ` +
  `-ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew; ` +
  `Register-ScheduledTask -TaskPath '\\KrakenOS\\' -TaskName $env:KR_TASK -Action $a -Principal $p -Settings $s -Force | Out-Null; ` +
  `Start-ScheduledTask -TaskPath '\\KrakenOS\\' -TaskName $env:KR_TASK`;

const estadoVentanas = new WeakMap();
const ventanas = (ctx) => {
  let v = estadoVentanas.get(ctx);
  if (!v) estadoVentanas.set(ctx, (v = { duenos: null, instalo: false }));
  return v;
};

/** PowerShell por ruta absoluta (no por PATH), con tope; nunca lanza: `null` si falla o vence. */
async function powershell(ctx, guion, env) {
  const exe = `${ctx.systemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  try {
    const r = await ctx.run(exe, ['-NoProfile', '-NonInteractive', '-Command', guion], {
      timeoutMs: VENTANAS_MS,
      env,
    });
    if (r.timedOut) throw new Error(`no terminó en ${VENTANAS_MS} ms`);
    if (r.code !== 0) throw new Error(`salió con ${r.code}: ${recortar(r.stdout ?? '')}`);
    return r.stdout ?? '';
  } catch (e) {
    ctx.log(`ventana de escritorio: PowerShell falló: ${recortar(e.message)}`);
    return null;
  }
}

const PID_VALIDO = /^[1-9][0-9]{0,9}$/;

/** `krakenos-window.exe` vivos de ESTA instalación: `{ pid, dueno }`. `null` si PowerShell falla. Nunca lanza. */
async function listarVentanas(ctx) {
  const salida = await powershell(ctx, PS_ANOTAR, {});
  if (salida === null) return null;
  const propio = normaRuta(join(ctx.installDir, EXE_VENTANA));
  const lista = [];
  for (const linea of salida.split(/\r?\n/)) {
    if (!linea.startsWith('KRVENTANA|')) continue;
    const partes = linea.slice('KRVENTANA|'.length).split('|');
    if (partes.length < 3) continue;
    const [pid, ruta] = partes;
    const dueno = partes.slice(2).join('|');
    if (!PID_VALIDO.test(pid)) {
      ctx.log('ventana de escritorio: pid con forma inválida, se ignora');
      continue;
    }
    if (normaRuta(ruta) !== propio) continue;
    if (!DUENO.test(dueno)) {
      ctx.log('ventana de escritorio: dueño con forma inválida, se ignora');
      continue;
    }
    lista.push({ pid: Number(pid), dueno });
  }
  return lista;
}

/**
 * Anota los dueños (para relanzar; se acumulan entre llamadas) y devuelve las ventanas vivas de ESTA llamada
 * (para cerrarlas antes del instalador).
 */
async function anotarVentanas(ctx) {
  const v = ventanas(ctx);
  v.duenos ??= [];
  const lista = (await listarVentanas(ctx)) ?? [];
  for (const { dueno } of lista) {
    if (!v.duenos.some((d) => d.toLowerCase() === dueno.toLowerCase())) v.duenos.push(dueno);
  }
  return lista;
}

/**
 * Como SYSTEM el instalador NSIS no puede cerrar una ventana de la sesión de un usuario y aborta (exit 2):
 * se cierran aquí, por PID y con ruta absoluta. Todo fallo es solo `ctx.log`.
 */
async function cerrarVentanas(ctx, abiertas) {
  if (!abiertas.length) return;
  const exe = `${ctx.systemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`;
  const pids = [...new Set(abiertas.map((w) => w.pid))];
  const fallidas = [];
  for (const pid of pids) {
    try {
      const r = await ctx.run(exe, ['/PID', String(pid), '/F'], { timeoutMs: VENTANAS_MS });
      if (r.timedOut || r.code !== 0) fallidas.push(pid);
    } catch {
      fallidas.push(pid);
    }
  }
  let vivas = pids;
  for (let i = 0; i < 2 && vivas.length; i++) {
    await ctx.sleep(1000);
    const ahora = await listarVentanas(ctx);
    if (ahora === null) break;
    const actuales = new Set(ahora.map((w) => w.pid));
    vivas = pids.filter((p) => actuales.has(p));
  }
  ctx.log(
    `ventanas de escritorio: cerradas ${pids.length - fallidas.length} ventanas antes del instalador` +
      (fallidas.length ? ` (fallaron los pid ${fallidas.join(', ')})` : '') +
      (vivas.length ? `; siguen vivas: ${vivas.join(', ')}` : ''),
  );
}

/**
 * Tras el ÚLTIMO instalador: una tarea de un solo uso por usuario (nombre fijo por usuario, `-Force`: no se
 * acumulan), sin argumentos (ventana visible). La tarea queda en `\KrakenOS`, que `uninstallAll` vacía.
 * Sin instalador no hay nada que reabrir (`recuperar` tras un reinicio: la ventana arranca por la entrada Run).
 */
async function relanzarVentanas(ctx) {
  try {
    const v = ventanas(ctx);
    if (!v.instalo || !v.duenos?.length) return;
    const exe = join(ctx.installDir, EXE_VENTANA);
    for (const dueno of v.duenos) {
      const tarea = `AbrirVentana-${createHash('sha256').update(dueno.toLowerCase()).digest('hex').slice(0, 12)}`;
      await powershell(ctx, PS_RELANZAR, { KR_USER: dueno, KR_EXE: exe, KR_TASK: tarea });
    }
  } catch (e) {
    ctx.log(`ventana de escritorio: no se pudo reabrir: ${recortar(e.message)}`);
  }
}

const sana = async (ctx, ms) => {
  try {
    await waitHealthy(await leerPuerto(ctx.fs, ctx.installDir), ms, ctx.get, {
      https: true,
      intervalMs: 1000,
    });
    return true;
  } catch (e) {
    ctx.log(`no sana: ${e.message}`);
    return false;
  }
};

export async function revertir(ctx, estado, pasos = []) {
  const { fs } = ctx;
  const r = rutas(ctx);
  await fase(ctx, estado, 'rolling-back');
  let detalle = null;
  try {
    const serviceExe = join(ctx.installDir, 'service', 'KrakenOS-service.exe');
    if (!VERSION.test(estado.fromVersion)) throw new Error('la versión anterior no es válida');
    await stopService({ serviceExe, run: ctx.run, sleep: ctx.sleep });
    // La carpeta se comprueba justo antes de CADA escritura: el servicio podría cambiarla por una junction.
    const prismaReal = () => carpetaReal(ctx.realpath, r.prisma);
    const ts = ctx.now().toISOString().replace(/\D/g, '');
    for (const f of ['dev.db', 'dev.db-wal', 'dev.db-shm']) {
      prismaReal();
      await fs
        .rename(join(r.prisma, f), join(r.prisma, `${f}.antes-de-revertir-${ts}`))
        .catch((e) => {
          if (e.code !== 'ENOENT') throw e;
        });
    }
    prismaReal();
    await fs.copyFile(r.base, join(r.prisma, 'dev.db'), FS.COPYFILE_EXCL);
    const code = await correrInstalador(ctx, rutaInstalador(r.anterior, estado.fromVersion));
    if (code !== 0) throw new Error(`el instalador anterior salió con ${code}`);
    if ((await leerVersionInstalada(ctx.run)) !== estado.fromVersion)
      throw new Error('la versión anterior no quedó anotada');
    if (!(await sana(ctx, SALUD_TRAS_INSTALAR_MS))) throw new Error('la anterior no arrancó');
  } catch (e) {
    detalle = recortar(e.message);
  }
  const paso = detalle
    ? { step: 'rollback', status: 'failed', detail: detalle }
    : { step: 'rollback', status: 'ok' };
  await terminar(ctx, estado, resultado(ctx, estado, false, !detalle, [...pasos, paso]));
  await relanzarVentanas(ctx);
}

export async function recuperar(ctx) {
  const estado = await leerEstado(ctx);
  if (!estado || estado.phase === 'done') return;
  if (estado.phase === 'verifying') {
    const paso = { step: 'rollback', status: 'ok', code: 'STILL_INSTALLED' };
    return terminar(ctx, estado, resultado(ctx, estado, false, false, [paso]));
  }
  if (estado.phase === 'installing' || estado.phase === 'checking') {
    if (
      (await leerVersionInstalada(ctx.run)) === estado.targetVersion &&
      (await sana(ctx, SALUD_AL_RECUPERAR_MS))
    ) {
      await terminar(
        ctx,
        estado,
        resultado(ctx, estado, true, false, [{ step: 'apply', status: 'ok' }]),
      );
      return limpiar(ctx);
    }
  }
  await revertir(ctx, estado, [
    { step: 'apply', status: 'failed', detail: 'la actualización se interrumpió' },
  ]);
  return limpiar(ctx);
}

async function limpiar(ctx) {
  const r = rutas(ctx);
  const v = (await leerEstado(ctx))?.targetVersion;
  const dirV = typeof v === 'string' && VERSION.test(v) ? join(r.trabajo, v) : null;
  for (const d of [dirV, r.peticion, r.anterior, r.base])
    if (d) await ctx.fs.rm(d, { recursive: true, force: true }).catch(() => {});
}

/** `en-curso.lock` con `wx` y el PID; el de un PID muerto se pisa. `false` si lo tiene alguien vivo. */
async function tomarLock(ctx) {
  const { fs } = ctx;
  const lock = rutas(ctx).lock;
  for (let intento = 0; intento < 2; intento++) {
    try {
      const h = await fs.open(lock, 'wx');
      await h.writeFile(JSON.stringify({ pid: ctx.pid, uptime: ctx.uptime() }));
      await h.close();
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const crudo = await fs.readFile(lock, 'utf8').catch(() => '');
      // Formato actual `{pid, uptime}`; el anterior era solo el PID (se decide por él).
      let dueno = {};
      try {
        dueno = JSON.parse(crudo);
      } catch {
        /* formato anterior */
      }
      const pid = Number(typeof dueno === 'object' && dueno ? dueno.pid : dueno) || Number(crudo);
      // Un uptime actual MENOR que el guardado solo ocurre tras reiniciar: el PID puede ser de otro proceso.
      const reiniciado = typeof dueno?.uptime === 'number' && ctx.uptime() < dueno.uptime;
      if (!reiniciado && pid && ctx.pidVivo(pid)) return false;
      await fs.rm(lock, { force: true });
    }
  }
  return false;
}

export async function conLock(ctx, fn) {
  if (!(await tomarLock(ctx))) return ctx.log('ya hay una actualización en curso');
  try {
    await fn();
  } finally {
    await ctx.fs.rm(rutas(ctx).lock, { force: true }).catch(() => {});
  }
}

export const recuperarTarea = (ctx) => conLock(ctx, () => recuperar(ctx));

export async function actualizar(ctx) {
  return conLock(ctx, async () => {
    const { fs } = ctx;
    const r = rutas(ctx);
    const previo = await leerEstado(ctx);
    if (previo && previo.phase !== 'done') return recuperar(ctx);
    try {
      await fs.lstat(join(r.updates, 'manifest.json'));
    } catch {
      return ctx.log('sin petición');
    }
    const hklm = await leerVersionInstalada(ctx.run);
    const estado = {
      schema: 1,
      phase: 'verifying',
      startedAt: ctx.now().toISOString(),
      fromVersion: hklm ?? 'desconocida',
      targetVersion: null,
      result: null,
    };
    const rechazar = async (code, detail) => {
      ctx.log(`rechazada: ${code} ${detail}`);
      await terminar(
        ctx,
        estado,
        resultado(ctx, estado, false, false, [
          { step: 'apply', status: 'failed', code, detail: recortar(detail) },
        ]),
      );
      return limpiar(ctx);
    };
    try {
      for (const d of [ctx.dataDir, join(ctx.dataDir, 'data'), r.updates, r.prisma])
        carpetaReal(ctx.realpath, d);
    } catch (e) {
      return rechazar('INSTALL_REFUSED', e.message);
    }
    const cp = (origen, destino, max) =>
      copiarSinEnlaces({ fs, realpath: ctx.realpath, origen, destino, max });
    let version;
    let dirV;
    let manifiesto;
    let firma;
    try {
      await fs.rm(r.anterior, { recursive: true, force: true });
      await fs.mkdir(r.anterior, { recursive: true });
      // La versión sale del manifiesto leído desde la COPIA; el fichero firmado lo valida `verify-update`.
      const tmp = r.peticion;
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
      await cp(join(r.updates, 'manifest.json'), join(tmp, 'manifest.json'), MAX_MANIFIESTO);
      await cp(join(r.updates, 'manifest.json.sig'), join(tmp, 'manifest.json.sig'), MAX_FIRMA);
      version = /"version"\s*:\s*"([^"]+)"/.exec(
        await fs.readFile(join(tmp, 'manifest.json'), 'utf8'),
      )?.[1];
      if (!version || !VERSION.test(version))
        throw new Error('el manifiesto no trae una versión X.Y.Z');
      dirV = join(r.trabajo, version);
      if (dirname(dirV) !== r.trabajo) throw new Error('la versión no es un nombre de carpeta');
      await fs.rm(dirV, { recursive: true, force: true });
      await fs.rename(tmp, dirV);
      manifiesto = join(dirV, 'manifest.json');
      firma = join(dirV, 'manifest.json.sig');
    } catch (e) {
      return rechazar('BAD_PACKAGE', `la petición no se pudo copiar: ${e.message}`);
    }
    estado.targetVersion = version;
    await escribirEstado(fs, r.estadoDir, estado); // el acuse para el agente
    const exe = rutaInstalador(dirV, version);
    await cp(join(r.updates, `KrakenOS-Setup-${version}-x64.exe`), exe, MAX_EXE).catch((e) =>
      ctx.log(`el instalador no se copió: ${e.message}`),
    );
    if (!hklm || !VERSION.test(hklm))
      return rechazar('INSTALL_REFUSED', 'no consta la versión instalada');
    const verificador = join(ctx.installDir, 'app', 'agent', 'dist', 'verify-update.js');
    const verificar = (args) =>
      ctx.run(ctx.nodeExe, [verificador, ...args, '--platform', 'win-x64'], { cwd: ctx.adminDir });
    if (
      (
        await verificar([
          '--manifest',
          manifiesto,
          '--sig',
          firma,
          '--package',
          exe,
          '--version',
          version,
          '--installed',
          hklm,
        ])
      ).code !== 0
    )
      return rechazar('BAD_PACKAGE', 'la verificación del paquete falló');
    // El anterior se copia a `actualizacion\anterior` y SE VERIFICA ESA COPIA: el instalador nuevo puede podar
    // `instaladores\` y `revertir` ejecuta exactamente este fichero.
    const anteriorExe = rutaInstalador(r.anterior, hklm);
    try {
      await cp(rutaInstalador(r.instaladores, hklm), anteriorExe, MAX_EXE);
      await cp(
        join(r.updates, 'manifest-anterior.json'),
        join(r.anterior, 'manifest.json'),
        MAX_MANIFIESTO,
      );
      await cp(
        join(r.updates, 'manifest-anterior.json.sig'),
        join(r.anterior, 'manifest.json.sig'),
        MAX_FIRMA,
      );
      const v = await verificar([
        '--manifest',
        join(r.anterior, 'manifest.json'),
        '--sig',
        join(r.anterior, 'manifest.json.sig'),
        '--package',
        anteriorExe,
        '--version',
        hklm,
        '--rollback',
      ]);
      if (v.code !== 0) throw new Error('no verifica');
    } catch {
      return rechazar('INSTALL_REFUSED', 'sin instalador anterior verificado no se actualiza');
    }
    try {
      const exeSize = (await fs.lstat(exe)).size;
      const anteriorSize = (await fs.lstat(anteriorExe)).size;
      const origenBase = join(r.prisma, 'dev.db.pre-update');
      const baseSize = (await fs.lstat(origenBase)).size;
      const st = await fs.statfs(ctx.adminDir);
      if (st.bavail * st.bsize < 2 * exeSize + anteriorSize + baseSize + MARGEN_LIBRE)
        return rechazar('INSTALL_REFUSED', 'no hay espacio libre suficiente');
      await fs.rm(r.base, { force: true });
      await cp(origenBase, r.base, MAX_BASE);
    } catch (e) {
      return rechazar('INSTALL_REFUSED', `falta una copia segura de la base: ${e.message}`);
    }
    await fase(ctx, estado, 'installing');
    const code = await correrInstalador(ctx, exe);
    await fase(ctx, estado, 'checking');
    const paso = { step: 'apply', status: 'failed' };
    if (code !== 0) paso.detail = `el instalador salió con ${code ?? 'tiempo agotado'}`;
    else if ((await leerVersionInstalada(ctx.run)) !== version)
      paso.detail = 'la versión nueva no quedó anotada';
    else if (!(await sana(ctx, SALUD_TRAS_INSTALAR_MS))) {
      paso.step = 'healthcheck';
      paso.detail = 'la versión nueva no arrancó';
    } else {
      await terminar(
        ctx,
        estado,
        resultado(ctx, estado, true, false, [{ step: 'apply', status: 'ok' }]),
      );
      await relanzarVentanas(ctx);
      return limpiar(ctx);
    }
    await revertir(ctx, estado, [paso]); // revertir reabre las ventanas tras SU instalador
    return limpiar(ctx);
  });
}

/**
 * El log de la tarea: consola y `KrakenOS-admin\\logs\\actualizar.log`. Si el fichero no se puede escribir
 * lo dice por stderr (con la ruta y el motivo) y sigue: tragárselo dejaba una actualización sin rastro.
 */
export function crearLog(
  adminDir,
  {
    out = (l) => console.log(l),
    err = (l) => console.error(l),
    append = appendFileSync,
    now = () => new Date(),
  } = {},
) {
  const fichero = join(adminDir, 'logs', 'actualizar.log');
  return (l) => {
    const linea = `${now().toISOString()} ${l}`;
    out(linea);
    try {
      append(fichero, `${linea}\n`);
    } catch (e) {
      err(`no se pudo escribir ${fichero}: ${e.code ?? ''} ${e.message}`);
    }
  };
}

export function crearRun(adminDir) {
  return (cmd, args, { cwd = adminDir, timeoutMs, env } = {}) =>
    new Promise((resolve) => {
      let stdout = '';
      let p;
      try {
        p = spawn(cmd, args, {
          cwd,
          env: entornoSeguro({ ...process.env, ...env }),
          windowsHide: true,
        });
      } catch (e) {
        return resolve({ code: 1, stdout: String(e) });
      }
      const t = timeoutMs
        ? setTimeout(() => resolve({ code: null, stdout, timedOut: true, pid: p.pid }), timeoutMs)
        : null;
      p.stdout?.on('data', (d) => (stdout += d));
      p.stderr?.on('data', (d) => (stdout += d));
      p.on('error', (e) => {
        clearTimeout(t);
        resolve({ code: 1, stdout: stdout + String(e) });
      });
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ code: code ?? 1, stdout });
      });
    });
}

/** https solo confía en la CA local; el nombre no se comprueba porque se conecta a loopback. */
const crearGet = (dataDir) => (url) =>
  new Promise((resolve, reject) => {
    const r = httpsGet(
      url,
      {
        timeout: 3000,
        ca: readFileSync(join(dataDir, 'ca', 'krakenos-ca.pem')),
        checkServerIdentity: () => undefined,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
  });

if (import.meta.main) {
  const programData = process.env.ProgramData;
  if (!programData) {
    console.error('falta ProgramData');
    process.exit(2);
  }
  const adminDir = adminDirOf(programData);
  const dataDir = join(programData, 'KrakenOS');
  const log = crearLog(adminDir);
  const ctx = {
    dataDir,
    adminDir,
    installDir: join(dirname(fileURLToPath(import.meta.url)), '..'),
    nodeExe: process.execPath,
    systemRoot: process.env.SystemRoot,
    run: crearRun(adminDir),
    fs: fsp,
    realpath: realpathSync,
    get: crearGet(dataDir),
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    entorno: () =>
      ['USERNAME', 'USERDOMAIN', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramW6432', 'SystemRoot']
        .map((k) => `${k}=${process.env[k] ?? '(sin definir)'}`)
        .concat(`cwd=${process.cwd()}`)
        .join(' '),
    pid: process.pid,
    uptime: () => uptime(),
    pidVivo: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return e.code === 'EPERM';
      }
    },
  };
  try {
    await (process.argv.includes('--recuperar') ? recuperarTarea(ctx) : actualizar(ctx));
  } catch (e) {
    log(`error: ${e.message}`);
    process.exitCode = 1;
  }
}
