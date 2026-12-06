import type { IntegrationField } from '@krakenos/types';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// El hub carga el catálogo vía el `api` genérico; lo stubbeamos.
const apiMock = vi.hoisted(() => {
  // `getList` delega en `get` para que los mocks por ruta que ya existen
  // sigan valiendo tal cual: es el mismo GET, con la forma comprobada.
  const get = vi.fn();
  return {
    get,
    getList: vi.fn((path: string) => get(path)),
    post: vi.fn(),
    put: vi.fn(),
    del: vi.fn(),
    patch: vi.fn(),
  };
});
vi.mock('@/lib/api', () => ({ api: apiMock, ApiRequestError: class extends Error {} }));

import { changeLocale, setLocale } from '@/lib/i18n';
import { ConnectPage } from '@/pages/ConnectPage';
import { useAuthStore } from '@/store/auth.store';
import { useToastStore } from '@/store/toast.store';

function view(
  domain: string,
  kinds: { kind: string; label: string; fields?: IntegrationField[]; zeroConfig?: boolean }[],
) {
  return {
    domain,
    kinds: kinds.map((k) => ({ domain, fields: [], ...k })),
    current: null,
    effectiveKind: kinds[0]?.kind ?? 'mock',
    source: 'env',
  };
}

const DOMAINS = [
  view('driver', [
    { kind: 'mock', label: 'Modo demostración', zeroConfig: true },
    {
      kind: 'openwrt',
      label: 'OpenWrt',
      fields: [
        { key: 'host', type: 'host', required: true },
        { key: 'password', type: 'password', required: true, secret: true },
      ],
    },
  ]),
  view('vpn', [{ kind: 'mock', label: 'Demo', zeroConfig: true }]),
  view('iot', [{ kind: 'mock', label: 'Demo', zeroConfig: true }]),
  view('cameras', [{ kind: 'mock', label: 'Demo', zeroConfig: true }]),
  view('firewall', [{ kind: 'mock', label: 'Demo', zeroConfig: true }]),
  view('vlan', [{ kind: 'mock', label: 'Demo', zeroConfig: true }]),
  view('qos', [{ kind: 'mock', label: 'Demo', zeroConfig: true }]),
  view('dns', [{ kind: 'mock', label: 'Demo', zeroConfig: true }]),
];

function renderPage() {
  render(
    <MemoryRouter initialEntries={['/connect']}>
      <Routes>
        <Route path="/connect" element={<ConnectPage />} />
        <Route path="/vpn" element={<div>PÁGINA VPN</div>} />
        <Route path="/cameras" element={<div>PÁGINA CÁMARAS</div>} />
        <Route path="/settings" element={<div>PÁGINA AJUSTES</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ConnectPage', () => {
  beforeEach(() => {
    apiMock.get.mockReset().mockResolvedValue({ domains: DOMAINS });
    apiMock.put.mockReset().mockResolvedValue({});
    apiMock.post.mockReset().mockResolvedValue({});
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({ user: { id: 'u1', email: 'a@k.test', role: 'admin' } } as never);
  });

  it('agrupa las guías en secciones amables por categoría', async () => {
    renderPage();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Tu red y router' })).toBeInTheDocument(),
    );
    for (const label of [
      'Luces inteligentes',
      'Enchufes e interruptores',
      'Cámaras',
      'Acceso remoto (VPN)',
      'Bloqueo de anuncios (DNS)',
      'Red avanzada',
    ]) {
      expect(screen.getByRole('heading', { name: label })).toBeInTheDocument();
    }
  });

  it('quien administra ve la introducción y el recuadro de modo demostración, y ningún aviso de solo administrador', async () => {
    renderPage();
    expect(await screen.findByText(INTRO_ADMIN)).toBeVisible();
    expect(screen.getByText('¿Solo quieres explorar?')).toBeVisible();
    expect(screen.queryByText(AVISO_NO_ADMIN)).toBeNull();
    expect(screen.queryByText(/Solo un administrador/)).toBeNull();
  });

  describe('en inglés', () => {
    afterEach(() => setLocale('es', { persist: false }));

    it('los títulos de sección salen en inglés, con firewall/vlan/qos juntos en una', async () => {
      await act(async () => {
        await changeLocale('en', { persist: false });
      });
      renderPage();
      expect(await screen.findByRole('heading', { name: 'Your network and router' })).toBeVisible();
      for (const label of [
        'Smart lights',
        'Plugs and switches',
        'Cameras',
        'Remote access (VPN)',
        'Ad blocking (DNS)',
      ]) {
        expect(screen.getByRole('heading', { name: label })).toBeInTheDocument();
      }
      expect(screen.getAllByRole('heading', { name: 'Advanced network' })).toHaveLength(1);
      expect(screen.queryByRole('heading', { name: 'Red avanzada' })).toBeNull();
    });
  });

  it('al pulsar una tarjeta config-style abre el asistente en un slideover', async () => {
    const user = userEvent.setup();
    renderPage();
    const card = await screen.findByRole('button', { name: /OpenWrt/ });
    await user.click(card);

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Conectar OpenWrt')).toBeInTheDocument();
    expect(screen.getAllByText(/Paso 1 de 3/).length).toBeGreaterThan(0);
  });

  it('una tarjeta especial (VPN) navega en vez de abrir el asistente', async () => {
    const user = userEvent.setup();
    renderPage();
    const card = await screen.findByRole('button', { name: /Acceso remoto/ });
    await user.click(card);

    expect(await screen.findByText('PÁGINA VPN')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

const AVISO_NO_ADMIN =
  'Solo un administrador puede conectar integraciones. Aquí ves cómo está cada una.';
const INTRO_ADMIN =
  'Elige el tipo de aparato o función y te guiamos paso a paso, sin tecnicismos. No necesitas salir de aquí ni leer manuales.';

describe('ConnectPage — roles que no son admin', () => {
  const STATUS = {
    states: {
      driver: 'configured',
      vpn: 'demo',
      iot: 'not-configured',
      cameras: 'not-configured',
      firewall: 'not-configured',
      vlan: 'not-configured',
      qos: 'not-configured',
      dns: 'not-configured',
    },
  };

  beforeEach(() => {
    apiMock.get.mockReset().mockImplementation(async (path: string) => {
      if (path === '/integrations/status') return STATUS;
      if (path === '/integrations') throw new Error('un no-admin no debe pedir /integrations');
      return { suggestions: [] };
    });
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({ user: { id: 'u2', email: 'm@k.test', role: 'member' } } as never);
  });

  it('pide /status y nunca /integrations', async () => {
    renderPage();
    await screen.findByText('Estado de tus integraciones');
    const rutas = apiMock.get.mock.calls.map((c) => c[0]);
    expect(rutas).toContain('/integrations/status');
    expect(rutas).not.toContain('/integrations');
  });

  it('muestra el estado una vez por dominio y ninguna tarjeta como «Conectado»', async () => {
    renderPage();
    const bloque = await screen.findByRole('list', { name: 'Estado de tus integraciones' });
    expect(within(bloque).getAllByRole('listitem')).toHaveLength(8);
    expect(within(bloque).getByText('Router').closest('li')).toHaveTextContent('Conectado');
    expect(within(bloque).getByText('VPN').closest('li')).toHaveTextContent('Demostración');
    expect(within(bloque).getByText('Cámaras').closest('li')).toHaveTextContent('Sin configurar');
    // el único «Conectado» es el del bloque de estado, no el de una tarjeta
    expect(screen.getAllByText('Conectado')).toHaveLength(1);
  });

  it('muestra un único aviso arriba y oculta la introducción y el recuadro de modo demostración', async () => {
    renderPage();
    await screen.findByText('Estado de tus integraciones');
    expect(screen.getAllByText(AVISO_NO_ADMIN)).toHaveLength(1);
    expect(screen.getByText(AVISO_NO_ADMIN)).toBeVisible();
    expect(screen.queryByText(INTRO_ADMIN)).toBeNull();
    // «Modo demostración» sigue como nombre de una tarjeta; el recuadro se busca por su título.
    expect(screen.queryByText('¿Solo quieres explorar?')).toBeNull();
  });

  it('una tarjeta bloqueada no repite el aviso, conserva aria-disabled, no navega y conserva el foco', async () => {
    const user = userEvent.setup();
    renderPage();
    const card = await screen.findByRole('button', { name: /OpenWrt/ });
    expect(card).toHaveAttribute('aria-disabled', 'true');
    expect(card).not.toBeDisabled();
    expect(card).toHaveAccessibleDescription(AVISO_NO_ADMIN);
    expect(within(card).queryByText(/Solo un administrador/)).toBeNull();
    card.focus();
    await user.click(card);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('PÁGINA VPN')).not.toBeInTheDocument();
    expect(card).toHaveFocus();
  });

  it('Tuya (su destino no enseña nada a quien no administra) se trata como bloqueada', async () => {
    const user = userEvent.setup();
    renderPage();
    const card = await screen.findByRole('button', { name: /Tuya/ });
    expect(card).toHaveAttribute('aria-disabled', 'true');
    expect(card).toHaveAccessibleDescription(AVISO_NO_ADMIN);
    card.focus();
    await user.click(card);
    expect(card).toHaveFocus();
    expect(screen.queryByText('PÁGINA AJUSTES')).not.toBeInTheDocument();
  });

  it('las tarjetas que solo llevan a una pantalla de lectura siguen activas y navegan', async () => {
    const user = userEvent.setup();
    renderPage();
    const vpn = await screen.findByRole('button', { name: /Acceso remoto/ });
    expect(vpn).not.toHaveAttribute('aria-disabled', 'true');
    expect(within(vpn).queryByText(/Solo un administrador/)).toBeNull();
    await user.click(vpn);
    expect(await screen.findByText('PÁGINA VPN')).toBeInTheDocument();
  });

  it('la tarjeta de Cámaras navega a /cameras para quien no administra', async () => {
    const user = userEvent.setup();
    renderPage();
    const cam = await screen.findByRole('button', { name: /Cámara IP/ });
    expect(cam).not.toHaveAttribute('aria-disabled', 'true');
    await user.click(cam);
    expect(await screen.findByText('PÁGINA CÁMARAS')).toBeInTheDocument();
  });
});

/** Tarjetas de sugerencia del auto-descubrimiento (US-175). */
describe('ConnectPage — detectados en tu red', () => {
  const HUE_SUGGESTION = {
    id: 'hue:192.168.1.2',
    domain: 'iot',
    kind: 'hue',
    label: 'Bridge Philips Hue',
    ip: '192.168.1.2',
    hostname: 'Hue Bridge',
    prefill: { bridgeUrl: 'http://192.168.1.2' },
    source: 'mdns',
    lastSeen: new Date().toISOString(),
  };

  const DOMAINS_WITH_HUE = DOMAINS.map((v) =>
    v.domain === 'iot'
      ? view('iot', [
          { kind: 'mock', label: 'Demo', zeroConfig: true },
          {
            kind: 'hue',
            label: 'Philips Hue',
            fields: [
              { key: 'bridgeUrl', type: 'url', required: true },
              { key: 'appKey', type: 'password', required: true, secret: true },
            ],
          },
        ])
      : v,
  );

  beforeEach(() => {
    apiMock.get.mockReset().mockImplementation((path: string) => {
      if (path === '/integrations') return Promise.resolve({ domains: DOMAINS_WITH_HUE });
      if (path === '/discovery')
        return Promise.resolve({
          suggestions: [HUE_SUGGESTION],
          scanning: false,
          lastScanAt: null,
        });
      return Promise.resolve({});
    });
    apiMock.del.mockReset().mockResolvedValue(undefined);
    useAuthStore.setState({
      user: {
        id: 'u',
        email: 'a@b.c',
        displayName: 'A',
        role: 'admin',
        createdAt: '',
        updatedAt: '',
      },
      tokens: { accessToken: 't', expiresIn: 900 },
    });
    useToastStore.setState({ toasts: [] });
  });

  it('muestra la sugerencia y abre el asistente precargado con la IP detectada', async () => {
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText('Bridge Philips Hue')).toBeInTheDocument();
    expect(screen.getByText(/192\.168\.1\.2/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Conectar' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    // Avanza al paso "Conecta": el campo llega precargado con lo detectado.
    await user.click(screen.getByRole('button', { name: 'Siguiente' }));
    expect(screen.getByLabelText(/^Dirección del bridge/)).toHaveValue('http://192.168.1.2');
  });

  it('descartar una sugerencia llama al API y quita la tarjeta', async () => {
    const user = userEvent.setup();
    renderPage();

    await screen.findByText('Bridge Philips Hue');
    await user.click(screen.getByRole('button', { name: /Descartar Bridge Philips Hue/ }));

    await waitFor(() =>
      expect(apiMock.del).toHaveBeenCalledWith('/discovery/suggestions/hue%3A192.168.1.2'),
    );
    expect(screen.queryByText('Bridge Philips Hue')).not.toBeInTheDocument();
  });
});

describe('ConnectPage · integración conectada', () => {
  it('el distintivo dice «Conectado» y lleva un icono oculto al lector', async () => {
    apiMock.get.mockReset().mockResolvedValue({
      domains: DOMAINS.map((d) =>
        d.domain === 'driver'
          ? { ...d, current: { kind: 'openwrt', enabled: true, config: {} } }
          : d,
      ),
    });
    renderPage();
    const insignia = await screen.findByText('Conectado');
    expect(insignia.textContent).toBe('Conectado');
    expect(insignia.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });
});
