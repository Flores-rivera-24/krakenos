import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** `scripts/release/sbom.mjs`: cómo se extrae cada formato antes de que syft lo escanee. */

const SCRIPT = fileURLToPath(new URL('../../../../scripts/release/sbom.mjs', import.meta.url));
const { extractor } = (await import(SCRIPT)) as {
  extractor: (nombre: string, origen: string, destino: string) => [string, string[]];
};

describe('sbom.mjs · extractor', () => {
  it.each([
    ['krakenos_0.2.0_amd64.deb', 'dpkg-deb', ['-x', '/o/a.deb', '/d']],
    ['krakenos-0.2.0-1-x86_64.pkg.tar.zst', 'tar', ['--zstd', '-xf', '/o/a.deb', '-C', '/d']],
    ['krakenos-0.2.0-linux-x64.tar.gz', 'tar', ['-xzf', '/o/a.deb', '-C', '/d']],
    ['KrakenOS-Setup-0.2.0-x64.exe', '7z', ['x', '-y', '-o/d', '/o/a.deb']],
  ])('%s se extrae con %s', (nombre, cmd, args) => {
    const [c, a] = extractor(nombre, '/o/a.deb', '/d');
    expect(c).toBe(cmd);
    expect(a).toEqual(args);
  });

  it('un formato desconocido lanza en vez de escanear nada', () => {
    expect(() => extractor('krakenos.zip', '/o/x', '/d')).toThrow('formato sin extractor');
  });
});
