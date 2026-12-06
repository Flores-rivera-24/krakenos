import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// prettier-ignore
// @ts-expect-error — script de utilidad en JS puro (fuera del tsconfig del agente).
import { actualizar, carpetaReal, crearLog, crearRun, copiarSinEnlaces, escribirEstado, leerPuerto, leerVersionInstalada, recuperar, recuperarTarea } from '../../../../packaging/windows/installer/actualizar.mjs';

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
  instalador: { code: number | null; version?: string; timedOut?: boolean; stdout?: string };
  anterior: { code: number; version?: string };
  sano: (() => boolean) | boolean;
  libre: number;
  /** Se ejecuta justo cuando «corre» el instalador nuevo (p. ej. poda `instaladores\`). */
  alInstalar?: () => void;
  /** Procesos `krakenos-window.exe` vivos (ruta del ejecutable y dueño). */
  ventanas?: { path: string; user: string; pid?: number; raw?: string }[];
  /** `taskkill /PID` de una ventana: 'falla' (código 1), 'timeout' o 'lanza'. */
  killFalla?: 'falla' | 'timeout' | 'lanza';
  /** Qué llamada de PowerShell de las ventanas falla (código 1) o se cuelga (timeout). */
  psFalla?: 'anotar' | 'relanzar' | 'ambas';
  psTimeout?: 'anotar' | 'relanzar' | 'ambas';
}

interface LlamadaPs {
  tipo: 'anotar' | 'relanzar';
  cmd: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs?: number;
  /** Instaladores ejecutados cuando se hizo la llamada. */
  tras: number;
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
  const ps: LlamadaPs[] = [];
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
  const cerradas = new Set<number>();
  const run = vi.fn(
    async (
      cmd: string,
      args: string[] = [],
      opts: { timeoutMs?: number; env?: Record<string, string> } = {},
    ) => {
      const nom = basename(cmd);
      if (/powershell\.exe$/i.test(cmd)) {
        const guion = args[args.length - 1] ?? '';
        const tipo = guion.includes('Get-CimInstance') ? 'anotar' : 'relanzar';
        ps.push({
          tipo,
          cmd,
          args,
          env: opts.env ?? {},
          timeoutMs: opts.timeoutMs,
          tras: ejecutados.length,
        });
        if (cfg.psTimeout === tipo || cfg.psTimeout === 'ambas')
          return { code: null, stdout: '', timedOut: true, pid: 777 };
        if (cfg.psFalla === tipo || cfg.psFalla === 'ambas') return { code: 1, stdout: 'boom' };
        if (tipo === 'anotar')
          return {
            code: 0,
            stdout: (cfg.ventanas ?? [])
              .map((v, i) => ({ ...v, pid: v.pid ?? 1000 + i }))
              .filter((v) => !cerradas.has(v.pid))
              .map((v) => `KRVENTANA|${v.raw ?? v.pid}|${v.path}|${v.user}\r\n`)
              .join(''),
          };
        return { code: 0, stdout: '' };
      }
      if (nom === 'reg.exe')
        return cfg.hklm
          ? { code: 0, stdout: `    Version    REG_SZ    ${cfg.hklm}\r\n` }
          : { code: 1, stdout: '' };
      if (nom === 'sc.exe') return { code: 0, stdout: 'STATE : 1  STOPPED' };
      if (cmd === NODE) {
        ev.push(args.includes('--rollback') ? 'verify rollback' : 'verify');
        verifyArgs.push(args);
        if (!nodos.has(args[args.indexOf('--package') + 1]!)) return { code: 1, stdout: '' };
        return {
          code: args.includes('--rollback') ? cfg.rollbackCode : cfg.verifyCode,
          stdout: '',
        };
      }
      if (/[\\/]System32[\\/]taskkill\.exe$/i.test(cmd)) {
        ev.push(`killventana ${cmd} ${args.join(' ')} t=${opts.timeoutMs}`);
        if (cfg.killFalla === 'lanza') throw new Error('spawn EACCES');
        if (cfg.killFalla === 'timeout') return { code: null, stdout: '', timedOut: true };
        if (cfg.killFalla === 'falla') return { code: 1, stdout: 'ERROR: acceso denegado' };
        cerradas.add(Number(args[1]));
        return { code: 0, stdout: '' };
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
        return { code: r.code, stdout: ('stdout' in r && r.stdout) || '' };
      }
      ev.push(`run ${nom}`);
      return { code: 0, stdout: '' };
    },
  );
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
    entorno: () => 'usuario=SYSTEM TEMP=C:\\Windows\\TEMP',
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
    ps,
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

  it('un instalador que sale con error deja en el log su código, lo que imprimió y el entorno de la tarea', async () => {
    const m = montar({ instalador: { code: 2, stdout: 'Error writing temporary file' } });
    await actualizar(m.ctx);
    const nueva = exeDe(join(TRABAJO, '1.1.0'), A);
    expect(m.logs).toContain(`instalador ${basename(nueva)} /S: salió con 2 en 0 ms`);
    expect(m.logs).toContain('salida del instalador: Error writing temporary file');
    expect(m.logs).toContain('entorno de la tarea: usuario=SYSTEM TEMP=C:\\Windows\\TEMP');
  });

  it('un instalador sin salida lo dice (no deja la línea vacía) y uno que sale con 0 solo anota el código', async () => {
    const roto = montar({ instalador: { code: 2 } });
    await actualizar(roto.ctx);
    expect(roto.logs).toContain('salida del instalador: (vacía)');
    const bien = montar();
    await actualizar(bien.ctx);
    expect(bien.logs.some((l: string) => /\/S: salió con 0 en 0 ms$/.test(l))).toBe(true);
    expect(bien.logs.some((l: string) => l.startsWith('salida del instalador'))).toBe(false);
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

describe('la ventana de escritorio se vuelve a abrir tras instalar', () => {
  const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const VENTANA = `${INST.replaceAll('/', '\\')}\\krakenos-window.exe`;
  const ANA = { path: VENTANA, user: 'CASA\\ana' };
  const LUIS = { path: VENTANA.toUpperCase(), user: 'CASA\\luis' }; // Windows no distingue mayúsculas
  const relanzadas = (m: ReturnType<typeof montar>) => m.ps.filter((p) => p.tipo === 'relanzar');

  it('con 2 ventanas de 2 usuarios: una tarea por usuario, con el exe de installDir y sin argumentos', async () => {
    const m = montar({ ventanas: [ANA, LUIS] });
    await actualizar(m.ctx);
    const r = relanzadas(m);
    expect(r.map((x) => x.env.KR_USER).sort()).toEqual(['CASA\\ana', 'CASA\\luis']);
    for (const x of r) {
      expect(x.cmd).toBe(PS);
      expect(x.env.KR_EXE).toBe(join(INST, 'krakenos-window.exe'));
      expect(x.env.KR_TASK).toMatch(/^AbrirVentana-[0-9a-f]{12}$/);
      const guion = x.args.at(-1)!;
      expect(guion).toContain('Register-ScheduledTask');
      expect(guion).toContain('Start-ScheduledTask');
      expect(guion).toContain('Interactive');
      expect(guion).toContain("'\\KrakenOS\\'"); // la carpeta que borra uninstallAll
      expect(guion).not.toMatch(/-Argument/i);
      expect(x.args).toEqual(expect.arrayContaining(['-NoProfile', '-NonInteractive']));
      expect(x.timeoutMs).toBeGreaterThan(0);
      expect(x.tras).toBe(1); // después del instalador, no antes
    }
    expect(new Set(r.map((x) => x.env.KR_TASK)).size).toBe(2);
    const an = m.ps.filter((p) => p.tipo === 'anotar');
    expect(an).toHaveLength(2); // anota + comprueba que se cerraron;
    expect(an.every((x) => x.tras === 0)).toBe(true); // antes del instalador
    expect(an[0]!.timeoutMs).toBeGreaterThan(0);
    expect(m.estado().result).toMatchObject({ ok: true, rolledBack: false });
  });

  describe('cierra las ventanas antes del instalador (como SYSTEM no puede el instalador)', () => {
    const KILL = 'C:\\Windows\\System32\\taskkill.exe';
    const kills = (m: ReturnType<typeof montar>) => m.ev.filter((e) => e.startsWith('killventana'));
    it('2 ventanas propias y 1 ajena: taskkill de las 2 por pid, antes del instalador, nunca de la ajena', async () => {
      const m = montar({
        ventanas: [
          { ...ANA, pid: 11 },
          { path: 'C:\\Users\\mal\\krakenos-window.exe', user: 'CASA\\mal', pid: 99 },
          { ...LUIS, pid: 22 },
        ],
      });
      await actualizar(m.ctx);
      const k = kills(m);
      expect(k).toEqual([
        `killventana ${KILL} /PID 11 /F t=30000`,
        `killventana ${KILL} /PID 22 /F t=30000`,
      ]);
      expect(k.join()).not.toContain('99');
      expect(k.join()).not.toContain('/T');
      const primera = m.ev.findIndex((e) => e.startsWith('killventana'));
      expect(primera).toBeGreaterThanOrEqual(0);
      expect(primera).toBeLessThan(m.ev.findIndex((e) => e.startsWith('instalar')));
      expect(m.logs.join('\n')).toContain('cerradas 2 ventanas antes del instalador');
      expect(relanzadas(m)).toHaveLength(2); // y se siguen relanzando
    });
    it.each(['falla', 'timeout', 'lanza'] as const)(
      'taskkill que %s: la actualización sigue y el resultado es el mismo',
      async (killFalla) => {
        for (const over of [{}, { instalador: { code: 2 } }] as Partial<Cfg>[]) {
          const limpio = montar({ ...over });
          await actualizar(limpio.ctx);
          const m = montar({ ...over, ventanas: [ANA, LUIS], killFalla });
          await expect(actualizar(m.ctx)).resolves.toBeUndefined();
          expect(m.estado()).toEqual(limpio.estado());
          expect(instalaciones(m.ev)).toEqual(instalaciones(limpio.ev));
          expect(m.logs.join('\n')).toContain('cerradas 0 ventanas antes del instalador');
          expect(m.logs.join('\n')).toContain('fallaron los pid');
        }
      },
    );
    it.each(['abc', '0', '-5', '12;calc', ''])(
      'pid %j en la salida de PowerShell: se ignora la línea',
      async (raw) => {
        const m = montar({
          ventanas: [
            { ...ANA, raw },
            { ...LUIS, pid: 22 },
          ],
        });
        await actualizar(m.ctx);
        expect(kills(m)).toHaveLength(1);
        expect(kills(m)[0]).toContain('/PID 22 /F');
        expect(relanzadas(m).map((x) => x.env.KR_USER)).toEqual(['CASA\\luis']);
      },
    );
    it('sin ventanas: no hay taskkill', async () => {
      const m = montar();
      await actualizar(m.ctx);
      expect(kills(m)).toEqual([]);
    });
    it('la ruta de taskkill sale de ctx.systemRoot', async () => {
      const m = montar({ ventanas: [ANA] });
      (m.ctx as Record<string, unknown>).systemRoot = 'D:\\Win';
      await actualizar(m.ctx);
      expect(kills(m)[0]).toContain('killventana D:\\Win\\System32\\taskkill.exe /PID');
    });
  });

  it('dos ventanas del mismo usuario: una sola tarea', async () => {
    const m = montar({ ventanas: [ANA, { ...ANA, user: 'casa\\ANA' }] });
    await actualizar(m.ctx);
    expect(relanzadas(m)).toHaveLength(1);
  });

  it('un krakenos-window.exe fuera de installDir se ignora', async () => {
    const m = montar({
      ventanas: [
        { path: 'C:\\Users\\mal\\krakenos-window.exe', user: 'CASA\\mal' },
        { path: `${VENTANA}.d\\krakenos-window.exe`, user: 'CASA\\otro' },
        ANA,
      ],
    });
    await actualizar(m.ctx);
    expect(relanzadas(m).map((x) => x.env.KR_USER)).toEqual(['CASA\\ana']);
  });

  it('revertir tras un actualizar fallido: se relanza una sola vez por usuario, tras el instalador anterior', async () => {
    const m = montar({ instalador: { code: 2 }, ventanas: [ANA, LUIS] });
    await actualizar(m.ctx);
    expect(instalaciones(m.ev)).toHaveLength(2);
    expect(m.ps.filter((p) => p.tipo === 'anotar')).toHaveLength(3); // actualizar (anota + comprueba) y revertir (anota: ya no queda ninguna)
    const r = relanzadas(m);
    expect(r.map((x) => x.env.KR_USER).sort()).toEqual(['CASA\\ana', 'CASA\\luis']);
    expect(r.every((x) => x.tras === 2)).toBe(true);
    expect(m.estado().result).toMatchObject({ ok: false, rolledBack: true });
  });

  it('instalador colgado: también se relanza', async () => {
    const m = montar({ instalador: { code: null, timedOut: true }, ventanas: [ANA] });
    await actualizar(m.ctx);
    expect(relanzadas(m)).toHaveLength(1);
  });

  describe.each([
    ['sale con 1', 'psFalla'],
    ['se cuelga', 'psTimeout'],
  ] as const)('PowerShell %s', (_n, clave) => {
    it.each(['anotar', 'relanzar', 'ambas'] as const)(
      'al %s: el resultado es idéntico al de sin ventanas',
      async (donde) => {
        for (const over of [{}, { instalador: { code: 2 } }] as Partial<Cfg>[]) {
          const limpio = montar({ ...over });
          await actualizar(limpio.ctx);
          const roto = montar({ ...over, ventanas: [ANA, LUIS], [clave]: donde });
          await expect(actualizar(roto.ctx)).resolves.toBeUndefined();
          expect(roto.estado()).toEqual(limpio.estado());
          expect(roto.logs.length).toBeGreaterThan(limpio.logs.length);
          expect(instalaciones(roto.ev)).toEqual(instalaciones(limpio.ev));
        }
      },
    );
  });

  it('si ctx.run lanza al anotar o al relanzar, tampoco cambia nada', async () => {
    const limpio = montar();
    await actualizar(limpio.ctx);
    const m = montar({ ventanas: [ANA] });
    const orig = m.ctx.run;
    m.ctx.run = (async (cmd: string, ...r: unknown[]) => {
      if (cmd === PS) throw new Error('spawn EACCES');
      return (orig as (...a: unknown[]) => unknown)(cmd, ...r);
    }) as typeof orig;
    await actualizar(m.ctx);
    expect(m.estado()).toEqual(limpio.estado());
  });

  it('INSTALL_REFUSED: sin instalador no se llama a PowerShell', async () => {
    const m = montar({ hklm: null, ventanas: [ANA] });
    await actualizar(m.ctx);
    expect(m.estado().result.steps[0].code).toBe('INSTALL_REFUSED');
    expect(m.ps).toEqual([]);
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
    it.each(['verifying', 'installing'])(
      '%s sin instalador: ninguna llamada de PowerShell',
      async (fase) => {
        const m = montar({ hklm: fase === 'installing' ? A : DE, ventanas: [ANA] });
        sembrar(m, fase);
        await recuperar(m.ctx);
        expect(instalaciones(m.ev)).toEqual([]);
        expect(m.ps).toEqual([]);
      },
    );
    it('revierte tras un reinicio sin ventanas: no se relanza nada', async () => {
      const m = montar({ hklm: DE, ventanas: [] });
      sembrar(m, 'installing');
      await recuperar(m.ctx);
      expect(instalaciones(m.ev)).toHaveLength(1);
      expect(relanzadas(m)).toEqual([]);
    });
    it('revertir que no llega a correr instalador (versión anterior inválida): no relanza', async () => {
      const m = montar({ hklm: DE, ventanas: [ANA] });
      m.poner(join(TRABAJO, 'dev.db.pre-update'), 'base-previa');
      m.poner(
        ESTADO,
        JSON.stringify({
          schema: 1,
          phase: 'installing',
          startedAt: 'x',
          fromVersion: '../x',
          targetVersion: A,
          result: null,
        }),
      );
      await recuperar(m.ctx);
      expect(instalaciones(m.ev)).toEqual([]);
      expect(relanzadas(m)).toEqual([]);
    });
  });

  it('un nombre de usuario malicioso viaja por el entorno y no aparece crudo en el texto del script', async () => {
    const malo = 'CASA\\o\'; Remove-Item C: -Recurse; $(calc.exe) `whoami` "x';
    const m = montar({ ventanas: [{ path: VENTANA, user: malo }] });
    await actualizar(m.ctx);
    const r = relanzadas(m);
    expect(r).toHaveLength(1);
    expect(r[0]!.env.KR_USER).toBe(malo);
    for (const p of m.ps) {
      expect(p.args.join('\n')).not.toContain('Remove-Item');
      expect(p.args.join('\n')).not.toContain('calc.exe');
      expect(Object.values(p.env).join('\n')).not.toContain('KRVENTANA');
    }
    expect(r[0]!.args.at(-1)).toContain('$env:KR_USER');
    expect(r[0]!.env.KR_TASK).toMatch(/^AbrirVentana-[0-9a-f]{12}$/); // el nombre de la tarea no deriva del texto crudo
  });

  it.each(['sinbarra', '\\ana', 'CASA\\', `CASA\\${'x'.repeat(300)}`])(
    'un dueño con forma inválida (%j) se descarta y se anota en el log',
    async (user) => {
      const m = montar({ ventanas: [{ path: VENTANA, user }, ANA] });
      await actualizar(m.ctx);
      expect(relanzadas(m).map((x) => x.env.KR_USER)).toEqual(['CASA\\ana']);
    },
  );

  it('la ruta de PowerShell sale de ctx.systemRoot, nunca del PATH', async () => {
    const m = montar({ ventanas: [ANA] });
    (m.ctx as Record<string, unknown>).systemRoot = 'D:\\Win';
    await actualizar(m.ctx);
    expect(
      m.ps.every((p) => p.cmd === 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
    ).toBe(true);
  });
});

describe('crearRun: env', () => {
  it('añade las variables pedidas sin perder el entorno seguro y las pasa tal cual', async () => {
    const run = crearRun(process.cwd());
    const raro = "a'b;c$(x)";
    const r = await run(
      process.execPath,
      ['-e', 'process.stdout.write(process.env.KR_X + "|" + (process.env.NODE_OPTIONS ?? "-"))'],
      {
        env: { KR_X: raro },
        timeoutMs: 20_000,
      },
    );
    expect(r.stdout).toBe(`${raro}|-`);
  });
  it('el filtro NODE_* también alcanza al env del llamador', async () => {
    const run = crearRun(process.cwd());
    const r = await run(
      process.execPath,
      ['-e', 'process.stdout.write(`${process.env.KR_USER}|${process.env.NODE_OPTIONS ?? "-"}`)'],
      { env: { NODE_OPTIONS: '--max-old-space-size=1', KR_USER: 'a' }, timeoutMs: 20_000 },
    );
    expect(r.stdout).toBe('a|-');
  });
});

describe('crearLog: el log de la tarea no se traga sus propios fallos', () => {
  const ahora = () => new Date('2026-11-25T10:00:00.000Z');
  it('escribe la línea con fecha por la consola y en actualizar.log', () => {
    const out: string[] = [];
    const ficheros: Array<[string, string]> = [];
    const log = crearLog(ADMIN, {
      out: (l: string) => out.push(l),
      err: () => {
        throw new Error('no debe avisar');
      },
      append: (f: string, t: string) => ficheros.push([f, t]),
      now: ahora,
    });
    log('hola');
    expect(out).toEqual(['2026-11-25T10:00:00.000Z hola']);
    expect(ficheros).toEqual([
      [join(ADMIN, 'logs', 'actualizar.log'), '2026-11-25T10:00:00.000Z hola\n'],
    ]);
  });
  it('si no puede escribir el fichero lo dice por stderr (con la ruta y el motivo) y sigue', () => {
    const out: string[] = [];
    const err: string[] = [];
    const log = crearLog(ADMIN, {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      append: () => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      },
      now: ahora,
    });
    expect(() => log('hola')).not.toThrow();
    expect(out).toEqual(['2026-11-25T10:00:00.000Z hola']);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(join(ADMIN, 'logs', 'actualizar.log'));
    expect(err[0]).toContain('EPERM');
  });
});
