/**
 * `node scripts/package/windows-update-fixtures.mjs <carpeta-paquete> <out-prueba>`: prepara lo que la prueba de
 * «actualizar por la tarea» necesita en la CI de Windows (`installer-smoke-windows.ps1 -Fixtures`):
 *  - un par ed25519 EFÍMERO en `<out-prueba>` (la pública sustituye a la embebida en
 *    `<paquete>/app/agent/dist/verify-update.js`; la privada firma los manifiestos de prueba);
 *  - los instaladores 0.0.1 y 0.0.2 sanos y el 0.0.3 ROTO (`process.exit(1);` al principio de `dist/index.js`);
 *  - `<out-prueba>/rel-<v>/` con el `.exe` y su `manifest.json(.sig)` firmado.
 * Modifica la carpeta del paquete: va DESPUÉS de construir el instalador de la release y en otra carpeta de salida, así
 * el artefacto que se sube (`out/`) nunca lleva la clave de prueba.
 */
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLAVE_PUBLICA = join(RAIZ, 'apps', 'agent', 'src', 'system', 'update-signing-key.ts');

/** Sustituye la pública `de` por `a` en el JS del verificador. Lanza si no hay EXACTAMENTE una aparición. */
export function patchPublicKey(js, de, a) {
  const partes = js.split(de);
  const n = partes.length - 1;
  if (n !== 1) {
    throw new Error(
      `se esperaba exactamente 1 aparición de la clave pública en verify-update.js y hay ${n === 0 ? '0 (ninguna)' : `${n} apariciones`}`,
    );
  }
  return partes.join(a);
}

function embebida() {
  const m = /-----BEGIN PUBLIC KEY-----[^`]+?-----END PUBLIC KEY-----\n/.exec(
    readFileSync(CLAVE_PUBLICA, 'utf8'),
  );
  if (!m) throw new Error('no se encontró la clave pública embebida en update-signing-key.ts');
  return m[0];
}

function node(args, env = {}) {
  const r = spawnSync(process.execPath, args, {
    cwd: RAIZ,
    stdio: ['ignore', 2, 2],
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error(`node ${args.join(' ')} salió con ${r.status}`);
}

function construir(paquete, out, v) {
  node([join(RAIZ, 'scripts', 'package-windows.mjs'), paquete, '--version', v, '--out', out]);
  return join(out, `KrakenOS-Setup-${v}-x64.exe`);
}

function main(argv) {
  const [paquete, out] = argv.map((p) => (p ? resolve(p) : p));
  if (!paquete || !out)
    throw new Error('uso: windows-update-fixtures.mjs <carpeta-paquete> <out-prueba>');
  mkdirSync(out, { recursive: true });

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publica = publicKey.export({ type: 'spki', format: 'pem' });
  const privada = privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(join(out, 'update-test-public.pem'), publica);
  writeFileSync(join(out, 'update-test-private.pem'), privada, { mode: 0o600 });

  const verificador = join(paquete, 'app', 'agent', 'dist', 'verify-update.js');
  writeFileSync(
    verificador,
    patchPublicKey(readFileSync(verificador, 'utf8'), embebida(), publica),
  );

  const exes = {};
  exes['0.0.1'] = construir(paquete, out, '0.0.1');
  exes['0.0.2'] = construir(paquete, out, '0.0.2');
  // La 0.0.3 arranca y muere: la prueba de la vuelta atrás.
  const index = join(paquete, 'app', 'agent', 'dist', 'index.js');
  writeFileSync(index, `process.exit(1);\n${readFileSync(index, 'utf8')}`);
  exes['0.0.3'] = construir(paquete, out, '0.0.3');

  for (const [v, exe] of Object.entries(exes)) {
    const rel = join(out, `rel-${v}`);
    mkdirSync(rel, { recursive: true });
    copyFileSync(exe, join(rel, `KrakenOS-Setup-${v}-x64.exe`));
    node(
      [
        join(RAIZ, 'scripts', 'release', 'sign-manifest.mjs'),
        rel,
        v,
        '0.0.1',
        '--plataformas',
        'win-x64',
      ],
      { UPDATE_SIGNING_KEY: privada, UPDATE_VERIFY_PUBLIC_KEY: publica },
    );
  }
  console.log(out);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`windows-update-fixtures: ${e.message}`);
    process.exit(1);
  }
}
