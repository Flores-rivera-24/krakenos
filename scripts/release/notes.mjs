/**
 * `node scripts/release/notes.mjs <ref> <versión> <carpeta-release> > notes.md`: notas de la versión
 * generadas de los commits convencionales entre la versión anterior y <ref>, más la tabla de
 * descargas sacada de lo que hay de verdad en la carpeta (no puede desfasarse de lo adjunto).
 *
 * El generador NO traduce: los commits están en es-MX. La release se crea como BORRADOR y el dueño
 * la revisa antes de publicarla; por eso el texto de salida no lo dice.
 * Sin versión anterior sale con 1 (nunca «todo el historial»).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Cualquier guion (ASCII o tipográfico) cuenta: `US‑12` con guion no rompible también es un id interno.
const HYPHEN = '[-‐-―−]';
const ID = new RegExp(`\\bUS${HYPHEN}\\d+\\w*`, 'gi');
// Solo referencias: tras closes/fixes/…, o un #N pegado a `(`/`,`/`;`/inicio o seguido de `)`/`,`/`;`/`.`/fin,
// y nunca pegado a una palabra (`C#12` no lo es). Un `#12` a mitad de frase («el paso #12») no lo es y se conserva.
const REF_ISSUE =
  /\b(?:closes?|fixes?|resolves?|refs?)\s+#\d+\b|(?<!\w)#\d+\b(?=\s*(?:[).,;]|$))|(?<=^|[(,;]\s*)#\d+\b/gi;
// Marca que deja una referencia quitada: se borra con los espacios de delante, para que no queden huecos ni
// puntuación suelta. Un carácter de uso privado: un asunto de git no lo trae.
const MARCA = '\uE000';
const BREAKING_BODY = /^BREAKING[ -]CHANGE:/m;
const FUGA = new RegExp(`\\bUS${HYPHEN}\\d+|docs/internal`, 'i');

/** @returns {{type: string, breaking: boolean, text: string} | null} null si no queda texto. */
export function parseCommit(subject, body = '') {
  const m = /^([a-z]+)(?:\([^)]*\))?(!)?:\s*(.*)$/.exec(subject.trim());
  const [type, bang, crudo] = m ? [m[1], Boolean(m[2]), m[3]] : ['otros', false, subject];
  const breaking = bang || BREAKING_BODY.test(body);
  const text = crudo
    .replace(ID, '')
    .replace(REF_ISSUE, MARCA)
    // paréntesis que solo tenían referencias (`(ver #12)`), con o sin «ver»: se cambia por la marca, así
    // la regla de abajo ve también los puntos que lo rodeaban (`a. (ver #12).` → `a.`)
    .replace(
      new RegExp(`\\((?=[^()]*${MARCA})\\s*(?:(?:ver|v[ée]ase)\\s+)?[\\s${MARCA},;/.]*\\)`, 'g'),
      MARCA,
    )
    .replace(/\(\s*[/,;\s]*\)/g, '') // paréntesis que se quedaron sin nada
    // Un punto antes y otro después de la referencia que se juntan al quitarla: vale uno. Solo ahí: los
    // puntos suspensivos que ya traía el asunto (`espera...`) no se tocan.
    .replace(new RegExp(`\\.\\s*${MARCA}\\.`, 'g'), '.')
    .replace(new RegExp(`\\s*${MARCA}`, 'g'), '') // la referencia y sus espacios de delante
    .replace(/([,;])(\s*[,;])+/g, '$1') // `a; ; b` y `a,, b` → `a; b` y `a, b`
    // Un `.` o `)` que cierra la cláusula (no seguido de letra: `el .env` y `.NET` son palabras, no cierres).
    .replace(/[,;:]\s*(?=[.)](?!\w)|$)/g, '') // `algo, .` → `algo.`; `(x, #12)` → `(x)`; `x; .` → `x.`
    .replace(/\s+(?=[.)](?!\w))/g, '') // nunca espacio antes de un `.` o `)` que cierra
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([:,;])/g, '$1') // `foo US-3: bar` → `foo : bar` → `foo: bar`
    .replace(/^[:,;\s]+|[:,;\s]+$/g, '')
    .trim();
  return text ? { type, breaking, text } : null;
}

const FILAS = [
  [/_amd64\.deb$/, 'Debian y Ubuntu, amd64 (.deb)'],
  [/_arm64\.deb$/, 'Debian y Ubuntu, arm64 (.deb)'],
  [/\.pkg\.tar\.zst$/, 'Arch Linux y derivadas, x86_64'],
  [/-linux-x64\.tar\.gz$/, 'Portable de Linux, x64'],
  [/-linux-arm64\.tar\.gz$/, 'Portable de Linux, arm64'],
  [
    /-x64\.exe$/,
    'Instalador de Windows (64 bits): instala el servicio y la ventana de escritorio; sin firmar, ver la guía de Windows',
  ],
  [/\.spdx\.json$/, 'SBOM (SPDX) del archivo del mismo nombre'],
  [/^SHA256SUMS$/, 'Sumas de verificación'],
  [/^manifest\.json$/, 'Manifiesto que lee el actualizador'],
  [/^manifest\.json\.sig$/, 'Firma del manifiesto'],
];

const lista = (titulo, items) =>
  items.length ? `**${titulo}**\n\n${items.map((t) => `- ${t}`).join('\n')}\n\n` : '';

/** @param {{version: string, commits: (string | {subject: string, body?: string})[], assets: string[], repo?: string}} input */
export function buildNotes({ commits, assets, repo }) {
  const por = { atencion: [], feat: [], fix: [] };
  let internos = 0;
  for (const commit of commits) {
    const { subject, body } = typeof commit === 'string' ? { subject: commit } : commit;
    const c = parseCommit(subject, body);
    if (!c) continue;
    if (c.breaking) por.atencion.push(c.text);
    else if (c.type === 'feat') por.feat.push(c.text);
    else if (c.type === 'fix' || c.type === 'perf') por.fix.push(c.text);
    else internos++; // docs, test, ci, chore, refactor, build, style y lo no convencional
  }
  const visibles = por.atencion.length + por.feat.length + por.fix.length;

  let md = `## Qué cambia\n\n`;
  md += lista('Requiere atención', por.atencion);
  md += lista('Novedades', por.feat);
  md += lista('Correcciones', por.fix);
  if (!visibles) md += `Esta versión no trae cambios visibles.\n\n`;
  if (internos)
    md += `${internos} ${internos === 1 ? 'cambio interno no listado' : 'cambios internos no listados'}.\n\n`;

  md += `## Descargas\n\n| Archivo | Para |\n| --- | --- |\n`;
  for (const a of assets) {
    const fila = FILAS.find(([re]) => re.test(a));
    md += `| \`${a}\` | ${fila ? fila[1] : ''} |\n`;
  }

  md += `\n## Verificar la descarga\n\n\`\`\`bash\nsha256sum -c --ignore-missing SHA256SUMS\n\`\`\`\n\n`;
  md += `En PowerShell, calcula la suma del archivo y compárala con su línea de \`SHA256SUMS\`:\n\n\`\`\`powershell\nGet-FileHash .\\<archivo> -Algorithm SHA256\n\`\`\`\n\n`;
  md += `La suma comprueba que el archivo no se dañó al bajarlo; no es una firma y no prueba quién lo publicó.\n\n`;

  const doc = (f) => (repo ? `https://github.com/${repo}/blob/main/docs/${f}` : `docs/${f}`);
  md += `## Actualizar\n\n- Desde la app: [\`docs/updates.md\`](${doc('updates.md')}).\n`;
  md += `- Instalación y actualización de los paquetes de Linux: [\`docs/install-linux-package.md\`](${doc('install-linux-package.md')}).\n`;
  if (assets.some((a) => /-x64\.exe$/.test(a)))
    md += `- Windows: desde la 0.3.0 se actualiza desde la app (**Ajustes → Sistema → Actualizaciones**). Si tienes la 0.2.0, instala la 0.3.0 a mano una vez con el instalador; guía en [\`docs/install-windows.md\`](${doc('install-windows.md')}).\n`;
  return md;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function main([ref, version, carpeta]) {
  if (!ref || !version || !carpeta)
    throw new Error('uso: notes.mjs <ref> <versión> <carpeta-release>');
  let prev;
  try {
    prev = git(
      'describe',
      '--tags',
      '--abbrev=0',
      '--match',
      'v[0-9]*.[0-9]*.[0-9]*',
      '--exclude',
      'v*-*',
      `${ref}^`,
    ).trim();
  } catch {
    throw new Error('no hay una versión anterior de la que partir');
  }
  // %x1f separa asunto y cuerpo; -z cierra cada commit con NUL (no puede estar en un mensaje), así que un
  // cuerpo con otro carácter de control no inventa commits. El cuerpo solo sirve para detectar BREAKING CHANGE.
  const commits = git('log', '-z', '--no-merges', '--format=%s%x1f%b', `${prev}..${ref}`)
    .split('\0')
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [subject = '', body = ''] = r.split('\x1f');
      return { subject, body };
    });
  // Solo archivos: `sbom/` es una carpeta, y sus .spdx.json se suben a la release junto a los demás.
  const archivos = (dir) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name);
  const sbom = join(carpeta, 'sbom');
  const assets = [...archivos(carpeta), ...(existsSync(sbom) ? archivos(sbom) : [])].sort();
  const notas = buildNotes({ version, commits, assets, repo: process.env.GITHUB_REPOSITORY });
  // Red de seguridad: la limpieza de parseCommit puede fallar con un formato raro; esto no deja publicar.
  if (FUGA.test(notas)) {
    const culpables = commits
      .map((c) => c.subject)
      .filter((c) => FUGA.test(parseCommit(c)?.text ?? ''));
    throw new Error(
      `las notas llevarían un identificador interno; commits: ${culpables.map((c) => JSON.stringify(c)).join(', ') || '(ver la salida)'}`,
    );
  }
  process.stdout.write(notas);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
