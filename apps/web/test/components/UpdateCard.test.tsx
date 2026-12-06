import type { UpdatePlan } from '@krakenos/types';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => {
  // `getList` delega en `get` para que los mocks por ruta que ya existen
  // sigan valiendo tal cual: es el mismo GET, con la forma comprobada.
  const get = vi.fn();
  return {
    get,
    getList: vi.fn((path: string) => get(path)),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    del: vi.fn(),
  };
});
vi.mock('@/lib/api', () => ({
  api: apiMock,
  ApiRequestError: class ApiRequestError extends Error {},
}));

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/store/toast.store', () => ({ toast: toastMock }));

import { setLocale } from '@/lib/i18n';
import { UpdateCard } from '@/components/settings/UpdateCard';
import { useAuthStore } from '@/store/auth.store';

const basePlan: UpdatePlan = {
  enabled: true,
  current: '1.0.0',
  latest: '1.2.0',
  updateAvailable: true,
  mode: 'systemd',
  canSelfUpdate: true,
  dockerCommand: null,
  inProgress: false,
  inProgressSince: null,
  maintenanceWindow: null,
  lastResult: null,
  blockedReason: null,
  requiredNode: null,
  helperReady: true,
};

function setAdmin(role: 'admin' | 'viewer' = 'admin') {
  useAuthStore.setState({
    user: {
      id: 'u1',
      email: 'a@b.c',
      role,
      status: 'active',
      uiMode: 'advanced',
      locale: 'es',
    } as never,
  });
}

describe('UpdateCard — actualización one-click (US-116 / US-190)', () => {
  beforeEach(() => {
    apiMock.get.mockReset();
    apiMock.post.mockReset();
    toastMock.success.mockReset();
    toastMock.error.mockReset();
    setAdmin('admin');
  });
  afterEach(() => setLocale('es', { persist: false }));

  it('muestra la versión instalada y avisa de una actualización disponible', async () => {
    apiMock.get.mockResolvedValue(basePlan);
    render(<UpdateCard />);
    await screen.findByText('1.0.0');
    expect(await screen.findByText(/Actualización disponible/)).toBeInTheDocument();
    expect(screen.getByText(/1\.2\.0/)).toBeInTheDocument();
  });

  it('el admin puede aplicar la actualización (systemd) y sale toast de inicio', async () => {
    apiMock.get.mockResolvedValue(basePlan);
    apiMock.post.mockResolvedValue({ started: true, mode: 'systemd', message: 'Actualizando…' });
    render(<UpdateCard />);
    const btn = await screen.findByRole('button', { name: /Actualizar ahora/ });
    fireEvent.click(btn);
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/system/update/apply', {}));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
  });

  it('un viewer no ve el botón de actualizar', async () => {
    setAdmin('viewer');
    apiMock.get.mockResolvedValue(basePlan);
    render(<UpdateCard />);
    await screen.findByText(/Actualización disponible/);
    expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
  });

  it('en Docker muestra el comando manual en vez del botón', async () => {
    apiMock.get.mockResolvedValue({
      ...basePlan,
      mode: 'docker',
      canSelfUpdate: false,
      dockerCommand: 'docker compose pull && docker compose up -d',
    });
    render(<UpdateCard />);
    expect(await screen.findByText(/docker compose pull/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
  });

  it.each([
    ['canSelfUpdate false', { canSelfUpdate: false }],
    ['helperReady false', { helperReady: false }],
  ] as const)(
    'windows-service sin tarea (%s): taskMissing, sin botón ni comando sudo',
    async (_caso, over) => {
      apiMock.get.mockResolvedValue({
        ...basePlan,
        mode: 'windows-service',
        dockerCommand: null,
        ...over,
      });
      render(<UpdateCard />);
      expect(await screen.findByText(/1\.2\.0/)).toBeInTheDocument();
      expect(
        await screen.findByText(/tarea de actualización que instala el instalador de Windows/),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/sudo krakenos-setup/)).not.toBeInTheDocument();
      expect(screen.queryByText(/docker compose pull/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Copiar/i })).not.toBeInTheDocument();
    },
  );

  it('indica que estás al día', async () => {
    apiMock.get.mockResolvedValue({ ...basePlan, latest: '1.0.0', updateAvailable: false });
    render(<UpdateCard />);
    expect(await screen.findByText(/Estás al día/)).toBeInTheDocument();
  });

  it('muestra desactivada cuando no hay repo configurado', async () => {
    apiMock.get.mockResolvedValue({
      ...basePlan,
      enabled: false,
      updateAvailable: false,
      latest: null,
    });
    render(<UpdateCard />);
    expect(await screen.findByText(/desactivada/)).toBeInTheDocument();
  });

  // US-232: un actualizador atascado dejaba la card en «en curso» para siempre.
  it('con una actualización en curso, el admin puede cancelarla y se refresca el plan', async () => {
    apiMock.get.mockResolvedValue({
      ...basePlan,
      inProgress: true,
      inProgressSince: '2026-07-29T12:00:00.000Z',
    });
    apiMock.post.mockResolvedValue({ cancelled: true, message: 'Actualización cancelada.' });
    render(<UpdateCard />);
    const btn = await screen.findByRole('button', { name: /Cancelar actualización/ });
    // Mientras está en curso, no se ofrece relanzarla.
    expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
    fireEvent.click(btn);
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/system/update/cancel'));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
    // Recarga el plan tras cancelar (1 al montar + 1 tras cancelar).
    expect(apiMock.get.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('un viewer no ve el botón de cancelar', async () => {
    setAdmin('viewer');
    apiMock.get.mockResolvedValue({ ...basePlan, inProgress: true, inProgressSince: null });
    render(<UpdateCard />);
    await screen.findByText(/Actualización en curso/);
    expect(screen.queryByRole('button', { name: /Cancelar/ })).not.toBeInTheDocument();
  });

  it('muestra el resultado revertido de la última actualización', async () => {
    apiMock.get.mockResolvedValue({
      ...basePlan,
      updateAvailable: false,
      latest: '1.0.0',
      lastResult: {
        ok: false,
        rolledBack: true,
        fromVersion: '1.0.0',
        targetVersion: '1.2.0',
        steps: [],
        finishedAt: '2026-07-13T10:00:00.000Z',
      },
    });
    render(<UpdateCard />);
    expect(await screen.findByText(/revertida a 1\.0\.0/)).toBeInTheDocument();
  });

  it('una versión que exige más Node no ofrece el botón y explica qué hacer', async () => {
    apiMock.get.mockResolvedValue({
      ...basePlan,
      blockedReason: 'NODE_TOO_OLD',
      requiredNode: '24',
    });
    render(<UpdateCard />);
    expect(await screen.findByText(/necesita Node 24 o superior/)).toBeInTheDocument();
    expect(screen.getByText(/sudo bash scripts\/install\.sh --update/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
  });

  it('el bloqueo por Node es un aviso permanente (no role=alert) y el comando va en código', async () => {
    apiMock.get.mockResolvedValue({
      ...basePlan,
      blockedReason: 'NODE_TOO_OLD',
      requiredNode: '24',
    });
    render(<UpdateCard />);
    const aviso = (await screen.findByText(/necesita Node 24 o superior/)).closest('[role="note"]');
    expect(aviso).not.toBeNull();
    expect(aviso).toHaveTextContent(/sudo bash scripts\/install\.sh --update/);
    expect(aviso?.querySelector('code')?.textContent).toBe('sudo bash scripts/install.sh --update');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('muestra el motivo cuando la última actualización se negó por el Node', async () => {
    apiMock.get.mockResolvedValue({
      ...basePlan,
      updateAvailable: false,
      lastResult: {
        ok: false,
        rolledBack: false,
        fromVersion: '1.0.0',
        targetVersion: '1.2.0',
        steps: [{ step: 'fetch', status: 'failed', code: 'NODE_TOO_OLD', detail: 'x' }],
        finishedAt: '2026-07-13T10:00:00.000Z',
      },
    });
    render(<UpdateCard />);
    const aviso = (await screen.findByText(/necesita un Node más reciente/)).closest(
      '[role="note"]',
    );
    expect(aviso).not.toBeNull();
    expect(aviso?.querySelector('code')?.textContent).toBe('sudo bash scripts/install.sh --update');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('UpdateCard: un fallo no se pinta como «comprobación desactivada»', () => {
  beforeEach(() => setAdmin());

  it('dice que no se pudo comprobar y reintenta', async () => {
    apiMock.get.mockReset().mockRejectedValueOnce(new Error('red'));
    apiMock.get.mockResolvedValue(basePlan);
    render(<UpdateCard />);

    expect(
      await screen.findByText('No se pudo comprobar si hay una actualización.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Comprobación de actualizaciones desactivada/),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByText(/disponible/i)).toBeInTheDocument();
  });

  it('si el servidor dice que está desactivada, sigue diciéndolo', async () => {
    apiMock.get.mockReset().mockResolvedValue({ ...basePlan, enabled: false });
    render(<UpdateCard />);
    expect(
      await screen.findByText(/Comprobación de actualizaciones desactivada/),
    ).toBeInTheDocument();
  });
});

describe('UpdateCard: refresco que falla con el plan ya leído', () => {
  it('conserva el plan y lo marca como viejo', async () => {
    setAdmin();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // Con `inProgress` el sondeo arranca AL MONTAR (use-polling corre al activarse):
      // la 1.ª lectura es la carga y la 2.ª el primer sondeo; falla la 3.ª, la del intervalo.
      apiMock.get
        .mockReset()
        .mockResolvedValueOnce({ ...basePlan, inProgress: true })
        .mockResolvedValueOnce({ ...basePlan, inProgress: true });
      apiMock.get.mockRejectedValue(new Error('red'));
      render(<UpdateCard />);
      expect(await screen.findByText(/en curso|Actualizando/i)).toBeInTheDocument();
      expect(screen.queryByText('Datos obsoletos')).not.toBeInTheDocument();

      await vi.advanceTimersByTimeAsync(5100);
      expect(await screen.findByText('Datos obsoletos')).toBeInTheDocument();
      expect(
        screen.queryByText('No se pudo comprobar si hay una actualización.'),
      ).not.toBeInTheDocument();
      expect(screen.getByText('1.0.0')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('UpdateCard: sin señales fijas', () => {
  beforeEach(() => {
    apiMock.get.mockReset();
    setAdmin('admin');
  });

  it('«Comprobado contra…» va sin punto de estado (era un verde fijo que no medía nada)', async () => {
    apiMock.get.mockResolvedValue(basePlan);
    render(<UpdateCard />);
    await screen.findByText(/Comprobado contra/);
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});

describe('UpdateCard: actualización por paquete', () => {
  const packagePlan: UpdatePlan = { ...basePlan, mode: 'package', canSelfUpdate: true };
  const result = (over: Partial<NonNullable<UpdatePlan['lastResult']>>) => ({
    ok: false,
    rolledBack: false,
    fromVersion: '1.0.0',
    targetVersion: '1.2.0',
    steps: [],
    finishedAt: '2026-07-13T10:00:00.000Z',
    ...over,
  });

  beforeEach(() => {
    apiMock.get.mockReset();
    apiMock.post.mockReset();
    setAdmin('admin');
  });

  it('con el helper activo ofrece «Actualizar ahora» y lanza la actualización', async () => {
    apiMock.get.mockResolvedValue(packagePlan);
    apiMock.post.mockResolvedValue({ started: true, mode: 'package', message: 'x' });
    render(<UpdateCard />);
    fireEvent.click(await screen.findByRole('button', { name: /Actualizar ahora/ }));
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/system/update/apply', {}));
  });

  it('sin el helper no hay botón: muestra el comando para activarlo, copiable', async () => {
    apiMock.get.mockResolvedValue({ ...packagePlan, helperReady: false });
    render(<UpdateCard />);
    expect(await screen.findByText(/activar el helper de root/)).toBeInTheDocument();
    expect(screen.getByText('sudo krakenos-setup --with-helper')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copiar comando/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
  });

  it('un viewer sin helper no ve el comando ni el botón (no puede hacer nada con él)', async () => {
    setAdmin('viewer');
    apiMock.get.mockResolvedValue({ ...packagePlan, helperReady: false });
    render(<UpdateCard />);
    await screen.findByText(/Actualización disponible/);
    expect(screen.queryByText('sudo krakenos-setup --with-helper')).not.toBeInTheDocument();
  });

  it.each([
    ['NOT_AN_UPGRADE', /no es más nueva que la instalada/],
    ['MIN_FROM', /versión intermedia/],
    ['BAD_SIGNATURE', /no pasa la comprobación de firma/],
    ['BAD_PACKAGE', /no coincide con su manifiesto firmado/],
    ['NO_ARTIFACT', /no trae paquete para este sistema/],
    ['INSTALL_REFUSED', /el sistema no permitió instalar el paquete/],
  ] as const)(
    'el rechazo %s se explica con su propio mensaje, sin culpar al usuario',
    async (code, msg) => {
      apiMock.get.mockResolvedValue({
        ...packagePlan,
        updateAvailable: false,
        lastResult: result({
          steps: [{ step: 'fetch', status: 'failed', code, detail: 'texto crudo del servidor' }],
        }),
      });
      render(<UpdateCard />);
      const aviso = (await screen.findByText(msg)).closest('[role="note"]');
      expect(aviso).toHaveTextContent(/No se ha (instalado|cambiado) nada/);
      expect(screen.queryByText(/texto crudo del servidor/)).not.toBeInTheDocument();
    },
  );

  it('revertida: dice que se restauró la base y se reinstaló el paquete anterior', async () => {
    apiMock.get.mockResolvedValue({
      ...packagePlan,
      updateAvailable: false,
      lastResult: result({
        rolledBack: true,
        steps: [{ step: 'rollback', status: 'ok' }],
      }),
    });
    render(<UpdateCard />);
    expect(
      await screen.findByText(
        /se restauró la base de datos y se reinstaló el paquete anterior \(1\.0\.0\)/,
      ),
    ).toBeInTheDocument();
  });

  it('la nueva nunca se instaló (STILL_INSTALLED): no dice que se reinstaló nada, dice qué sigue instalado', async () => {
    apiMock.get.mockResolvedValue({
      ...packagePlan,
      updateAvailable: false,
      lastResult: result({
        steps: [{ step: 'rollback', status: 'ok', code: 'STILL_INSTALLED', detail: 'x' }],
      }),
    });
    render(<UpdateCard />);
    expect(
      await screen.findByText(
        /falló antes de instalarse: no se reinstaló nada y sigue instalada la versión 1\.0\.0/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/se reinstaló el paquete anterior/)).not.toBeInTheDocument();
  });

  describe('tras un fallo: el aviso va primero y no se invita a repetir lo que fallará igual', () => {
    const fallo = (code: string, target = '1.2.0') =>
      result({
        targetVersion: target,
        steps: [{ step: 'fetch', status: 'failed', code: code as never, detail: 'x' }],
      });

    it.each(['BAD_SIGNATURE', 'BAD_PACKAGE', 'MIN_FROM', 'NOT_AN_UPGRADE', 'INSTALL_REFUSED'])(
      '%s con la misma versión destino: sin «Actualizar ahora» y con el aviso ANTES de la disponible',
      async (code) => {
        apiMock.get.mockResolvedValue({ ...packagePlan, lastResult: fallo(code) });
        render(<UpdateCard />);
        const aviso = (await screen.findByText(/La última actualización no se instaló/)).closest(
          '[role="note"]',
        )!;
        const disponible = screen.getByText(/Actualización disponible/);
        expect(
          aviso.compareDocumentPosition(disponible) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
      },
    );

    it('si hay una versión más nueva que la rechazada, se vuelve a ofrecer', async () => {
      apiMock.get.mockResolvedValue({
        ...packagePlan,
        lastResult: fallo('BAD_SIGNATURE', '1.1.0'),
      });
      render(<UpdateCard />);
      expect(await screen.findByRole('button', { name: /Actualizar ahora/ })).toBeInTheDocument();
    });

    it('con la reversión fallida no se invita a reintentar', async () => {
      apiMock.get.mockResolvedValue({
        ...packagePlan,
        lastResult: result({
          steps: [{ step: 'rollback', status: 'failed', detail: 'x' }],
        }),
      });
      render(<UpdateCard />);
      await screen.findByText(/no se pudo revertir/);
      expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
    });

    it('un fallo cualquiera (apt) sí deja reintentar', async () => {
      apiMock.get.mockResolvedValue({
        ...packagePlan,
        lastResult: result({ rolledBack: true, steps: [{ step: 'rollback', status: 'ok' }] }),
      });
      render(<UpdateCard />);
      expect(await screen.findByRole('button', { name: /Actualizar ahora/ })).toBeInTheDocument();
    });
  });

  it('primera actualización por paquete: sin paquete anterior lo dice y no finge una reversión completa', async () => {
    apiMock.get.mockResolvedValue({
      ...packagePlan,
      updateAvailable: false,
      lastResult: result({
        rolledBack: false,
        steps: [
          {
            step: 'rollback',
            status: 'failed',
            code: 'NO_PREVIOUS_PACKAGE',
            detail: 'texto libre',
          },
        ],
      }),
    });
    render(<UpdateCard />);
    expect(
      await screen.findByText(/no había un paquete anterior que reinstalar/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/se reinstaló el paquete anterior/)).not.toBeInTheDocument();
  });

  it.each(['package', 'systemd'] as const)(
    'la reversión falló (%s): no dice que se revirtió y avisa de que el sistema puede estar a medias',
    async (mode) => {
      apiMock.get.mockResolvedValue({
        ...packagePlan,
        mode,
        updateAvailable: false,
        lastResult: result({
          rolledBack: false,
          steps: [
            { step: 'rollback', status: 'failed', detail: 'dpkg roto: texto crudo del sistema' },
          ],
        }),
      });
      render(<UpdateCard />);
      expect(await screen.findByText(/no se pudo revertir/)).toBeInTheDocument();
      expect(screen.getByText(/a medias/)).toBeInTheDocument();
      expect(screen.queryByText(/se reinstaló el paquete anterior/)).not.toBeInTheDocument();
      expect(screen.queryByText(/revertida a/)).not.toBeInTheDocument();
      expect(screen.queryByText(/texto crudo del sistema/)).not.toBeInTheDocument();
    },
  );
});

describe('UpdateCard: actualización en Windows (US-291b)', () => {
  const winPlan: UpdatePlan = { ...basePlan, mode: 'windows-service', canSelfUpdate: true };
  const winResult = (over: Partial<NonNullable<UpdatePlan['lastResult']>>) => ({
    ok: false,
    rolledBack: false,
    fromVersion: '1.0.0',
    targetVersion: '1.2.0',
    steps: [],
    finishedAt: '2026-07-13T10:00:00.000Z',
    ...over,
  });

  beforeEach(() => {
    apiMock.get.mockReset();
    apiMock.post.mockReset();
    toastMock.success.mockReset();
    toastMock.error.mockReset();
    setAdmin('admin');
  });
  afterEach(() => setLocale('es', { persist: false }));

  it('«Actualizar ahora» abre la confirmación y no llama a apply', async () => {
    apiMock.get.mockResolvedValue(winPlan);
    render(<UpdateCard />);
    fireEvent.click(await screen.findByRole('button', { name: /Actualizar ahora/ }));
    expect(await screen.findByText('¿Actualizar KrakenOS a la versión 1.2.0?')).toBeInTheDocument();
    expect(
      screen.getByText(/Si la versión nueva no arranca, se vuelve sola a la 1\.0\.0\./),
    ).toBeInTheDocument();
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it('confirmar llama a /system/update/apply una vez; Cancelar no', async () => {
    apiMock.get.mockResolvedValue(winPlan);
    apiMock.post.mockResolvedValue({ started: true, mode: 'windows-service', message: 'x' });
    render(<UpdateCard />);
    fireEvent.click(await screen.findByRole('button', { name: /Actualizar ahora/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancelar' }));
    await waitFor(() =>
      expect(
        screen.queryByText('¿Actualizar KrakenOS a la versión 1.2.0?'),
      ).not.toBeInTheDocument(),
    );
    expect(apiMock.post).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: /Actualizar ahora/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sí, actualizar' }));
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/system/update/apply', {}));
    expect(apiMock.post).toHaveBeenCalledTimes(1);
  });

  it.each(['systemd', 'package'] as const)(
    '%s sigue sin confirmación: «Actualizar ahora» llama a apply directo',
    async (mode) => {
      apiMock.get.mockResolvedValue({ ...basePlan, mode });
      apiMock.post.mockResolvedValue({ started: true, mode, message: 'x' });
      render(<UpdateCard />);
      fireEvent.click(await screen.findByRole('button', { name: /Actualizar ahora/ }));
      await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/system/update/apply', {}));
      expect(screen.queryByText(/¿Actualizar KrakenOS/)).not.toBeInTheDocument();
    },
  );

  it('revertida en Windows: dice que se restauró la base y se reinstaló la versión anterior', async () => {
    apiMock.get.mockResolvedValue({
      ...winPlan,
      updateAvailable: false,
      latest: '1.0.0',
      lastResult: winResult({ rolledBack: true, steps: [{ step: 'rollback', status: 'ok' }] }),
    });
    render(<UpdateCard />);
    expect(
      await screen.findByText(
        /se restauró la base de datos y se reinstaló la versión anterior \(1\.0\.0\)/,
      ),
    ).toBeInTheDocument();
  });

  it('rollback fallido en Windows: lastRollbackFailedWindows (sin reintentar)', async () => {
    apiMock.get.mockResolvedValue({
      ...winPlan,
      updateAvailable: false,
      latest: '1.0.0',
      lastResult: winResult({ steps: [{ step: 'rollback', status: 'failed' }] }),
    });
    render(<UpdateCard />);
    expect(
      await screen.findByText(/no se pudo revertir, así que KrakenOS puede haber quedado a medias/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
    expect(
      screen.getByText(/%ProgramData%\\KrakenOS-admin\\logs\\actualizar\.log/),
    ).toBeInTheDocument();
  });

  it('un viewer con windows-service sin tarea no ve taskMissing ni nada que pida acción', async () => {
    setAdmin('viewer');
    apiMock.get.mockResolvedValue({ ...winPlan, helperReady: false });
    render(<UpdateCard />);
    expect(await screen.findByText(/1\.2\.0/)).toBeInTheDocument();
    expect(
      screen.queryByText(/tarea de actualización que instala el instalador/),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Actualizar ahora/ })).not.toBeInTheDocument();
  });

  it('INSTALL_REFUSED en Windows: installRefusedWindows', async () => {
    apiMock.get.mockResolvedValue({
      ...winPlan,
      lastResult: winResult({
        steps: [{ step: 'apply', status: 'failed', code: 'INSTALL_REFUSED' }],
      }),
    });
    render(<UpdateCard />);
    expect(
      await screen.findByText(
        /Windows no tenía todo lo necesario para instalarla con vuelta atrás/,
      ),
    ).toBeInTheDocument();
  });
});
