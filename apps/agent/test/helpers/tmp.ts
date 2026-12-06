import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const creados = new Set<string>();

// Se registra al importar el helper (a nivel de fichero de test): borra al acabar el fichero.
afterAll(() => {
  for (const d of creados) rmSync(d, { recursive: true, force: true });
  creados.clear();
});

/** `mkdtempSync` en el tmp del sistema que el propio fichero de test borra al terminar. */
export function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  creados.add(d);
  return d;
}
