import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// prettier-ignore
// @ts-expect-error — script de utilidad en JS puro (fuera del tsconfig del agente).
import { actualizar, carpetaReal, copiarSinEnlaces, escribirEstado, leerPuerto, leerVersionInstalada, recuperar, recuperarTarea } from '../../../../packaging/windows/installer/actualizar.mjs';

/** Lo que corre como SYSTEM: `run`/`fs` falsos, sin red ni Windows; las rutas con `join`. */

const PD = join('C:', 'ProgramData');
const DATOS = join(PD, 'KrakenOS');
const ADMIN = join(PD, 'KrakenOS-admin');
const INST = join('C:', 'Program Files', 'KrakenOS');
const UPD = join(DATOS, 'data', 'updates');
const PRISMA = join(DATOS, 'prisma');
const ESTADO = join(ADMIN, 'estado', 'actualizacion.json');
const TRABAJO = join(ADMIN, 'actualizacion');
const NODE = join(ADMIN, 'bin', 'node-0123456789ab.exe');
const DE = '1.0.0';
const A = '1.1.0';
const exeDe = (dir: string, v: string) => join(dir, `KrakenOS-Setup-${v}-x64.exe`);
const MIB = 1024 * 1024;

interface Nodo {
  kind: 'file' | 'dir' | 'link';
  data: string;
  size: number;
  nlink: number;
  ino: number;
  mtimeMs: number;
}
interface Cfg {
  hklm: string | null;
  verifyCode: number;
  rollbackCode: number;
  instalador: { code: number | null; version?: string; timedOut?: boolean };
  anterior: { code: number; version?: string };
  sano: (() => boolean) | boolean;
  libre: number;
  /** Se ejecuta justo cuando «corre» el instalador nuevo (p. ej. poda `instaladores\`). */
  alInstalar?: () => void;
}

function montar(over: Partial<Cfg> = {}, quitar: string[] = []) {
  const ev: string[] = [];
  const cfg: Cfg = {
    hklm: DE,
    verifyCode: 0,
    rollbackCode: 0,
    instalador: { code: 0, version: A },
    anterior: { code: 0, version: DE },
    sano: true,
    libre: 100 * 1024 * MIB,
    ...over,
  };
  const nodos = new Map<string, Nodo>();
  const junctions = new Map<string, string>();
  const cambiarIno = new Set<string>();
  const rms: string[] = [];
  const ejecutados: string[] = [];
  const verifyArgs: string[][] = [];
  const hooks: { alAbrir?: (p: string) => void; trasRename?: (a: string, b: string) => void } = {};
  let ino = 1;
  const poner = (p: string, data = '', extra: Partial<Nodo> = {}) =>
    nodos.set(p, {
      kind: 'file',
      data,
      size: data.length,
      nlink: 1,
      ino: ino++,
      mtimeMs: Date.now(),
      ...extra,
    });
  for (const d of [UPD, PRISMA, TRABAJO, join(ADMIN, 'estado'), join(ADMIN, 'instaladores')])
    nodos.set(d, { kind: 'dir', data: '', size: 0, nlink: 1, ino: ino++, mtimeMs: 0 });
  poner(join(UPD, 'manifest.json'), JSON.stringify({ version: A }));
  poner(join(UPD, 'manifest.json.sig'), 'sig');
  poner(exeDe(UPD, A), 'exe-nuevo');
  poner(join(UPD, 'manifest-anterior.json'), JSON.stringify({ version: DE }));
  poner(join(UPD, 'manifest-anterior.json.sig'), 'sig');
  poner(join(PRISMA, 'dev.db.pre-update'), 'base-previa');
  poner(join(PRISMA, 'dev.db'), 'base-viva');
  poner(join(PRISMA, 'dev.db-wal'), 'wal');
  poner(exeDe(join(ADMIN, 'instaladores'), DE), 'exe-viejo');
  poner(
    join(INST, 'service', 'KrakenOS-service.xml'),
    '<service><env name="PORT" value="3011"/></service>',
  );
  for (const q of quitar) nodos.delete(q);
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const eexist = () => Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
  const hijos = (p: string) =>
    [...nodos.keys()].filter((k) => k === p || k.startsWith(p + '/') || k.startsWith(p + '\\'));
  const fs = {
    lstat: async (p: string) => {
      const n = nodos.get(p);
      if (!n) throw enoent();
      return {
        isFile: () => n.kind === 'file',
        isSymbolicLink: () => n.kind === 'link',
        isDirectory: () => n.kind === 'dir',
        nlink: n.nlink,
        size: n.size,
        mtimeMs: n.mtimeMs,
        dev: 1,
        ino: n.ino,
      };
    },
    open: async (p: string, flag: string) => {
      let n = nodos.get(p);
      if (flag === 'r') {
        if (!n) throw enoent();
      } else {
        if (flag === 'wx' && n) throw eexist();
        poner(p);
        n = nodos.get(p)!;
      }
      const nodo = n;
      const inoAbierto = n.ino;
      if (flag === 'r') hooks.alAbrir?.(p);
      let pos = 0;
      return {
        stat: async () => ({ dev: 1, ino: cambiarIno.has(p) ? inoAbierto + 99 : inoAbierto }),
        read: async (buf: Buffer, _o: number, len: number) => {
          const src = Buffer.from(nodo.data);
          const parte = src.subarray(pos, pos + len);
          parte.copy(buf);
          pos += parte.length;
          // un fichero «grande» (size inflado) sigue entregando solo sus bytes reales
          return { bytesRead: parte.length };
        },
        write: async (buf: Buffer, _o: number, n2: number) => {
          nodo.data += buf.subarray(0, n2).toString();
          nodo.size = nodo.data.length;
        },
        writeFile: async (s: string) => {
          nodo.data = s;
          nodo.size = s.length;
        },
        sync: async () => {},
        close: async () => {},
      };
    },
    readFile: async (p: string) => {
      const n = nodos.get(p);
      if (n?.kind !== 'file') throw enoent();
      return n.data;
    },
    rm: async (p: string) => {
      rms.push(p);
      for (const k of hijos(p)) nodos.delete(k);
    },
    mkdir: async (p: string) => {
      if (!nodos.has(p))
        nodos.set(p, { kind: 'dir', data: '', size: 0, nlink: 1, ino: ino++, mtimeMs: 0 });
    },
    rename: async (a: string, b: string) => {
      if (!nodos.has(a)) throw enoent();
      ev.push(`rename ${basename(a)} ${basename(b)}`);
      for (const k of hijos(a)) {
        const nuevo = b + k.slice(a.length);
        nodos.set(nuevo, nodos.get(k)!);
        nodos.delete(k);
      }
      if (b.endsWith('actualizacion.json'))
        ev.push(`estado ${JSON.parse(nodos.get(b)!.data).phase}`);
      hooks.trasRename?.(a, b);
    },
    copyFile: async (a: string, b: string, flags = 0) => {
      ev.push(`copyfile ${basename(a)} ${basename(b)}`);
      if (flags & 1 && nodos.has(b)) throw eexist(); // COPYFILE_EXCL
      const o = nodos.get(a);
      if (!o) throw enoent();
      poner(b, o.data);
    },
    statfs: async () => ({ bavail: cfg.libre, bsize: 1 }),
  };
  const run = vi.fn(async (cmd: string, args: string[] = [], opts: { timeoutMs?: number } = {}) => {
    const nom = basename(cmd);
    if (nom === 'reg.exe')
      return cfg.hklm
        ? { code: 0, stdout: `    Version    REG_SZ    ${cfg.hklm}\r\n` }
        : { code: 1, stdout: '' };
    if (nom === 'sc.exe') return { code: 0, stdout: 'STATE : 1  STOPPED' };
    if (cmd === NODE) {
      ev.push(args.includes('--rollback') ? 'verify rollback' : 'verify');
      verifyArgs.push(args);
      if (!nodos.has(args[args.indexOf('--package') + 1]!)) return { code: 1, stdout: '' };
      return { code: args.includes('--rollback') ? cfg.rollbackCode : cfg.verifyCode, stdout: '' };
    }
    if (nom === 'taskkill.exe') {
      ev.push(`taskkill ${args.join(' ')}`);
      return { code: 0, stdout: '' };
    }
    if (nom.startsWith('KrakenOS-Setup-')) {
      const nuevo = nom.includes(A);
      ev.push(
        `instalar ${nuevo ? 'nueva' : 'anterior'} ${cmd} ${args.join(' ')} t=${opts.timeoutMs}`,
      );
      ejecutados.push(cmd);
      if (nuevo) cfg.alInstalar?.();
      const r = nuevo ? cfg.instalador : cfg.anterior;
      if ('timedOut' in r && r.timedOut)
        return { code: null, stdout: '', timedOut: true, pid: 4242 };
      if (r.code === 0 && r.version) cfg.hklm = r.version;
      return { code: r.code, stdout: '' };
    }
    ev.push(`run ${nom}`);
    return { code: 0, stdout: '' };
  });
  const logs: string[] = [];
  const ctx = {
    dataDir: DATOS,
    adminDir: ADMIN,
    installDir: INST,
    nodeExe: NODE,
    run,
    fs,
    realpath: (p: string) => junctions.get(p) ?? p,
    get: async () => {
      if (typeof cfg.sano === 'function' ? cfg.sano() : cfg.sano) return 200;
      throw new Error('ECONNREFUSED');
    },
    now: () => new Date('2026-11-25T10:00:00.000Z'),
    sleep: async () => {},
    log: (l: string) => logs.push(l),
    pid: 100,
    pidVivo: () => false,
    uptime: () => 100000,
  };
  const estado = () => {
    const n = nodos.get(ESTADO);
    return n ? JSON.parse(n.data) : null;
  };
  return {
    ctx,
    ev,
    nodos,
    junctions,
    cambiarIno,
    cfg,
    run,
    estado,
    logs,
    poner,
    rms,
    ejecutados,
    verifyArgs,
    hooks,
  };
}

const instalaciones = (ev: string[]) => ev.filter((e) => e.startsWith('instalar'));

describe('copiarSinEnlaces', () => {
  it('copia un fichero normal y devuelve los bytes', async () => {
    const m = montar();
    const n = await copiarSinEnlaces({
      fs: m.ctx.fs,
      realpath: m.ctx.realpath,
      origen: join(UPD, 'manifest.json.sig'),
      destino: join(TRABAJO, 'x'),
      max: 10,
    });
    expect(n).toBe(3);
    expect(m.nodos.get(join(TRABAJO, 'x'))?.data).toBe('sig');
  });
  it('rechaza enlace, nlink 2, tamaño > max y un cambio de ino entre lstat y open', async () => {
    const m = montar();
    const o = join(UPD, 'manifest.json.sig');
    const d = join(TRABAJO, 'x');
    const intenta = () =>
      copiarSinEnlaces({ fs: m.ctx.fs, realpath: m.ctx.realpath, origen: o, destino: d, max: 10 });
    m.nodos.get(o)!.kind = 'link';
    await expect(intenta()).rejects.toThrow(/fichero normal/);
    m.nodos.get(o)!.kind = 'file';
    m.nodos.get(o)!.nlink = 2;
    await expect(intenta()).rejects.toThrow(/enlaces duros/);
    m.nodos.get(o)!.nlink = 1;
    m.nodos.get(o)!.size = 11;
    await expect(intenta()).rejects.toThrow(/supera/);
    m.nodos.get(o)!.size = 3;
    m.cambiarIno.add(o);
    await expect(intenta()).rejects.toThrow(/cambió/);
    expect(m.nodos.has(d)).toBe(false);
  });
  it('un fichero que crece al leerse corta en max y no deja la copia', async () => {
    const m = montar();
    const o = join(UPD, 'manifest.json.sig');
    m.nodos.get(o)!.data = 'x'.repeat(50); // size sigue diciendo 3
    m.nodos.get(o)!.size = 3;
    await expect(
      copiarSinEnlaces({
        fs: m.ctx.fs,
        realpath: m.ctx.realpath,
        origen: o,
        destino: join(TRABAJO, 'y'),
        max: 10,
      }),
    ).rejects.toThrow(/supera/);
    expect(m.nodos.has(join(TRABAJO, 'y'))).toBe(false);
  });
});

describe('piezas', () => {
  it('carpetaReal lanza si realpath resuelve a otro sitio', () => {
    expect(() => carpetaReal((p: string) => p, UPD)).not.toThrow();
    expect(() => carpetaReal((p: string) => (p === UPD ? 'D:/otro' : p), UPD)).toThrow(
      /no es una carpeta real/,
    );
  });
  it('leerVersionInstalada y leerPuerto', async () => {
    const m = montar();
    expect(await leerVersionInstalada(m.run)).toBe(DE);
    m.cfg.hklm = null;
    expect(await leerVersionInstalada(m.run)).toBeNull();
    expect(await leerPuerto(m.ctx.fs, INST)).toBe(3011);
  });
  it('escribirEstado escribe a temporal y renombra', async () => {
    const m = montar();
    await escribirEstado(m.ctx.fs, join(ADMIN, 'estado'), { schema: 1, phase: 'done' });
    expect(m.ev).toEqual(['rename actualizacion.json.tmp actualizacion.json', 'estado done']);
    expect(m.nodos.has(`${ESTADO}.tmp`)).toBe(false);
  });
});

describe('actualizar', () => {
  it('sin manifest.json: log «sin petición» y el estado no cambia', async () => {
    const m = montar({}, [join(UPD, 'manifest.json')]);
    await actualizar(m.ctx);
    expect(m.logs).toContain('sin petición');
    expect(m.estado()).toBeNull();
    expect(instalaciones(m.ev)).toEqual([]);
  });

  it.each([UPD, PRISMA])(
    'una junction en %s: INSTALL_REFUSED y no se ejecuta ningún .exe',
    async (dir) => {
      const m = montar();
      m.junctions.set(dir, 'D:/atacante');
      await actualizar(m.ctx);
      const e = m.estado();
      expect(e.phase).toBe('done');
      expect(e.result.steps[0]).toMatchObject({
        step: 'apply',
        status: 'failed',
        code: 'INSTALL_REFUSED',
      });
      expect(m.ev.filter((x) => x.startsWith('instalar') || x === 'verify')).toEqual([]);
    },
  );

  it('el .exe con otro nombre que el de la versión del manifiesto no se copia', async () => {
    const m = montar();
    m.nodos.set(join(UPD, 'KrakenOS-Setup-9.9.9-x64.exe'), m.nodos.get(exeDe(UPD, A))!);
    m.nodos.delete(exeDe(UPD, A));
    await actualizar(m.ctx);
    expect([...m.nodos.keys()].some((k) => k.includes('9.9.9') && k.startsWith(ADMIN))).toBe(false);
    expect(m.estado().result.steps[0].code).toBe('BAD_PACKAGE');
    expect(instalaciones(m.ev)).toEqual([]);
  });

  it('verify-update sale con 1 (firma, suma o downgrade): BAD_PACKAGE, sin instalar', async () => {
    const m = montar({ verifyCode: 1 });
    await actualizar(m.ctx);
    expect(m.estado().result.steps[0]).toMatchObject({ code: 'BAD_PACKAGE', status: 'failed' });
    expect(instalaciones(m.ev)).toEqual([]);
    expect(m.ev).not.toContain('verify rollback');
  });

  it('sin Version en HKLM: INSTALL_REFUSED', async () => {
    const m = montar({ hklm: null });
    await actualizar(m.ctx);
    expect(m.estado().result.steps[0].code).toBe('INSTALL_REFUSED');
    expect(instalaciones(m.ev)).toEqual([]);
  });

  it.each([
    ['la verificación del anterior falla', { rollbackCode: 1 }, []],
    ['no hay instalador anterior', {}, [exeDe(join(ADMIN, 'instaladores'), DE)]],
    ['no hay manifest-anterior', {}, [join(UPD, 'manifest-anterior.json')]],
  ])(
    'sin instalador anterior verificado (%s): INSTALL_REFUSED antes de instalar',
    async (_n, cfg, quitar) => {
      const m = montar(cfg as Partial<Cfg>, quitar as string[]);
      await actualizar(m.ctx);
      expect(m.estado().result.steps[0]).toMatchObject({
        code: 'INSTALL_REFUSED',
        status: 'failed',
      });
      expect(m.estado().result.steps[0].detail).toMatch(
        /instalador anterior verificado|no verifica/,
      );
      expect(instalaciones(m.ev)).toEqual([]);
    },
  );

  it('sin la copia de la base: INSTALL_REFUSED; sin espacio libre también', async () => {
    const a = montar({}, [join(PRISMA, 'dev.db.pre-update')]);
    await actualizar(a.ctx);
    expect(a.estado().result.steps[0].code).toBe('INSTALL_REFUSED');
    const b = montar({ libre: 10 * MIB });
    await actualizar(b.ctx);
    expect(b.estado().result.steps[0].detail).toMatch(/espacio/);
    expect(instalaciones(b.ev)).toEqual([]);
  });

  it('el acuse: el estado verifying se escribe antes de verificar', async () => {
    const m = montar();
    await actualizar(m.ctx);
    expect(m.ev.indexOf('estado verifying')).toBeGreaterThanOrEqual(0);
    expect(m.ev.indexOf('estado verifying')).toBeLessThan(m.ev.indexOf('verify'));
  });

  it('instalador sale 0 + Version nueva + sano: done ok y se limpian las copias', async () => {
    const m = montar();
    await actualizar(m.ctx);
    const e = m.estado();
    expect(e).toMatchObject({ schema: 1, phase: 'done', fromVersion: DE, targetVersion: A });
    expect(e.result).toMatchObject({ ok: true, rolledBack: false });
    expect(m.ev.filter((x) => x.startsWith('estado'))).toEqual([
      'estado verifying',
      'estado installing',
      'estado checking',
      'estado done',
    ]);
    const ejecutado = instalaciones(m.ev)[0]!;
    expect(ejecutado).toContain(`${join(TRABAJO, A)}`); // se ejecuta la COPIA, nunca data\updates
    expect(ejecutado).not.toContain(UPD);
    expect(ejecutado).toContain('/S');
    expect(ejecutado).toContain(`t=${15 * 60_000}`);
    for (const k of m.nodos.keys())
      expect(
        k.startsWith(join(TRABAJO, A)) ||
          k === join(TRABAJO, 'dev.db.pre-update') ||
          k.startsWith(join(TRABAJO, 'anterior')),
      ).toBe(false);
    expect(m.nodos.has(join(TRABAJO, 'en-curso.lock'))).toBe(false);
  });

  it('instalador sale 2: revertir aparta dev.db/-wal/-shm, copia la base guardada y reinstala la anterior', async () => {
    const m = montar({ instalador: { code: 2 } });
    await actualizar(m.ctx);
    const orden = m.ev
      .filter((x) => /^(estado|rename dev|copyfile dev|instalar)/.test(x))
      .map((x) =>
        x.replace(/^instalar (\w+) .*$/, 'instalar $1').replace(/antes-de-revertir-\d+/, 'antes'),
      );
    expect(orden).toEqual([
      'estado verifying',
      'estado installing',
      'instalar nueva',
      'estado checking',
      'estado rolling-back',
      'rename dev.db dev.db.antes',
      'rename dev.db-wal dev.db-wal.antes',
      'copyfile dev.db.pre-update dev.db',
      'instalar anterior',
      'estado done',
    ]);
    expect(m.nodos.get(join(PRISMA, 'dev.db'))?.data).toBe('base-previa');
    expect([...m.nodos.keys()].filter((k) => k.includes('antes-de-revertir')).length).toBe(2); // dev.db y -wal; no hay -shm
    const e = m.estado();
    expect(e.result).toMatchObject({ ok: false, rolledBack: true });
    expect(
      e.result.steps.map((s: { step: string; status: string }) => `${s.step}:${s.status}`),
    ).toEqual(['apply:failed', 'rollback:ok']);
  });

  it('instalador colgado: taskkill /T /F tras INSTALADOR_MAX_MS y revertir', async () => {
    const m = montar({ instalador: { code: null, timedOut: true } });
    await actualizar(m.ctx);
    expect(m.ev).toContain('taskkill /T /F /PID 4242');
    expect(m.estado().result).toMatchObject({ ok: false, rolledBack: true });
  });

  describe('sin sanar', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());
    it('Version nueva pero no sana en 120 s: revertir', async () => {
      // la nueva nunca responde; la anterior sí
      let anterior = false;
      const m = montar({ sano: () => anterior });
      m.run.mockImplementationOnce(async () => ({ code: 0, stdout: `Version REG_SZ ${DE}` })); // hklm inicial
      const orig = m.ctx.run;
      m.ctx.run = (async (cmd: string, ...r: unknown[]) => {
        if (basename(cmd).startsWith('KrakenOS-Setup-') && !cmd.includes(A)) anterior = true;
        return (orig as (...a: unknown[]) => unknown)(cmd, ...r);
      }) as typeof orig;
      const p = actualizar(m.ctx);
      await vi.advanceTimersByTimeAsync(130_000);
      await p;
      const e = m.estado();
      expect(e.result).toMatchObject({ ok: false, rolledBack: true });
      expect(e.result.steps[0]).toMatchObject({ step: 'healthcheck', status: 'failed' });
    });
    it('la anterior tampoco arranca: rollback failed, rolledBack false', async () => {
      const m = montar({ sano: false });
      const p = actualizar(m.ctx);
      await vi.advanceTimersByTimeAsync(300_000);
      await p;
      const e = m.estado();
      expect(e.result.rolledBack).toBe(false);
      expect(e.result.steps.at(-1)).toMatchObject({ step: 'rollback', status: 'failed' });
    });
  });
});

describe('recuperar', () => {
  const sembrar = (m: ReturnType<typeof montar>, phase: string) => {
    m.poner(join(TRABAJO, 'dev.db.pre-update'), 'base-previa');
    m.poner(exeDe(join(TRABAJO, 'anterior'), DE), 'exe-viejo');
    m.poner(
      ESTADO,
      JSON.stringify({
        schema: 1,
        phase,
        startedAt: 'x',
        fromVersion: DE,
        targetVersion: A,
        result: null,
      }),
    );
  };

  it('sin estado o ya terminado no hace nada', async () => {
    const m = montar();
    await recuperar(m.ctx);
    expect(m.estado()).toBeNull();
  });
  it('verifying: done con rollback ok STILL_INSTALLED', async () => {
    const m = montar();
    sembrar(m, 'verifying');
    await recuperar(m.ctx);
    expect(m.estado().result).toMatchObject({
      ok: false,
      rolledBack: false,
      steps: [{ step: 'rollback', status: 'ok', code: 'STILL_INSTALLED' }],
    });
  });
  it.each(['installing', 'checking'])('%s con la nueva anotada y sana: done ok', async (fase) => {
    const m = montar({ hklm: A });
    sembrar(m, fase);
    await recuperar(m.ctx);
    expect(m.estado().result).toMatchObject({ ok: true, rolledBack: false });
    expect(instalaciones(m.ev)).toEqual([]);
  });
  it.each(['installing', 'checking', 'rolling-back'])('%s sin la nueva: revierte', async (fase) => {
    const m = montar({ hklm: DE });
    sembrar(m, fase);
    await recuperar(m.ctx);
    expect(m.estado().result).toMatchObject({ ok: false, rolledBack: true });
    expect(instalaciones(m.ev)).toHaveLength(1);
    expect(instalaciones(m.ev)[0]).toContain('anterior');
  });
  it('actualizar con un estado sin terminar recupera en vez de instalar', async () => {
    const m = montar({ hklm: A });
    sembrar(m, 'checking');
    await actualizar(m.ctx);
    expect(m.estado().result.ok).toBe(true);
    expect(m.ev).not.toContain('verify');
  });
});

describe('lock', () => {
  it('un segundo arranque con el lock vivo sale sin hacer nada; con el PID muerto lo pisa', async () => {
    const m = montar();
    m.poner(join(TRABAJO, 'en-curso.lock'), '555');
    m.ctx.pidVivo = () => true;
    await actualizar(m.ctx);
    expect(m.logs).toContain('ya hay una actualización en curso');
    expect(m.estado()).toBeNull();
    m.ctx.pidVivo = () => false;
    await actualizar(m.ctx);
    expect(m.estado()?.result?.ok).toBe(true);
    expect(m.nodos.has(join(TRABAJO, 'en-curso.lock'))).toBe(false);
  });
  it('recuperarTarea también toma el lock', async () => {
    const m = montar();
    m.poner(join(TRABAJO, 'en-curso.lock'), '555');
    m.ctx.pidVivo = () => true;
    await recuperarTarea(m.ctx);
    expect(m.logs).toContain('ya hay una actualización en curso');
  });
});

const ANTERIOR = join(TRABAJO, 'anterior');

describe('ronda 1 · versión del manifiesto como ruta (C1)', () => {
  it.each(['.', '..', 'en-curso.lock', 'CON', '1.0.0/../x', '1.0.0\\..\\x', '01.2.3', '1.2'])(
    'version %j: BAD_PACKAGE y ningún rm fuera de actualizacion\\<v>',
    async (version) => {
      const m = montar();
      m.nodos.get(join(UPD, 'manifest.json'))!.data = JSON.stringify({ version });
      await actualizar(m.ctx);
      expect(m.estado().result.steps[0]).toMatchObject({ code: 'BAD_PACKAGE', status: 'failed' });
      const lock = join(TRABAJO, 'en-curso.lock');
      for (const p of m.rms) {
        const dentro = p.startsWith(TRABAJO + '/') || p.startsWith(TRABAJO + '\\');
        expect(dentro || p === lock, `rm ${p}`).toBe(true);
      }
      expect(m.rms.filter((p) => p === lock)).toHaveLength(1); // solo el del final
      expect(m.nodos.has(join(ADMIN, 'estado'))).toBe(true);
      expect(instalaciones(m.ev)).toEqual([]);
    },
  );

  it('un targetVersion hostil en el estado no borra nada fuera de actualizacion\\ al limpiar', async () => {
    const m = montar({ hklm: DE });
    m.poner(join(TRABAJO, 'dev.db.pre-update'), 'base-previa');
    m.poner(exeDe(ANTERIOR, DE), 'exe-viejo');
    m.poner(
      ESTADO,
      JSON.stringify({
        schema: 1,
        phase: 'installing',
        startedAt: 'x',
        fromVersion: DE,
        targetVersion: '..',
        result: null,
      }),
    );
    await recuperar(m.ctx);
    expect(m.rms).not.toContain(ADMIN);
    expect(m.rms).not.toContain(join(TRABAJO, '..'));
    expect(m.nodos.has(join(ADMIN, 'instaladores'))).toBe(true);
  });
});

describe('ronda 1 · carpeta padre comprobada junto a cada lectura (C2a)', () => {
  it('una junction en la carpeta de origen que aparece DESPUÉS del open: se rechaza y no queda copia', async () => {
    const m = montar();
    const o = join(UPD, 'manifest.json.sig');
    m.hooks.alAbrir = () => m.junctions.set(UPD, 'D:/atacante');
    await expect(
      copiarSinEnlaces({
        fs: m.ctx.fs,
        realpath: m.ctx.realpath,
        origen: o,
        destino: join(TRABAJO, 'z'),
        max: 10,
      }),
    ).rejects.toThrow(/carpeta real/);
    expect(m.nodos.has(join(TRABAJO, 'z'))).toBe(false);
  });
  it('el fichero cambia de ino entre el open y la segunda lstat: se rechaza', async () => {
    const m = montar();
    const o = join(UPD, 'manifest.json.sig');
    m.hooks.alAbrir = () => void (m.nodos.get(o)!.ino += 7);
    await expect(
      copiarSinEnlaces({
        fs: m.ctx.fs,
        realpath: m.ctx.realpath,
        origen: o,
        destino: join(TRABAJO, 'z'),
        max: 10,
      }),
    ).rejects.toThrow(/cambió/);
    expect(m.nodos.has(join(TRABAJO, 'z'))).toBe(false);
  });
  it('una junction en prisma que aparece entre dos escrituras de revertir: no se escribe más', async () => {
    const m = montar({ instalador: { code: 2 } });
    m.hooks.trasRename = (a) => {
      if (basename(a) === 'dev.db') m.junctions.set(PRISMA, 'D:/atacante');
    };
    await actualizar(m.ctx);
    expect(m.ev.filter((x) => x.startsWith('rename dev.db-wal'))).toEqual([]);
    expect(m.ev.filter((x) => x.startsWith('copyfile'))).toEqual([]);
    expect(m.estado().result).toMatchObject({ rolledBack: false });
    expect(m.estado().result.steps.at(-1)).toMatchObject({ step: 'rollback', status: 'failed' });
  });
});

describe('ronda 1 · el instalador anterior se copia y se ejecuta desde actualizacion\\anterior (I3)', () => {
  it('si el instalador nuevo poda instaladores\\, revertir ejecuta exactamente la copia verificada', async () => {
    const m = montar({ instalador: { code: 2 } });
    const viejo = exeDe(join(ADMIN, 'instaladores'), DE);
    m.cfg.alInstalar = () => void m.nodos.delete(viejo);
    await actualizar(m.ctx);
    expect(m.ejecutados).toEqual([exeDe(join(TRABAJO, A), A), exeDe(ANTERIOR, DE)]);
    expect(m.estado().result).toMatchObject({ ok: false, rolledBack: true });
  });
  it('la verificación del anterior apunta a la copia, y el espacio cuenta su tamaño', async () => {
    const m = montar();
    await actualizar(m.ctx);
    const rb = m.verifyArgs.find((a) => a.includes('--rollback'))!;
    expect(rb[rb.indexOf('--package') + 1]).toBe(exeDe(ANTERIOR, DE));
    const m2 = montar({ libre: 512 * MIB + 29 + 50 });
    m2.nodos.get(exeDe(join(ADMIN, 'instaladores'), DE))!.data = 'x'.repeat(100); // sumado, ya no cabe
    await actualizar(m2.ctx);
    expect(m2.estado().result.steps[0].detail).toMatch(/espacio/);
  });
});

describe('ronda 2 · lock con el uptime guardado (I4, N3)', () => {
  const lock = JSON.stringify;
  const conLock = (contenido: string, uptime: number, vivo = true) => {
    const m = montar();
    m.ctx.uptime = () => uptime;
    m.ctx.pidVivo = () => vivo;
    m.poner(join(TRABAJO, 'en-curso.lock'), contenido);
    return m;
  };
  it('PID vivo (reutilizado tras reiniciar) y uptime actual MENOR que el guardado: se pisa', async () => {
    const m = conLock(lock({ pid: 555, uptime: 5000 }), 100);
    await actualizar(m.ctx);
    expect(m.estado()?.result?.ok).toBe(true);
  });
  it('PID vivo y uptime actual mayor: no se pisa (aunque el reloj saltara)', async () => {
    const m = conLock(lock({ pid: 555, uptime: 5000 }), 9000);
    await actualizar(m.ctx);
    expect(m.estado()).toBeNull();
    expect(m.logs).toContain('ya hay una actualización en curso');
  });
  it('lock del formato anterior (solo el PID): se decide por el PID', async () => {
    const vivo = conLock('555', 100);
    await actualizar(vivo.ctx);
    expect(vivo.estado()).toBeNull();
    const muerto = conLock('555', 100, false);
    await actualizar(muerto.ctx);
    expect(muerto.estado()?.result?.ok).toBe(true);
  });
  it('el lock que toma guarda su PID y el uptime', async () => {
    const m = montar();
    m.ctx.uptime = () => 1234;
    let visto = '';
    const abrir = m.ctx.fs.open;
    m.ctx.fs.open = async (p: string, f: string) => {
      const h = await abrir(p, f);
      if (p.endsWith('en-curso.lock'))
        return { ...h, writeFile: async (t: string) => ((visto = t), h.writeFile(t)) };
      return h;
    };
    await actualizar(m.ctx);
    expect(JSON.parse(visto)).toEqual({ pid: 100, uptime: 1234 });
  });
});

describe('ronda 1 · invariantes de seguridad atadas (I5)', () => {
  it('(a) verify-update solo recibe rutas de actualizacion\\, nunca de data\\updates', async () => {
    const m = montar();
    await actualizar(m.ctx);
    expect(m.verifyArgs).toHaveLength(2);
    const [nuevo, anterior] = m.verifyArgs as [string[], string[]];
    const val = (a: string[], f: string) => a[a.indexOf(f) + 1];
    expect(val(nuevo, '--manifest')).toBe(join(TRABAJO, A, 'manifest.json'));
    expect(val(nuevo, '--sig')).toBe(join(TRABAJO, A, 'manifest.json.sig'));
    expect(val(nuevo, '--package')).toBe(exeDe(join(TRABAJO, A), A));
    expect(val(anterior, '--manifest')).toBe(join(ANTERIOR, 'manifest.json'));
    expect(val(anterior, '--sig')).toBe(join(ANTERIOR, 'manifest.json.sig'));
    expect(val(anterior, '--package')).toBe(exeDe(ANTERIOR, DE));
    for (const a of m.verifyArgs) expect(a.join(' ')).not.toContain(UPD);
  });
  it('(b) revertir ejecuta exactamente la copia verificada de actualizacion\\anterior', async () => {
    const m = montar({ instalador: { code: 2 } });
    await actualizar(m.ctx);
    expect(m.ejecutados.at(-1)).toBe(exeDe(ANTERIOR, DE));
    expect(m.ejecutados.every((e) => !e.includes(UPD) && !e.includes(DATOS + '/'))).toBe(true);
  });
  it('(c) una junction en prisma plantada antes de revertir: no se escribe nada', async () => {
    const m = montar({ instalador: { code: 2 } });
    m.cfg.alInstalar = () => m.junctions.set(PRISMA, 'D:/atacante');
    await actualizar(m.ctx);
    expect(m.ev.filter((x) => x.startsWith('rename dev') || x.startsWith('copyfile'))).toEqual([]);
    expect(m.estado().result.steps.at(-1)).toMatchObject({ step: 'rollback', status: 'failed' });
  });
  it('(d) la base guardada se copia con COPYFILE_EXCL: un dev.db plantado no se pisa', async () => {
    const m = montar({ instalador: { code: 2 } });
    m.hooks.trasRename = (a) => {
      if (basename(a) === 'dev.db-wal') m.poner(join(PRISMA, 'dev.db'), 'plantado');
    };
    await actualizar(m.ctx);
    expect(m.nodos.get(join(PRISMA, 'dev.db'))?.data).toBe('plantado');
    expect(m.estado().result).toMatchObject({ rolledBack: false });
  });
});
