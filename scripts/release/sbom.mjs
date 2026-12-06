/**
 * `node scripts/release/sbom.mjs <carpeta-release> <versión>`: genera un SBOM SPDX (JSON) por cada archivo de
 * la release en `<carpeta-release>/sbom/<archivo>.spdx.json`. Cada artefacto se extrae a un directorio
 * temporal según su formato (.deb, paquete de Arch, .tar.gz, instalador NSIS .exe) y `syft` escanea lo
 * extraído. Los archivos salen de `expectedAssets` (assemble.mjs). Si falta un artefacto, no se sabe
 * extraerlo o syft falla, sale con 1: no se publica a medias. Necesita `dpkg-deb`, `tar` con zstd, `7z` y `syft`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedAssets } from './assemble.mjs';

/** Orden y argumentos con los que se extrae un archivo, según su formato. */
export function extractor(nombre, origen, destino) {
  if (nombre.endsWith('.deb')) return ['dpkg-deb', ['-x', origen, destino]];
  if (nombre.endsWith('.pkg.tar.zst')) return ['tar', ['--zstd', '-xf', origen, '-C', destino]];
  if (nombre.endsWith('.tar.gz')) return ['tar', ['-xzf', origen, '-C', destino]];
  if (nombre.endsWith('.exe')) return ['7z', ['x', '-y', `-o${destino}`, origen]];
  throw new Error(`formato sin extractor: ${nombre}`);
}

function ejecutar(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] });
  if (r.error) throw new Error(`no se pudo ejecutar ${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} salió con ${r.status}`);
}

function main([dir, version]) {
  if (!dir || !version) throw new Error('uso: sbom.mjs <carpeta-release> <versión>');
  const { deb, arch, portables, windows } = expectedAssets(version);
  const hay = readdirSync(dir);
  const archs = hay.filter((n) => arch.test(n));
  if (archs.length !== 1) throw new Error(`se esperaba un .pkg.tar.zst y hay ${archs.length}`);
  const nombres = [...deb, ...archs, ...portables, ...windows];
  const faltan = nombres.filter((n) => !existsSync(join(dir, n)));
  if (faltan.length) throw new Error(`faltan archivos de la release: ${faltan.join(', ')}`);

  const out = join(dir, 'sbom');
  mkdirSync(out, { recursive: true });
  for (const n of nombres) {
    const tmp = mkdtempSync(join(tmpdir(), 'sbom-'));
    try {
      const [cmd, args] = extractor(n, join(dir, n), tmp);
      ejecutar(cmd, args);
      // `dir:` solo trae por defecto los catalogadores de lockfiles; los paquetes npm instalados (node_modules)
      // exigen añadir `javascript-package-cataloger`, o el SBOM sale sin una sola dependencia.
      ejecutar('syft', [
        'scan',
        `dir:${tmp}`,
        '--select-catalogers',
        '+javascript-package-cataloger',
        '--source-name',
        n,
        '--source-version',
        version,
        '-o',
        `spdx-json=${join(out, `${n}.spdx.json`)}`,
      ]);
      process.stdout.write(`sbom: ${n}.spdx.json\n`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
