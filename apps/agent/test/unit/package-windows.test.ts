import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// prettier-ignore
// @ts-expect-error — script de utilidad en JS puro (fuera del tsconfig del agente).
import { buildTauriConfig, exigirAvisoRust, installerFileName } from '../../../../scripts/package/windows-installer.mjs';
import { tmpDir } from '../helpers/tmp.js';

/** El instalador de Windows (NSIS por el bundler de Tauri): la parte pura. */

const ROOT = resolve(__dirname, '../../../..');
const opts = {
  version: '0.2.0',
  payloadDir: 'C:/ruta/out/krakenos-0.2.0-win-x64',
  hooksPath: 'C:/ruta/packaging/windows/installer-hooks.nsh',
};

describe('buildTauriConfig', () => {
  const c = buildTauriConfig(opts);

  it('activa el bundler solo para NSIS, por equipo', () => {
    expect(c.bundle.active).toBe(true);
    expect(c.bundle.targets).toEqual(['nsis']);
    expect(c.bundle.windows.nsis.installMode).toBe('perMachine');
  });

  it('lleva el paquete como resources en la raíz de la instalación', () => {
    expect(c.bundle.resources).toEqual({ [`${opts.payloadDir}/`]: './' });
  });

  it('apunta los hooks al fichero dado y fija los idiomas', () => {
    expect(c.bundle.windows.nsis.installerHooks).toBe(opts.hooksPath);
    expect(c.bundle.windows.nsis.languages).toEqual(['Spanish', 'English']);
    expect(c.bundle.windows.nsis.displayLanguageSelector).toBe(false);
  });

  it('usa la versión dada', () => {
    expect(c.version).toBe('0.2.0');
  });

  it('no firma (decisión del dueño: sin firma de código)', () => {
    const texto = JSON.stringify(c);
    expect(texto).not.toMatch(/signCommand|certificateThumbprint/);
  });
});

describe('installerFileName', () => {
  it('sigue el patrón KrakenOS-Setup-<v>-x64.exe', () => {
    expect(installerFileName('0.2.0')).toBe('KrakenOS-Setup-0.2.0-x64.exe');
  });
});

describe('tauri.conf.json base', () => {
  const conf = JSON.parse(
    readFileSync(resolve(ROOT, 'apps/window/src-tauri/tauri.conf.json'), 'utf8'),
  );
  it('no activa el bundler ni el IPC global (el override lo hace solo en el build del instalador)', () => {
    expect(conf.bundle.active).toBe(false);
    expect(conf.app.withGlobalTauri).toBe(false);
  });
});

describe('installer-hooks.nsh', () => {
  const nsh = readFileSync(resolve(ROOT, 'packaging/windows/installer-hooks.nsh'), 'utf8');
  const macro = (n: string) => nsh.split(`!macro ${n}`)[1]?.split('!macroend')[0] ?? '';

  it('las cuatro macros existen', () => {
    for (const m of ['PREINSTALL', 'POSTINSTALL', 'PREUNINSTALL', 'POSTUNINSTALL'])
      expect(macro(`NSIS_HOOK_${m}`), m).not.toBe('');
  });

  it('POSTINSTALL aborta con cualquier resultado que no sea un 0 numérico', () => {
    const m = macro('NSIS_HOOK_POSTINSTALL');
    expect(m).toContain('ClearErrors');
    expect(m).toMatch(/\$\{If\} \$\{Errors\}/); // ExecWait que no se lanzó deja `error` en $0
    expect(m).toMatch(/\$\{OrIf\} \$0 != 0/); // `!=` es texto; `<>` leería «error» como 0
    expect(m).not.toContain('<>');
    expect(m).toContain('Abort');
  });

  it('PREINSTALL exige Program Files con separador final y rechaza ..', () => {
    const m = macro('NSIS_HOOK_PREINSTALL');
    expect(m).toContain('StrCpy $1 "$PROGRAMFILES64\\"');
    expect(m).toContain('".."');
    expect(m).toContain('Abort');
    expect(m).not.toMatch(/StrCmpS/); // sin distinguir mayúsculas
  });
});

describe('cierre del instalador: tamaño, licencias y orden del smoke', () => {
  const leer = (r: string) => readFileSync(resolve(ROOT, r), 'utf8');

  it('package-windows.mjs comprueba el instalador contra el presupuesto installer-win-x64', () => {
    const src = leer('scripts/package-windows.mjs');
    expect(src).toContain("'installer-win-x64'");
    expect(src).toContain('checkSize(');
  });

  it('el aviso de terceros de Windows lleva WinSW (MIT), NSIS y Tauri con su texto literal', () => {
    const t = leer('packaging/windows/THIRD-PARTY-WINDOWS.txt');
    expect(t).toContain('Copyright (c) 2008-2020 Kohsuke Kawaguchi');
    expect(t).toContain('ZLIB/LIBPNG LICENSE');
    expect(t).toContain('Copyright (c) 2017 - Present Tauri Apps Contributors');
    expect(t).toContain('Apache License');
    expect(t).not.toMatch(/US-\d+/);
  });

  it('package-windows.mjs lo copia a licenses/ del paquete que instala NSIS', () => {
    const src = leer('scripts/package-windows.mjs');
    expect(src).toContain('THIRD-PARTY-WINDOWS.txt');
    expect(src).toContain("'licenses'");
  });

  it('el aviso de las crates de la ventana se genera en el build y el smoke lo comprueba instalado', () => {
    const ci = leer('.github/workflows/ci.yml');
    expect(ci).toContain(
      'scripts/package/rust-licenses.mjs apps/window/src-tauri "$dir/licenses/THIRD-PARTY-RUST.txt"',
    );
    const smoke = leer('scripts/installer-smoke-windows.ps1');
    expect(smoke).toContain('licenses\\THIRD-PARTY-RUST.txt');
    expect(smoke).toContain('nombra tauri');
    expect(smoke).toContain('nombra wry');
    expect(leer('packaging/windows/THIRD-PARTY-WINDOWS.txt')).toContain('nsis_tauri_utils');
    expect(leer('packaging/windows/THIRD-PARTY-WINDOWS.txt')).toContain('WebView2LoaderStatic');
  });

  it('el smoke recorre la secuencia de la spec: instalar, servicio, reinicio, actualizar, desinstalar sin residuos', () => {
    const src = leer('scripts/installer-smoke-windows.ps1');
    const llamadas = src.slice(src.lastIndexOf('Test-SelectSafeLines\n')).split('\n');
    const orden = llamadas.filter((l) => /^Phase-/.test(l));
    expect(orden).toEqual([
      'Phase-RejectOutsideProgramFiles',
      'Phase-Install',
      'Phase-RejectPlantedDataDir',
      'Phase-Service',
      'Phase-Tls',
      'Phase-Firewall',
      'Phase-Token',
      'Phase-Uninstall',
      'Phase-Upgrade',
      'Phase-FinalUninstall',
      'Phase-UpdateViaTask',
    ]);
    expect(src).toContain('Restart-Service KrakenOS');
  });
});

describe('el diagnóstico de una actualización por la tarea que falla', () => {
  const smoke = readFileSync(resolve(ROOT, 'scripts/installer-smoke-windows.ps1'), 'utf8');
  const diag = smoke.split('function Show-UpdateDiag')[1]?.split('\nfunction ')[0] ?? '';

  it('vuelca el install-error.log, los rastros de NSIS y repite el instalador como SYSTEM si salió con error', () => {
    expect(diag).toContain('Show-InstallErrorLog');
    expect(diag).toContain('Show-RastrosDelInstalador');
    expect(diag).toMatch(/instalador \(anterior \)\?sali[\s\S]*Show-DiagInstaladorSystem/);
  });

  it('busca rastros donde corre SYSTEM y en el temporal del usuario', () => {
    const f = smoke.split('function Show-RastrosDelInstalador')[1]?.split('\nfunction ')[0] ?? '';
    for (const sitio of [
      'KrakenOS-admin',
      'C:\\Windows\\Temp',
      'C:\\Windows\\SystemTemp',
      '$env:TEMP',
    ])
      expect(f, sitio).toContain(sitio.replace('KrakenOS-admin', 'Get-AdminDir'));
  });

  it('el experimento corre el mismo instalador como SYSTEM con las dos formas de lanzarlo, con y sin ventana', () => {
    const f = smoke.split('function Show-DiagInstaladorSystem')[1]?.split('\nfunction ')[0] ?? '';
    expect(f).toContain("spawn(exe, ['/S'], { cwd, windowsHide: true })"); // igual que crearRun
    expect(f).toContain("Start-Process -FilePath $Exe -ArgumentList '/S' -Wait -PassThru");
    expect(f).toContain('Stop-Process'); // sin ventana
    expect(f).toContain('CON la ventana abierta');
    expect(f).toContain('CONCLUSIÓN');
  });

  it('el experimento de SYSTEM no corre en la corrida que se esperaba fallar (la 0.0.3 rota)', () => {
    expect(diag).toContain('$script:RunEsperado');
    expect(smoke).toContain('$script:RunEsperado = $e.startedAt');
  });

  it('espera a que Actualizar esté libre justo antes de cada Start-Tarea (ni la corrida anterior ni su cola)', () => {
    const lineas = smoke.split('\n');
    const llamadas = lineas.flatMap((l, i) => (/^\s*Start-Tarea '/.test(l) ? [i] : []));
    expect(llamadas.length).toBeGreaterThanOrEqual(3);
    for (const i of llamadas)
      expect(lineas.slice(Math.max(0, i - 3), i).join('\n'), `línea ${i + 1}`).toContain(
        'Wait-TareaLibre',
      );
  });
});

describe('exigirAvisoRust', () => {
  it('falla nombrando el comando si falta licenses/THIRD-PARTY-RUST.txt y pasa si existe', () => {
    const d = tmpDir('kr-aviso-');
    try {
      expect(() => exigirAvisoRust(d)).toThrow(/rust-licenses\.mjs apps\/window\/src-tauri/);
      mkdirSync(join(d, 'licenses'));
      writeFileSync(join(d, 'licenses', 'THIRD-PARTY-RUST.txt'), 'x');
      expect(() => exigirAvisoRust(d)).not.toThrow();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
