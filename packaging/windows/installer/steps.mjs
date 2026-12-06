/**
 * Pasos del instalador de Windows (datos con ACL, primer arranque, servicio). Corre con el Node
 * empaquetado y ELEVADO (lo lanza el hook POSTINSTALL), así que no hay nada que el servicio pueda
 * modificar en lo que ejecuta: todo sale de `Program Files`. `run` y `fs` se inyectan para probar
 * en Vitest las líneas de comando exactas; en `windows-latest` se ejecutan de verdad.
 * Nunca se lee ni se escribe el token de setup: lo crea el agente y no pasa por aquí.
 */
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { basename, dirname, join, win32 } from 'node:path';
import { msg } from './mensajes.mjs';
import {
  adminDirOf,
  denyServiceDelete,
  grantStateAccess,
  installTaskNode,
  keepInstaller,
  prepareAdminDir,
  registerUpdateTasks,
} from './update-setup.mjs';

export const SERVICE = 'KrakenOS';
export const MARCA_HKLM = 'HKLM\\SOFTWARE\\KrakenOS';
// «CA pendiente de rotar»: en HKLM (el servicio no lo escribe), puesto ANTES de cerrar la ACL de ca\ y borrado
// solo al terminar la rotación. Así un fallo a medias no hace que el siguiente intento adopte la CA expuesta.
const PENDIENTE = 'CaPendienteRotar';
const ADMINS = '*S-1-5-32-544';
const NO_EXISTE = 1060; // ERROR_SERVICE_DOES_NOT_EXIST

/** SID de la cuenta virtual `NT SERVICE\<nombre>`: SHA-1 del nombre en mayúsculas, UTF-16LE, 5 enteros LE. */
export function virtualAccountSid(nombre) {
  const h = createHash('sha1').update(Buffer.from(nombre.toUpperCase(), 'utf16le')).digest();
  const partes = Array.from({ length: 5 }, (_, i) => h.readUInt32LE(i * 4));
  return `S-1-5-80-${partes.join('-')}`;
}

/**
 * Entorno para los `node` hijos del proceso elevado: sin `NODE_*` (`NODE_OPTIONS=--require …`,
 * `NODE_PATH`, `NODE_EXTRA_CA_CERTS`…), que vienen del usuario que aceptó el UAC y cargan código o
 * confianza ajenos. Windows no distingue mayúsculas en los nombres.
 */
export function entornoSeguro(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^NODE_/i.test(k)));
}

/** Código de estado de `sc query` (1 STOPPED, 4 RUNNING): el texto va traducido, el número no. */
const estado = (stdout) => Number(/:\s*([1-7])\s+\S+/.exec(stdout)?.[1] ?? 0);

export async function ok(run, cmd, args, opciones) {
  const r = await run(cmd, args, opciones);
  if (r.code !== 0) {
    const cola = r.stdout.trim().slice(-300);
    throw new Error(`${cmd} ${args.join(' ')} salió con ${r.code}${cola ? `: ${cola}` : ''}`);
  }
  return r;
}

export async function hayMarca(run, nombre, ruta) {
  const r = await run('reg.exe', ['query', MARCA_HKLM, '/v', nombre]);
  // Igualdad exacta del valor (`reg query` lo imprime como `DataDir    REG_SZ    <ruta>`):
  // una ruta que solo CONTIENE la nuestra no es la marca. `nombre` lo pone el código y va escapado:
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const valor = new RegExp(
    `^\\s*${nombre.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+REG_SZ\\s+(.*?)\\s*$`,
    'im',
  ).exec(r.stdout)?.[1];
  return r.code === 0 && valor !== undefined && normRuta(valor) === normRuta(ruta);
}

/**
 * Crea (o revalida) la carpeta de datos con ACL por SID (raíz sin `/T`), ANTES de crear claves.
 * `C:\ProgramData` deja crear carpetas a cualquier usuario: una que ya exista sin ser de un despliegue
 * previo (marca en HKLM, solo escribible por admin) se rechaza si tiene contenido, y si está vacía se
 * rehace, porque quien la creó sería su dueño y podría devolverse permisos con WRITE_DAC.
 */
export async function prepareDataDir({ dataDir, run, fs }) {
  let existe = true;
  try {
    const st = await fs.lstat(dataDir);
    if (st.isSymbolicLink())
      throw new Error(`${dataDir} es un enlace o junction: no se escriben claves a través de él.`);
    if (!st.isDirectory()) throw new Error(`${dataDir} existe y no es una carpeta.`);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    existe = false;
  }
  // La marca no basta: si la carpeta la recreó otro usuario tras borrarla un admin, su dueño no es de fiar
  // y lo que tenga dentro (claves, base) tampoco. Se mira ANTES de cambiar ninguna ACL.
  const marca = existe && (await hayMarca(run, 'DataDir', dataDir));
  if (existe && (!marca || !DUENOS.includes(await duenoDe(run, dataDir)))) {
    if ((await fs.readdir(dataDir)).length > 0)
      throw new Error(
        marca
          ? `${dataDir} ya existe, su dueño no es Administradores ni SYSTEM y tiene contenido: no es de fiar. Muévela o bórrala y vuelve a instalar.`
          : `${dataDir} ya existe, no es de un despliegue de KrakenOS y tiene contenido: muévela o bórrala y vuelve a instalar.`,
      );
    await fs.rmdir(dataDir);
    existe = false;
  }
  // Con la carpeta ya existente (servicio parado por PREINSTALL), los enlaces se buscan ANTES de tocar
  // ninguna ACL: el servicio puede crear junctions y el cambio de la raíz se propaga hacia abajo.
  if (existe) await sinEnlaces(fs, dataDir);
  // Sin `recursive`: si alguien la recrea entre medias, mkdir falla en vez de adoptarla.
  if (!existe) await fs.mkdir(dataDir);

  // Primero la ACL restrictiva y su comprobación; nada se escribe ni se marca antes. `%ProgramData%`
  // deja a cualquier usuario crear dentro de una carpeta recién hecha hasta que se le quita la herencia.
  // El servicio aún no existe en una instalación nueva y icacls no puede mapear su SID: su permiso va
  // en `grantServiceAccess`, tras instalarlo (en una actualización ya lo tiene y se acepta).
  const sidServicio = virtualAccountSid(SERVICE);
  const rehecha = await asegurarAcl(run, dataDir, BASE, { [sidServicio]: SERVICIO_EN_RAIZ });

  // Lo que hubiera dentro NO es de fiar: algo plantado en la ventana entre mkdir y la ACL, o en una
  // carpeta previa. Una carpeta nueva tiene que estar vacía; una previa, sin enlaces ni junctions.
  let hijos = [];
  if (!existe) {
    if ((await fs.readdir(dataDir)).length > 0)
      throw new Error(
        `${dataDir} tiene contenido que no puso el instalador (alguien escribió en ella mientras se creaba): revísala, bórrala y vuelve a instalar.`,
      );
  } else {
    await sinEnlaces(fs, dataDir);
    // Lo que ya hay dentro (sin enlaces: comprobado) vuelve a heredar de la raíz ya restringida, UNO A
    // UNO y sin `ca\` ni `tls\`: con un `datos\*` esas dos heredarían de la raíz (donde el servicio
    // modifica) hasta que se les aplicara su propia ACL. Si la raíz hubo que rehacerla (otro la tocó o
    // era ajena), también se le quita el dueño a lo de dentro.
    hijos = await fs.readdir(dataDir);
    for (const h of hijos.filter((n) => n !== 'ca' && n !== 'tls')) {
      await ok(run, 'icacls', [join(dataDir, h), '/reset', '/T', '/L']);
      if (rehecha) await ok(run, 'icacls', [join(dataDir, h), '/setowner', ADMINS, '/T', '/L']);
    }
  }

  // La marca solo tras la ACL verificada y la carpeta limpia: es lo que distingue «mía» de «ajena».
  await ok(run, 'reg.exe', [
    'add',
    MARCA_HKLM,
    '/v',
    'DataDir',
    '/t',
    'REG_SZ',
    '/d',
    dataDir,
    '/f',
  ]);

  for (const sub of ['keys', 'logs']) await fs.mkdir(join(dataDir, sub), { recursive: true });
  // ca\: solo SYSTEM y Administradores; tls\: el servicio lee pero no escribe. Su ACL se fija de una vez
  // (protegida) y SOLO después lo que tuvieran dentro hereda de ellas.
  for (const [sub, opcionales] of [
    ['ca', {}],
    ['tls', { [sidServicio]: /ReadAndExecute/ }],
  ]) {
    const dir = join(dataDir, sub);
    const tenia = hijos.includes(sub) && (await fs.readdir(dir)).length > 0;
    await fs.mkdir(dir, { recursive: true });
    // Con contenido y una ACL abierta, la clave de la CA pudo leerse (o el certificado cambiarse): se
    // anota en HKLM ANTES de cerrarla; después de cerrada ya no habría forma de saberlo.
    if (tenia && (await desviacion(run, dir, BASE, opcionales)))
      await ok(run, 'reg.exe', [
        'add',
        MARCA_HKLM,
        '/v',
        PENDIENTE,
        '/t',
        'REG_SZ',
        '/d',
        '1',
        '/f',
      ]);
    const rehechaSub = await asegurarAcl(run, dir, BASE, opcionales);
    if (tenia) {
      await ok(run, 'icacls', [join(dir, '*'), '/reset', '/T', '/L']);
      if (rehechaSub) await ok(run, 'icacls', [join(dir, '*'), '/setowner', ADMINS, '/T', '/L']);
    }
  }
  // También cuenta una marca de un intento anterior que no llegó a terminar la rotación.
  const q = await run('reg.exe', ['query', MARCA_HKLM, '/v', PENDIENTE]);
  const caExpuesta = q.code === 0 && new RegExp(`${PENDIENTE}\\s+REG_SZ`).test(q.stdout);
  return { caExpuesta };
}

/**
 * Con el servicio ya instalado (su SID resuelve): Modificar en lo que hay DENTRO de los datos y solo lectura
 * en tls\. Sobre la propia raíz, sin DELETE (listar y crear): con él podría renombrarla y plantar en su
 * lugar una junction a una carpeta suya. Dos ACE: `(OI)(CI)(IO)M` (solo hijos) y `(RX,WD,AD)` (solo la raíz).
 */
export async function grantServiceAccess({ dataDir, serviceSid, run }) {
  await ok(run, 'icacls', [dataDir, '/grant:r', `*${serviceSid}:(OI)(CI)(IO)M`]);
  await ok(run, 'icacls', [dataDir, '/grant', `*${serviceSid}:(RX,WD,AD)`]);
  await verificarAcl(run, dataDir, { ...BASE, [serviceSid]: SERVICIO_EN_RAIZ });
  const tls = join(dataDir, 'tls');
  await ok(run, 'icacls', [tls, '/grant:r', `*${serviceSid}:(OI)(CI)RX`]);
  await verificarAcl(run, tls, { ...BASE, [serviceSid]: /ReadAndExecute/ });
}

// Las dos ACE del servicio en la raíz: Modificar heredable a los hijos y, solo para la carpeta, listar y crear
// (jamás Modify, Delete ni FullControl: ni borrarla ni renombrarla).
// Derechos EXACTOS (.NET imprime `Modify, Synchronize`): «Modify» más otro derecho, o un texto que lo contenga, no valen.
const SERVICIO_EN_RAIZ = [
  /^Modify(, Synchronize)?$/,
  /^(?!.*(Modify|FullControl|Delete)).*ReadAndExecute/,
];

export const BASE = { 'S-1-5-18': /FullControl/, 'S-1-5-32-544': /FullControl/ };

export const DUENOS = ['S-1-5-18', 'S-1-5-32-544'];

/**
 * Deja `dir` como `esperadas` sin que la DACL pase NUNCA por un estado heredado o vacío: si ya está
 * bien (por SID, incluido el dueño) no la toca; si no, la sustituye de una vez (`SetAccessRuleProtection`
 * + SYSTEM y Administradores) y fija el dueño en Administradores. Un `/reset` abriría la raíz a lo que
 * herede de `C:\ProgramData` (Users) hasta quitarle la herencia, y con la DACL vacía en medio Windows
 * no propaga a los hijos que creó el servicio. `opcionales` (el servicio, en una actualización) puede
 * estar o no, pero si está tiene que llevar esos derechos. Devuelve si hubo que rehacerla.
 */
export async function asegurarAcl(run, dir, esperadas, opcionales = {}) {
  if (!(await desviacion(run, dir, esperadas, opcionales))) return false;
  const q = (v) => v.replaceAll("'", "''");
  const regla = (sid) =>
    `$s.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(` +
    `(New-Object System.Security.Principal.SecurityIdentifier('${sid}')),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))); `;
  const ps =
    `$s = New-Object System.Security.AccessControl.DirectorySecurity; $s.SetAccessRuleProtection($true, $false); ` +
    Object.keys(esperadas).map(regla).join('') +
    `[System.IO.Directory]::SetAccessControl('${q(dir)}', $s)`;
  await ok(run, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  await ok(run, 'icacls', [dir, '/setowner', ADMINS]);
  await verificarAcl(run, dir, esperadas, opcionales);
  return true;
}

export async function duenoDe(run, dir) {
  const d = dir.replaceAll("'", "''");
  const ps = `'OWNER:' + [System.IO.Directory]::GetAccessControl('${d}').GetOwner([System.Security.Principal.SecurityIdentifier]).Value`;
  const { stdout } = await ok(run, 'powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    ps,
  ]);
  return /OWNER:(\S+)/.exec(stdout)?.[1] ?? '';
}

export async function verificarAcl(run, dir, esperadas, opcionales = {}) {
  const motivo = await desviacion(run, dir, esperadas, opcionales);
  if (motivo) throw new Error(`la ACL de ${dir} no quedó como se esperaba: ${motivo}`);
}

/**
 * Compara por IDENTIDAD (SIDs, no nombres traducidos): el dueño es SYSTEM o Administradores y el conjunto
 * de ACE tiene que ser exactamente `esperadas` (SID → derechos) más, si están, `opcionales`; todas Allow
 * y ninguna heredada. Una tercera ACE, aunque sea una sola, devuelve el motivo; '' si todo cuadra.
 */
async function desviacion(run, dir, esperadas, opcionales) {
  // .NET directo, sin el módulo Get-Acl (no se autocarga bajo el hook) y con los SIDs ya como SID.
  const d = dir.replaceAll("'", "''");
  const ps =
    `$a = [System.IO.Directory]::GetAccessControl('${d}'); ` +
    `'OWNER:' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; ` +
    `$a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { ` +
    `$_.IdentityReference.Value + '|' + $_.FileSystemRights + '|' + $_.AccessControlType + '|' + $_.IsInherited }`;
  const { stdout } = await ok(run, 'powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    ps,
  ]);
  const lineas = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const dueno = lineas.find((l) => l.startsWith('OWNER:'))?.slice(6);
  if (!dueno || !DUENOS.includes(dueno)) return `dueño inesperado «${dueno ?? 'ilegible'}»`;
  const permitidas = { ...esperadas, ...opcionales };
  // Un SID puede llevar varias ACE (la del servicio en la raíz son dos): cada una consume un patrón distinto.
  const libres = Object.fromEntries(Object.entries(permitidas).map(([k, v]) => [k, [v].flat()]));
  const vistos = new Set();
  for (const f of lineas.filter((l) => !l.startsWith('OWNER:')).map((l) => l.split('|'))) {
    const [sid, derechos, tipo, heredada] = f;
    const patrones = libres[sid];
    const i = patrones?.findIndex((re) => re.test(derechos)) ?? -1;
    const motivo =
      f.length !== 4
        ? `salida ilegible «${f.join('|')}»`
        : !patrones || patrones.length === 0
          ? `ACE inesperada de ${sid}`
          : tipo !== 'Allow' || heredada !== 'False' || i < 0
            ? `ACE de ${sid} distinta de la esperada (${derechos}, ${tipo}, heredada: ${heredada})`
            : '';
    if (motivo) return motivo;
    patrones?.splice(i, 1);
    vistos.add(sid);
  }
  const falta = Object.keys(esperadas).filter((sid) => !vistos.has(sid) || libres[sid]?.length);
  return falta.length > 0 ? `falta ${falta.join(', ')}` : '';
}

/** Recorre sin seguir enlaces y lanza ante cualquier enlace simbólico o junction. */
export async function sinEnlaces(fs, dir) {
  for (const nombre of await fs.readdir(dir)) {
    const ruta = join(dir, nombre);
    const st = await fs.lstat(ruta);
    if (st.isSymbolicLink())
      throw new Error(`${ruta} es un enlace o junction dentro de los datos: se rechaza.`);
    if (st.isDirectory()) await sinEnlaces(fs, ruta);
  }
}

/** El preferido si está libre; si no, el siguiente libre (hasta 50 más). */
export async function pickPort(preferred, isFree) {
  const tope = Math.min(preferred + 50, 65535);
  for (let p = preferred; p <= tope; p++) if (await isFree(p)) return p;
  throw new Error(`no hay un puerto libre entre el ${preferred} y el ${tope}`);
}

/** Cambia el `PORT` del servicio en el XML de WinSW; lanza si no lo encuentra (no se finge). */
export function withXmlPort(xml, port) {
  const re = /(<env name="PORT" value=")\d+("\s*\/>)/;
  if (!re.test(xml)) throw new Error('el XML del servicio no trae la variable PORT');
  return xml.replace(re, `$1${port}$2`);
}

/**
 * `install` → cuenta virtual → `sidtype` → `start`. Un servicio que ya existe (actualizar) se da de baja y
 * se vuelve a registrar: WinSW fija en `install` las acciones ante fallo y el arranque retrasado, y un XML
 * nuevo no las cambiaría de otro modo. La cuenta y el permiso sobre los datos se reponen justo después.
 */
export async function installService({ serviceExe, run, antesDeArrancar, sleep = dormir }) {
  const q = await run('sc.exe', ['query', SERVICE]);
  if (q.code !== NO_EXISTE) {
    if (q.code !== 0) throw new Error(`sc.exe query ${SERVICE} salió con ${q.code}`);
    await uninstallService({ serviceExe, run, sleep });
    // Windows puede dejarlo «marcado para borrarse» unos instantes; instalar encima daría 1072.
    for (let i = 0; (await run('sc.exe', ['query', SERVICE])).code !== NO_EXISTE; i++) {
      if (i >= 40)
        throw new Error(
          `el servicio ${SERVICE} sigue registrado (marcado para borrarse): reinicia el equipo y vuelve a instalar`,
        );
      await sleep(500);
    }
  }
  await ok(run, serviceExe, ['install']);
  try {
    await ok(run, 'sc.exe', ['config', SERVICE, 'obj=', `NT SERVICE\\${SERVICE}`]);
    await ok(run, 'sc.exe', ['sidtype', SERVICE, 'unrestricted']);
  } catch (e) {
    // WinSW lo registra como LocalSystem y en automático: sin la cuenta virtual, el siguiente arranque
    // correría el agente como SYSTEM. Se da de baja (aún no arrancó) y se relanza el error original.
    await run(serviceExe, ['uninstall']).catch(() => {});
    throw e;
  }
  await antesDeArrancar?.();
  await ok(run, serviceExe, ['start']);
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/** Para el servicio y espera a `STOPPED`; no hace nada si no existe. */
export async function stopService({ serviceExe, run, sleep = dormir, timeoutMs = 60000 }) {
  const q = await run('sc.exe', ['query', SERVICE]);
  if (q.code === NO_EXISTE || estado(q.stdout) === 1) return;
  await run(serviceExe, ['stop']); // si ya estaba parándose devuelve error: manda el sondeo
  const limite = Date.now() + timeoutMs;
  for (;;) {
    const s = await run('sc.exe', ['query', SERVICE]);
    if (s.code === NO_EXISTE || estado(s.stdout) === 1) return;
    if (Date.now() >= limite) throw new Error(`el servicio ${SERVICE} no se detuvo a tiempo`);
    await sleep(500);
  }
}

export async function uninstallService({ serviceExe, run, sleep, timeoutMs }) {
  await stopService({ serviceExe, run, sleep, timeoutMs });
  const q = await run('sc.exe', ['query', SERVICE]);
  if (q.code !== NO_EXISTE) await ok(run, serviceExe, ['uninstall']);
}

/** Espera un 200 de `/health/ready`; un fallo de conexión cuenta como «todavía no». */
export async function waitHealthy(port, timeoutMs, get, { intervalMs = 1000, https = false } = {}) {
  const url = `${https ? 'https' : 'http'}://127.0.0.1:${port}/health/ready`;
  const limite = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await get(url)) === 200) return;
    } catch {
      /* aún no escucha */
    }
    if (Date.now() >= limite)
      throw new Error(
        `el servicio no respondió en el puerto ${port} en ${Math.round(timeoutMs / 1000)} s; mira %ProgramData%\\KrakenOS\\logs`,
      );
    await dormir(intervalMs);
  }
}

/** Nombre corto del equipo, saneado como `local_hostname` de Linux y `crypto/local-ca.ts`. */
export function localHostname(raw) {
  const h = String(raw ?? '')
    .split('.')[0]
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
  return h || 'krakenos';
}

/** `https://<host>[:<puerto>]`; el 443 es el de https y no se escribe (como `https_origin` de Linux). */
const httpsOrigin = (host, port) => (port === 443 ? `https://${host}` : `https://${host}:${port}`);

/** Thumbprint de la CA anotado en HKLM (lo escribe el instalador; el servicio no puede). */
async function caThumbprintRegistrado(run) {
  const q = await run('reg.exe', ['query', MARCA_HKLM, '/v', 'CaThumbprint']);
  return /CaThumbprint\s+REG_SZ\s+([0-9A-Fa-f]{40})/.exec(q.stdout)?.[1];
}

/** Quita una CA de Root. «No estaba» (CRYPT_E_NOT_FOUND, 0x80092004) es lo que se quería; otro error, no. */
async function quitarDeRoot(run, thumbprint) {
  const d = await run('certutil', ['-delstore', 'Root', thumbprint]);
  if (
    d.code !== 0 &&
    !/80092004|2146885628|not found|no se encuentra|no se encontr/i.test(`${d.code} ${d.stdout}`)
  )
    throw new Error(
      `certutil -delstore Root ${thumbprint} salió con ${d.code}: ${d.stdout.trim().slice(-200)}`,
    );
}

/**
 * HTTPS con la CA local, como `setup_tls_local` de Linux. Una CA que ya existe en `ca\` NO se recrea
 * (`local-ca.js` la conserva): reinstalar con datos conservados reimporta la MISMA y los móviles que
 * ya la confían siguen confiando. Si falla, la instalación falla: sin HTTPS no hay PWA, push ni passkeys.
 * Antes de que `local-ca.js` escriba la clave de la CA, `ca\` se verifica por SID exacto (solo SYSTEM y
 * Administradores): jamás una clave en una carpeta que el servicio pueda modificar.
 */
export async function setupTls({
  installDir,
  dataDir,
  hostname,
  port,
  run,
  fs,
  setKey,
  rotarCa = false,
}) {
  const ca = join(dataDir, 'ca');
  const tls = join(dataDir, 'tls');
  const envPath = join(dataDir, '.env');
  await verificarAcl(run, ca, BASE);
  await verificarAcl(run, tls, BASE, { [virtualAccountSid(SERVICE)]: /ReadAndExecute/ });

  // Una CA cuya carpeta estaba abierta no se adopta: se quita de la confianza de la máquina (por el
  // thumbprint de HKLM, que el servicio no escribe) y se borra para que `local-ca.js` genere otra.
  if (rotarCa) {
    const viejo = await caThumbprintRegistrado(run);
    if (viejo) await quitarDeRoot(run, viejo);
    for (const f of [
      join(ca, 'krakenos-ca-key.pem'),
      join(ca, 'krakenos-ca.pem'),
      join(tls, 'krakenos-ca.pem'),
      join(tls, 'agent-key.pem'),
      join(tls, 'agent-cert.pem'),
    ])
      await fs.rm(f, { force: true });
  }

  await ok(
    run,
    join(installDir, 'node', 'node.exe'),
    [join(installDir, 'app', 'agent', 'dist', 'local-ca.js')],
    {
      env: { KRAKENOS_HOSTNAME: hostname, KRAKENOS_CERTS_DIR: tls, KRAKENOS_KEYS_DIR: ca },
    },
  );

  // `local-ca.js` deja el certificado público en tls\; se importa una copia de ca\ (la carpeta más cerrada).
  const caPem = join(tls, 'krakenos-ca.pem');
  const pem = await fs.readFile(caPem, 'utf8').catch(() => {
    throw new Error(`local-ca.js no dejó ${caPem}`);
  });
  const caCopia = join(ca, 'krakenos-ca.pem');
  // El certificado que se confía tiene que ser el de la clave guardada en ca\ (carpeta cerrada): lo que
  // haya en tls\ por sí solo no prueba nada.
  const cert = new X509Certificate(pem);
  const claveCa = await fs.readFile(join(ca, 'krakenos-ca-key.pem'), 'utf8').catch(() => '');
  const spki = (k) => k.export({ type: 'spki', format: 'der' });
  let casan = false;
  try {
    casan = spki(cert.publicKey).equals(spki(createPublicKey(createPrivateKey(claveCa))));
  } catch {
    /* clave ilegible: no casa */
  }
  if (!casan)
    throw new Error(
      `${caPem} no corresponde a la clave de ${join(ca, 'krakenos-ca-key.pem')}: no se confía. Borra ambos para regenerar la CA.`,
    );
  await fs.writeFile(caCopia, pem);
  const thumbprint = cert.fingerprint.replaceAll(':', '');
  await ok(run, 'certutil', ['-addstore', '-f', 'Root', caCopia]);
  // Si HKLM anotaba otra CA (la carpeta ca\\ se vació y se generó una nueva), la vieja se quita de Root
  // ANTES de sobrescribir la anotación: si algo falla aquí, HKLM sigue señalándola y el reintento la quita.
  if (!rotarCa) {
    const previo = await caThumbprintRegistrado(run);
    if (previo && previo.toUpperCase() !== thumbprint.toUpperCase())
      await quitarDeRoot(run, previo);
  }
  // En HKLM y no en un fichero de datos: el desinstalador, elevado, no debe fiarse de algo que escribe el servicio.
  await ok(run, 'reg.exe', [
    'add',
    MARCA_HKLM,
    '/v',
    'CaThumbprint',
    '/t',
    'REG_SZ',
    '/d',
    thumbprint,
    '/f',
  ]);

  // La renovación (SYSTEM) lee esto, no el `.env`.
  await fs.writeFile(
    join(ca, 'tls.json'),
    `${JSON.stringify({ hostname, certsDir: tls, keysDir: ca })}\n`,
  );

  const origin = httpsOrigin(`${hostname}.local`, port);
  let env = await leerEnvOpcional(fs, envPath);
  for (const [k, v] of [
    ['HTTPS_ENABLED', 'true'],
    ['TLS_CERT_PATH', join(tls, 'agent-cert.pem')],
    ['TLS_KEY_PATH', join(tls, 'agent-key.pem')],
    ['TLS_CA_CERT_PATH', caPem],
    ['WEB_ORIGIN', origin],
    ['WEBAUTHN_RP_ID', `${hostname}.local`],
    ['WEBAUTHN_ORIGIN', origin],
  ])
    env = setKey(env, k, v);
  await escribirEnv(fs, envPath, env);
  // La rotación terminó (CA nueva importada, la vieja fuera de Root): ya no hay nada pendiente.
  if (rotarCa) await ok(run, 'reg.exe', ['delete', MARCA_HKLM, '/v', PENDIENTE, '/f']);
  return { origin, thumbprint, rotada: rotarCa };
}

/**
 * `window.json` (`{ origin }`): lo único de los datos que lee `Users` (la ventana, sin elevar). Sin
 * herencia, para que el servicio tampoco pueda reescribirlo y redirigir la ventana. Si el servicio plantó
 * un enlace con ese nombre, se borra y se crea con `wx`: el instalador elevado no escribe a través de él.
 */
export async function writeWindowJson({ dataDir, origin, run, fs }) {
  const f = join(dataDir, 'window.json');
  // Se prepara en ca\ (cerrada al servicio) con su ACL ya puesta y se renombra a su sitio: la entrada del
  // servicio se sustituye sin escribir a través de ella y el fichero nunca hereda el Modificar de la raíz.
  const t = join(dataDir, 'ca', 'window.json.tmp');
  await fs.rm(t, { force: true });
  await fs.writeFile(t, `${JSON.stringify({ origin })}\n`, { flag: 'wx' });
  await ok(run, 'icacls', [
    t,
    '/grant:r',
    '*S-1-5-18:(F)',
    `${ADMINS}:(F)`,
    '*S-1-5-32-545:(R)',
    '/inheritance:r',
    '/L',
  ]);
  await fs.rename(t, f);
  const st = await fs.lstat(f);
  if (st.isSymbolicLink() || st.isDirectory())
    throw new Error(`${f} no es un fichero normal tras crearlo: se rechaza.`);
}

const TOKEN_MAX = 256;
const TOKEN_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * Lee `<datos>/setup-token` (lo escribe el servicio; el instalador va elevado). El fichero es del servicio:
 * solo se lee si es normal (ni enlace ni junction: `lstat` no los sigue), de ≤256 bytes y con un solo
 * enlace duro, y se abre por la ruta tras comprobarlo. Nunca lanza por el contenido: devuelve `null` y
 * `warn` recibe solo la ruta, jamás el contenido.
 */
export async function readSetupToken({
  file,
  waitMs,
  fs,
  warn = () => {},
  sleep = dormir,
  intervalMs = 250,
}) {
  let st = null;
  for (let t = 0; ; t += intervalMs) {
    st = await fs.lstat(file).catch(() => null);
    if (st || t >= waitMs) break;
    await sleep(intervalMs);
  }
  if (!st) return null;
  const rechazo = () => {
    warn(`${file} no es un fichero normal de un token de setup: no se lee`);
    return null;
  };
  if (st.isSymbolicLink() || !st.isFile() || st.size > TOKEN_MAX) return rechazo();
  let h;
  let texto;
  try {
    h = await fs.open(file, 'r');
    const fst = await h.stat();
    if (!fst.isFile() || fst.nlink > 1 || fst.size > TOKEN_MAX) return rechazo();
    const buf = Buffer.alloc(TOKEN_MAX + 1);
    const { bytesRead } = await h.read(buf, 0, TOKEN_MAX + 1, 0);
    if (bytesRead > TOKEN_MAX) return rechazo();
    texto = buf.toString('utf8', 0, bytesRead).trim();
  } catch {
    return rechazo();
  } finally {
    await h?.close().catch(() => {});
  }
  return TOKEN_RE.test(texto) ? texto : rechazo();
}

/** Tarea semanal como SYSTEM: el `.mjs` sale de `Program Files`; la carpeta de datos solo viaja de argumento. */
export async function registerRenewalTask({ installDir, dataDir, run }) {
  const tr = `"${join(installDir, 'node', 'node.exe')}" "${join(installDir, 'installer', 'renew-tls.mjs')}" "${dataDir}"`;
  await ok(run, 'schtasks', [
    '/Create',
    '/TN',
    '\\KrakenOS\\RenovarTLS',
    '/SC',
    'WEEKLY',
    '/ST',
    '03:30',
    '/RU',
    'SYSTEM',
    '/TR',
    tr,
    '/F',
  ]);
}

const PS = ['-NoProfile', '-NonInteractive', '-Command'];
// Sin reglas previas, `Remove-NetFirewallRule -Group` falla y `-Command` saldría con 1: se busca primero.
const BORRAR_REGLAS = `$r = @(Get-NetFirewallRule -Group KrakenOS -ErrorAction SilentlyContinue); if ($r) { $r | Remove-NetFirewallRule }`;
const psq = (v) => String(v).replaceAll("'", "''");

/**
 * Cortafuegos de entrada SOLO para el perfil Privado (nunca Público, Dominio ni Any) y SOLO para el
 * `node.exe` de Program Files (`-Program`: no se abre el puerto a cualquier proceso). Con `mdns`, otra
 * regla para el UDP 5353 del respondedor de `<equipo>.local`. Idempotente: parte de borrar el grupo.
 */
export async function openFirewall({ nodeExe, port, mdns, run }) {
  const ps = (cmd) => ok(run, 'powershell.exe', [...PS, `$ErrorActionPreference='Stop'; ${cmd}`]);
  await ps(BORRAR_REGLAS);
  const regla = (nombre, proto, puerto) =>
    `New-NetFirewallRule -DisplayName '${nombre}' -Group KrakenOS -Direction Inbound -Action Allow ` +
    `-Profile Private -Protocol ${proto} -LocalPort ${puerto} -Program '${psq(nodeExe)}' | Out-Null`;
  await ps(regla(`KrakenOS (TCP ${port})`, 'TCP', port));
  if (mdns) await ps(regla('KrakenOS mDNS (UDP 5353)', 'UDP', 5353));
}

/** Red de la ruta por defecto IPv4 (la de menor métrica) y su perfil; `null` si no hay ruta o no se lee. */
export async function activeNetwork(run) {
  const script =
    `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ` +
    `$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ` +
    `Sort-Object { $_.RouteMetric + (Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4).InterfaceMetric } | ` +
    `Select-Object -First 1; ` +
    `if ($r) { $c = Get-NetConnectionProfile -InterfaceIndex $r.InterfaceIndex; ` +
    `@{ name = [string]$c.Name; interfaceIndex = [int]$r.InterfaceIndex; category = [string]$c.NetworkCategory } | ConvertTo-Json -Compress }`;
  const r = await run('powershell.exe', [...PS, script]);
  if (r.code !== 0) return null;
  try {
    const n = JSON.parse(r.stdout.trim());
    const valida = ['Public', 'Private', 'DomainAuthenticated'].includes(n.category);
    return valida && Number.isInteger(n.interfaceIndex) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Si la red activa es Pública, ofrece pasarla a Privada. En silencio NUNCA pregunta ni cambia nada.
 * `'cambiada'` · `'rechazada'` (Pública y sigue Pública) · `'no-aplica'` (Privada, Dominio o sin red).
 */
export async function offerPrivateNetwork({ net, silent, ask, run }) {
  if (net?.category !== 'Public') return 'no-aplica';
  if (silent || !(await ask(net))) return 'rechazada';
  const r = await run('powershell.exe', [
    ...PS,
    `Set-NetConnectionProfile -InterfaceIndex ${Number(net.interfaceIndex)} -NetworkCategory Private`,
  ]);
  return r.code === 0 ? 'cambiada' : 'rechazada';
}

/**
 * Diálogo de Windows (WinForms, con un dueño TopMost para que no quede detrás del instalador). El texto
 * viaja por el entorno, no por la línea de comandos. Devuelve si se pulsó «Sí» (o «Aceptar»).
 */
export async function showDialog({ run, title, text, yesNo }) {
  const r = await run(
    'powershell.exe',
    [
      ...PS,
      `Add-Type -AssemblyName System.Windows.Forms; ` +
        `$f = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }; ` +
        `$b = [System.Windows.Forms.MessageBox]::Show($f, $env:KR_TEXTO, $env:KR_TITULO, '${yesNo ? 'YesNo' : 'OK'}', '${yesNo ? 'Question' : 'Information'}'); ` +
        `if ($b -eq 'Yes' -or $b -eq 'OK') { exit 0 } else { exit 3 }`,
    ],
    { env: { KR_TEXTO: text, KR_TITULO: title } },
  );
  return r.code === 0;
}

const TAREA_RENOVAR =
  `$s = New-Object -ComObject Schedule.Service; $s.Connect(); ` +
  `try { $f = $s.GetFolder('\\KrakenOS') } catch { exit 0 }; ` +
  `foreach ($t in $f.GetTasks(1)) { $f.DeleteTask($t.Name, 0) }; $s.GetFolder('\\').DeleteFolder('KrakenOS', 0)`;

/** Quita la clave de HKLM entera o un valor; lo que no existe no es un error, un fallo al borrar lo que existe, sí. */
export async function quitarMarca(run, valor) {
  const args = valor ? ['/v', valor] : [];
  const q = await run('reg.exe', ['query', MARCA_HKLM, ...args]);
  if (q.code === 0) await ok(run, 'reg.exe', ['delete', MARCA_HKLM, ...args, '/f']);
}

/**
 * Escribe el `.env` desde el proceso elevado: si ya existe y es un enlace (simbólico, junction) o tiene más de
 * un enlace duro, se aborta, porque escribir a través de él sobrescribiría un fichero ajeno.
 */
async function escribirEnv(fs, ruta, texto) {
  const st = await fs.lstat(ruta).catch((e) => {
    if (e?.code === 'ENOENT') return null;
    throw e;
  });
  if (st?.isSymbolicLink())
    throw new Error(`${ruta} es un enlace simbólico o junction: no se escribe a través de él.`);
  if (st && (!st.isFile() || st.nlink > 1))
    throw new Error(
      `${ruta} no es un fichero normal o es un enlace duro: no se escribe a través de él.`,
    );
  await fs.writeFile(ruta, texto);
}

/** Solo «no existe» vale como `.env` vacío: cualquier otro fallo (EBUSY, EPERM…) no debe reescribirlo con menos claves. */
const leerEnvOpcional = (fs, ruta) =>
  fs.readFile(ruta, 'utf8').catch((e) => {
    if (e?.code === 'ENOENT') return '';
    throw e;
  });

export const normRuta = (p) =>
  String(p).replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();

/**
 * Borra `ruta` SIN seguir enlaces: un enlace simbólico o una junction se quita ella misma (`unlink`, o
 * `rmdir` si el SO lo exige) y nunca se desciende por ella. Es lo que `RMDir /r` de NSIS y `rm -r` no
 * garantizan. `lstat` no basta: Node no ve como enlace una junction cuyo destino es `\\??\\Volume{GUID}\\…`,
 * así que antes de descender a una carpeta su `realpath` (que resuelve cualquier punto de reanálisis) debe
 * ser `<realpath del padre>\<nombre>`; si no, se quita solo el punto (`rmdir`) y no se baja.
 * `conservar` son nombres de la raíz que se dejan (solo se aplica al primer nivel).
 * shortcut: queda una carrera entre el `realpath` y el `readdir` (cambiar una carpeta ya comprobada por una
 * junction); el servicio ya está desinstalado cuando se purga, y solo la ganaría un proceso huérfano suyo.
 */
export async function removeTree(ctx, ruta, conservar = [], padreReal) {
  const { fs } = ctx;
  const raiz = padreReal === undefined;
  const st = await fs.lstat(ruta).catch((e) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!st) {
    // Una entrada que `readdir` listó no puede «no existir»: Node da ENOENT en `lstat` para una junction por
    // volumen que no logra seguir. Si aún figura en su carpeta, se quita como punto de reanálisis.
    if (!raiz) await quitarPunto(ctx, ruta, 'lstat: ENOENT pero listada', false);
    return;
  }
  const enlace = st.isSymbolicLink();
  if (enlace || !st.isDirectory()) {
    await quitarPunto(ctx, ruta, `lstat: enlace=${enlace}, carpeta=${st.isDirectory()}`, false);
    return;
  }
  const real = await fs.realpath(ruta);
  const esperada = join(padreReal ?? (await fs.realpath(dirname(ruta))), basename(ruta));
  if (normRuta(real) !== normRuta(esperada)) {
    // Punto de reanálisis que Node no ve como enlace: solo él, sin bajar.
    await quitarPunto(ctx, ruta, `realpath: ${real}`, true);
    return;
  }
  for (const n of await fs.readdir(ruta)) {
    if (raiz && conservar.includes(n)) continue;
    await removeTree(ctx, join(ruta, n), conservar, real);
  }
  if (!(raiz && conservar.length > 0))
    await fs.rmdir(ruta).catch(async (e) => {
      // Dice qué queda dentro: sin eso un ENOTEMPTY no deja saber qué entrada no se pudo quitar.
      const quedan = await fs.readdir(ruta).catch(() => []);
      throw new Error(`${e.message} (quedan: ${quedan.join(', ') || 'nada'})`);
    });
}

/**
 * Quita UNA entrada que es (o puede ser) un enlace, sin tocar su destino, y comprueba que se fue: `unlink`,
 * luego `rmdir` y, si Node no pudo (junction con destino por volumen), `Directory.Delete` no recursivo de PowerShell, que quita la junction
 * y no sigue el destino. Si aun así queda, falla nombrándola.
 */
async function quitarPunto({ fs, run }, ruta, info, esCarpeta) {
  // `lstat` solo no basta (da ENOENT para esa junction): también debe dejar de figurar en su carpeta.
  const hecho = async () =>
    (await fs.lstat(ruta).catch(() => null)) === null &&
    !(await fs.readdir(dirname(ruta)).catch(() => [])).includes(basename(ruta));
  if (await hecho()) return;
  const intentos = esCarpeta ? ['rmdir', 'unlink'] : ['unlink', 'rmdir'];
  for (const op of intentos) {
    await fs[op](ruta).catch(() => {});
    if (await hecho()) return;
  }
  // La ruta la puede nombrar el servicio (Modificar en <datos>): va por el entorno del hijo, nunca en el texto del script.
  await run(
    'powershell.exe',
    [
      ...PS,
      `$p = $env:KRAKENOS_RUTA; try { [System.IO.Directory]::Delete($p, $false) } catch { [System.IO.File]::Delete($p) }`,
    ],
    { env: { KRAKENOS_RUTA: ruta } },
  );
  if (!(await hecho())) throw new Error(`no se pudo quitar ${ruta} (${info})`);
}

// Lo que NSIS borra él (o no puede borrar aún: `node.exe` y `post-install.mjs` están en marcha).
const LO_DE_NSIS = [
  'node',
  'installer',
  'uninstall.exe',
  'krakenos-window.exe',
  'install-error.log',
];

/**
 * Desinstalación (la lanza PREUNINSTALL, elevada, antes de que NSIS borre ficheros: un `node.exe` vivo
 * bloquearía `Program Files\KrakenOS\node`). Cada paso tolera «ya no existe», así que repetirla da 0, y un
 * fallo no impide los demás: se reportan todos al final. Con `update` (actualizar encima) solo se para el
 * servicio: ni servicio registrado, ni regla, ni CA, ni datos se tocan. El thumbprint de la CA sale de HKLM
 * (lo escribe el instalador), nunca de la carpeta de datos, que el servicio puede modificar. Con datos
 * conservados se queda en HKLM lo que los identifica como de KrakenOS (`DataDir`, y `CaPendienteRotar` si
 * hay una rotación sin terminar): sin eso, reinstalar encima de ellos se rechazaría por «carpeta ajena».
 */
export async function uninstallAll({
  run,
  fs,
  dataDir,
  serviceExe,
  installDir,
  programFiles,
  purgeData = false,
  update = false,
  removeLinks,
  log = () => {},
  lang = 'es',
  sleep,
  timeoutMs,
  adminDir = adminDirOf(dirname(dataDir)),
}) {
  if (update) return stopService({ serviceExe, run, sleep, timeoutMs });
  const fallos = [];
  const paso = async (nombre, f) => {
    try {
      await f();
      return true;
    } catch (e) {
      fallos.push(`${nombre}: ${e.message}`);
      return false;
    }
  };
  // Antes de quitar nada: la marca de HKLM es lo que dice que la carpeta es de KrakenOS.
  const esMia = purgeData && (await hayMarca(run, 'DataDir', dataDir));

  await paso('servicio', () => uninstallService({ serviceExe, run, sleep, timeoutMs }));
  await paso('cortafuegos', () =>
    ok(run, 'powershell.exe', [...PS, `$ErrorActionPreference='Stop'; ${BORRAR_REGLAS}`]),
  );
  const caOk = await paso('CA', async () => {
    const thumbprint = await caThumbprintRegistrado(run);
    if (thumbprint) await quitarDeRoot(run, thumbprint);
  });
  await paso('tarea', () =>
    ok(run, 'powershell.exe', [...PS, `$ErrorActionPreference='Stop'; ${TAREA_RENOVAR}`]),
  );
  // Las tareas ya cayeron con la carpeta `\KrakenOS`: nada ejecuta ya lo de `bin\`. Solo con la marca de HKLM.
  await paso('administración', async () => {
    if (!(await hayMarca(run, 'AdminDir', adminDir))) return;
    await removeTree({ fs, run }, adminDir);
    await quitarMarca(run, 'AdminDir');
  });
  await paso('enlaces', async () => void (await removeLinks?.()));
  // Lo que NSIS no lista (p. ej. una junction plantada) se quita sin seguirla; si algo falló antes, se deja para diagnosticar.
  // Solo en la carpeta propia (`/D=` deja elegir cualquier subcarpeta de Program Files: vaciar `Common Files` no).
  if (installDir && fallos.length === 0) {
    if (programFiles && normRuta(installDir) === normRuta(join(programFiles, 'KrakenOS')))
      await paso('programa', () => removeTree({ fs, run }, installDir, LO_DE_NSIS));
    else log(msg(lang, 'programaAjeno', installDir));
  }
  // Los datos van ANTES que la marca de HKLM: si el borrado falla a medias, la marca sigue y el reintento
  // vuelve a purgar (sin ella saldría con 0 dejando los datos y la reinstalación los rechazaría como ajenos).
  let datosOk = true;
  if (purgeData) {
    if (esMia) datosOk = await paso('datos', () => removeTree({ fs, run }, dataDir));
    else log(msg(lang, 'datosAjenos', dataDir));
  } else log(msg(lang, 'datosConservados', dataDir));
  // La versión es solo informativa (anti-downgrade de la próxima instalación): no sobrevive a la desinstalación.
  await paso('versión', () => quitarMarca(run, 'Version'));
  // Sin haber podido quitar la CA, su thumbprint se queda: es lo único que permite reintentarlo.
  if (caOk)
    await paso('registro', () =>
      quitarMarca(run, purgeData && datosOk ? undefined : 'CaThumbprint'),
    );
  if (fallos.length > 0) throw new Error(fallos.join('; '));
}

/** Instalación completa. Cualquier fallo se propaga: el CLI sale con código distinto de 0. */
export async function runInstall(d) {
  const { installDir, dataDir, run, fs, isFree, get, setKey, log } = d;
  const lang = d.lang ?? 'es';
  // Valida ANTES de tocar nada: va a `reg.exe` como argumento y NSIS la pasa por la línea de órdenes.
  if (typeof d.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+~-]{0,63}$/.test(d.version))
    throw new Error(`versión del paquete ausente o no válida: ${JSON.stringify(d.version)}`);
  const serviceExe = join(installDir, 'service', 'KrakenOS-service.exe');
  const xmlPath = join(installDir, 'service', 'KrakenOS-service.xml');
  const envPath = join(dataDir, '.env');

  const { caExpuesta } = await prepareDataDir({ dataDir, run, fs });
  // Carpeta solo de administradores (nada que el servicio pueda modificar): lo que ejecuta SYSTEM al actualizar.
  const adminDir = d.adminDir ?? adminDirOf(dirname(dataDir));
  await prepareAdminDir({ adminDir, run, fs });

  // Al actualizar se parte del puerto que ya tenía el .env, para no cambiarlo sin motivo.
  const previo = await leerEnvOpcional(fs, envPath);
  const m = /^PORT=(\d{1,5})\s*$/m.exec(previo);
  const preferido = m ? Number(m[1]) : 3001;

  // `HOST` y `PORT` son elección de quien instala: en una actualización el .env no se toca, salvo el
  // puerto si el que tenía está ocupado (entonces se pasa al siguiente libre y se dice).
  const creado = await d.ensureEnv(dataDir);
  const port = await pickPort(preferido, isFree);
  if (port !== preferido) log(msg(lang, 'puertoOcupado', preferido, port));
  if (creado || port !== preferido) {
    let env = await fs.readFile(envPath, 'utf8');
    if (creado) env = setKey(env, 'HOST', '0.0.0.0');
    await escribirEnv(fs, envPath, setKey(env, 'PORT', String(port)));
  }
  await fs.writeFile(xmlPath, withXmlPort(await fs.readFile(xmlPath, 'utf8'), port));

  await d.ensureKeys(dataDir);
  // HTTPS antes de arrancar: el agente lee el certificado al iniciar. El puerto es el ya elegido.
  const { origin, rotada } = await setupTls({
    rotarCa: caExpuesta,
    installDir,
    dataDir,
    hostname: localHostname(d.hostname),
    port,
    run,
    fs,
    setKey,
  });
  await writeWindowJson({ dataDir, origin, run, fs });
  await registerRenewalTask({ installDir, dataDir, run });
  const nodeTarea = await installTaskNode({ installDir, adminDir, fs });
  await installService({
    serviceExe,
    run,
    // El SID del servicio solo resuelve con el servicio instalado y aún sin arrancar.
    antesDeArrancar: async () => {
      const serviceSid = virtualAccountSid(SERVICE);
      await grantServiceAccess({ dataDir, serviceSid, run });
      await denyServiceDelete({ dataDir, serviceSid, run, fs });
      await grantStateAccess({ adminDir, serviceSid, run });
      await registerUpdateTasks({ installDir, adminDir, nodeExe: nodeTarea, serviceSid, run });
    },
  });
  await waitHealthy(port, d.healthTimeoutMs ?? 120000, get, {
    intervalMs: d.intervalMs,
    https: true,
  });
  // Con el servicio ya sano: una instalación fallida no deja anotada una versión que no llegó a funcionar.
  await ok(run, 'reg.exe', [
    'add',
    MARCA_HKLM,
    '/v',
    'Version',
    '/t',
    'REG_SZ',
    '/d',
    d.version,
    '/f',
  ]);
  // El .exe que se acaba de ejecutar se guarda para la vuelta atrás: solo con una ruta absoluta a un .exe.
  if (d.installerPath !== undefined) {
    if (win32.isAbsolute(d.installerPath) && /\.exe$/i.test(d.installerPath))
      // Guardarlo no es crítico: sin él solo falta la vuelta atrás, y eso no justifica abortar una instalación sana.
      await keepInstaller({ exePath: d.installerPath, version: d.version, adminDir, fs }).catch(
        (e) =>
          log(
            `No se pudo guardar el instalador (${e?.message ?? e}): la vuelta atrás de una actualización quedará sin instalador guardado.`,
          ),
      );
    else log(`--installer ignorado (no es una ruta absoluta a un .exe): ${d.installerPath}`);
  }
  log(msg(lang, 'listo', port));
  log(msg(lang, 'tlsListo', origin));
  if (rotada) log(msg(lang, 'caRotada'));

  // Cortafuegos solo Privado; la red activa solo se cambia con el usuario delante (nunca en silencio).
  // En Windows `MDNS_RESPONDER=auto` (o sin poner) es activo; solo `off` lo apaga.
  const envFinal = await fs.readFile(envPath, 'utf8').catch(() => '');
  await openFirewall({
    nodeExe: join(installDir, 'node', 'node.exe'),
    port,
    mdns: !/^MDNS_RESPONDER=off\s*$/m.test(envFinal),
    run,
  });
  log(msg(lang, 'cortafuegosListo', port));
  const interactive = d.interactive ?? false;
  const net = await activeNetwork(run);
  const ask = (n) => d.ask(msg(lang, 'preguntaRedPrivada', n.name), msg(lang, 'tituloDialogo'));
  const red = await offerPrivateNetwork({ net, silent: !interactive, ask, run });
  if (red === 'cambiada') log(msg(lang, 'redCambiada', net?.name));
  else if (red === 'rechazada')
    log(msg(lang, interactive ? 'redRechazada' : 'redPublicaSilencio', net?.name));
  else if (net?.category !== 'Private') log(msg(lang, 'redNoPrivada'));
  // Solo se avisa: el plan de energía no se toca. En silencio queda la línea en el resumen, sin diálogo.
  log(msg(lang, 'energia'));
  if (interactive) await d.notify(msg(lang, 'energia'), msg(lang, 'tituloDialogo'));
  return { port };
}
