import { describe, expect, it } from 'vitest';
// prettier-ignore
// @ts-expect-error — script de utilidad en JS puro (fuera del tsconfig del agente).
import { patchPublicKey } from '../../../../scripts/package/windows-update-fixtures.mjs';

/** La prueba de actualización de la CI de Windows sustituye la pública embebida del paquete: la parte pura. */

const DE = '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n';
const A = '-----BEGIN PUBLIC KEY-----\nBBBB\n-----END PUBLIC KEY-----\n';

describe('patchPublicKey', () => {
  it('sustituye la única aparición y deja el resto intacto', () => {
    const js = `antes\nvar K = \`${DE}\`;\ndespués\n`;
    expect(patchPublicKey(js, DE, A)).toBe(`antes\nvar K = \`${A}\`;\ndespués\n`);
  });

  it('lanza si la pública no aparece (el verificador ya no la lleva así)', () => {
    expect(() => patchPublicKey('sin clave', DE, A)).toThrow(/0 apariciones|ninguna/);
  });

  it('lanza si aparece más de una vez (no se adivina cuál sustituir)', () => {
    expect(() => patchPublicKey(`${DE} y ${DE}`, DE, A)).toThrow(/2 apariciones/);
  });
});
