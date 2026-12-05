/**
 * Piezas de sistema de ficheros de `actualizar.mjs`: comprobar carpetas reales, copiar sin seguir enlaces
 * y escribir el estado de forma atómica. Solo `import` estáticos de `node:`.
 */
import { dirname, join } from 'node:path';

const norm = (p) =>
  String(p)
    .replaceAll('\\', '/')
    .replace(/^\/\/\?\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase();
/** Lanza si `dir` no es una carpeta real (una junction resuelve a otro sitio). */
export function carpetaReal(realpath, dir) {
  const real = (realpath.native ?? realpath)(dir);
  if (norm(real) !== norm(dir))
    throw new Error(`${dir} no es una carpeta real (resuelve a ${real})`);
}

/**
 * Copia un fichero NORMAL (no enlace, `nlink` 1, ≤ `max`) sin seguir enlaces: `lstat`, `open` y `fstat` del
 * handle con el mismo `dev`+`ino` (si lo cambiaron entre medias, se rechaza). `destino` con `wx`.
 */
export async function copiarSinEnlaces({ fs, realpath, origen, destino, max }) {
  const l = await fs.lstat(origen);
  if (!l.isFile() || l.isSymbolicLink()) throw new Error(`${origen} no es un fichero normal`);
  if (l.nlink !== 1) throw new Error(`${origen} tiene enlaces duros`);
  if (l.size > max) throw new Error(`${origen} supera ${max} bytes`);
  const h = await fs.open(origen, 'r');
  let salida;
  try {
    const s = await h.stat();
    if (s.dev !== l.dev || s.ino !== l.ino) throw new Error(`${origen} cambió mientras se abría`);
    // La carpeta padre se vuelve a comprobar con el fichero ya abierto: el servicio puede renombrarla y
    // plantar una junction entre la primera comprobación y esta lectura. El handle ya es el fichero; la
    // `lstat` de la ruta tiene que seguir siendo ese mismo fichero.
    carpetaReal(realpath, dirname(origen));
    const l2 = await fs.lstat(origen);
    if (!l2.isFile() || l2.dev !== s.dev || l2.ino !== s.ino)
      throw new Error(`${origen} cambió mientras se abría`);
    salida = await fs.open(destino, 'wx');
    const buf = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await h.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) throw new Error(`${origen} supera ${max} bytes`);
      await salida.write(buf, 0, bytesRead);
    }
    await salida.sync?.();
    return total;
  } catch (e) {
    if (salida) await fs.rm(destino, { force: true }).catch(() => {});
    throw e;
  } finally {
    await salida?.close();
    await h.close();
  }
}

/** Temporal + `sync()` + `rename`: el agente nunca lee un JSON a medias. */
export async function escribirEstado(fs, estadoDir, estado) {
  const destino = join(estadoDir, 'actualizacion.json');
  const tmp = `${destino}.tmp`;
  const h = await fs.open(tmp, 'w');
  try {
    await h.writeFile(JSON.stringify(estado));
    await h.sync();
  } finally {
    await h.close();
  }
  await fs.rename(tmp, destino);
}
