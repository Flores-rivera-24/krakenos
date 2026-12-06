import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Cada acción de GitHub de los workflows va fijada por SHA de commit, con su tag exacto en comentario:
 * `uses: owner/repo@<40 hex> # vX.Y.Z`. Un tag se puede mover; un SHA no (auditoría 2026-11-24, punto 3).
 */

const WORKFLOWS = fileURLToPath(new URL('../../../../.github/workflows', import.meta.url));

/** Devuelve las líneas `uses:` que no van fijadas (`@<40 hex>` seguido de `# v…`), con su número de línea. */
function usosSinFijar(texto: string): { linea: number; uso: string }[] {
  const malos: { linea: number; uso: string }[] = [];
  texto.split('\n').forEach((linea, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(linea);
    if (!m) return;
    const fijada =
      /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(m[1] ?? '') &&
      /^\s*#\s*v\d[\w.-]*\s*$/.test(m[2] ?? '');
    if (!fijada) malos.push({ linea: i + 1, uso: linea.trim() });
  });
  return malos;
}

describe('acciones de GitHub fijadas por SHA de commit', () => {
  it('el detector separa una acción fijada de una por tag (control sintético)', () => {
    const sha = 'a'.repeat(40);
    const texto = [
      `      - uses: actions/checkout@${sha} # v7`,
      '      - uses: actions/setup-node@v7',
      `      - uses: pnpm/action-setup@${sha}`,
    ].join('\n');
    expect(usosSinFijar(texto).map((x) => x.linea)).toEqual([2, 3]);
  });

  it('todos los uses: de .github/workflows/*.yml van @<40 hex> # v…', () => {
    const archivos = readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml'));
    const sinFijar: string[] = [];
    let total = 0;
    for (const f of archivos) {
      const texto = readFileSync(`${WORKFLOWS}/${f}`, 'utf8');
      total += texto.split('\n').filter((l) => /^\s*(?:-\s+)?uses:/.test(l)).length;
      for (const { linea, uso } of usosSinFijar(texto)) sinFijar.push(`${f}:${linea} ${uso}`);
    }
    // guard de tamaño: si la recolección se rompe, la lista sale vacía y el test pasaría
    expect(total, 'usos recolectados').toBeGreaterThan(20);
    expect(sinFijar, 'acciones sin fijar por SHA').toEqual([]);
  });
});
