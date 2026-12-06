import type { EnergyConfig, EnergyStats } from '@krakenos/types';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  };
});
vi.mock('@/lib/api', () => ({ api: apiMock, ApiRequestError: class extends Error {} }));

import { EnergyPage } from '@/pages/EnergyPage';
import { Toaster } from '@/components/ui/toast';
import { useAuthStore } from '@/store/auth.store';
import { useToastStore } from '@/store/toast.store';

function stats(over: Partial<EnergyStats> = {}): EnergyStats {
  return {
    range: 'day',
    buckets: [{ timestamp: '2026-07-10T10:00:00.000Z', powerW: 100, energyWh: 100 }],
    totalEnergyWh: 1500,
    previousTotalEnergyWh: 1000,
    pricePerKwh: 0.15,
    currency: '€',
    totalCost: 0.23,
    previousTotalCost: 0.15,
    devices: [
      {
        deviceId: 'plug-tv',
        name: 'TV',
        room: 'Salón',
        energyWh: 1500,
        cost: 0.23,
        buckets: [],
      },
    ],
    ...over,
  };
}

const config: EnergyConfig = { pricePerKwh: 0.15, currency: '€' };

function asRole(role: 'admin' | 'viewer') {
  useAuthStore.setState({
    user: { id: 'u', email: 'a@b.c', displayName: 'A', role, createdAt: '', updatedAt: '' },
    tokens: { accessToken: 't', expiresIn: 900 },
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <EnergyPage />
      <Toaster />
    </MemoryRouter>,
  );
}

describe('EnergyPage (US-182)', () => {
  beforeEach(() => {
    apiMock.get.mockReset().mockImplementation((path: string) => {
      if (path.startsWith('/energy/stats')) return Promise.resolve(stats());
      if (path === '/energy/config') return Promise.resolve(config);
      if (path === '/energy/alerts') return Promise.resolve([]);
      if (path === '/iot/devices') return Promise.resolve([]);
      return Promise.resolve({});
    });
    apiMock.put.mockReset().mockResolvedValue(config);
    useToastStore.setState({ toasts: [] });
    asRole('admin');
  });

  it('muestra el consumo total, coste y desglose por dispositivo', async () => {
    renderPage();
    // Total y el único dispositivo comparten valor (1.5 kWh): ≥1 aparición.
    expect((await screen.findAllByText('1,50 kWh')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('0,23 €').length).toBeGreaterThan(0); // coste
    expect(screen.getByText('TV')).toBeInTheDocument();
    expect(screen.getByText('+50%')).toBeInTheDocument(); // vs anterior
  });

  // El eje y la tarjeta de total usan la MISMA unidad, y el título la dice.
  it('el título del gráfico lleva la unidad de la tarjeta de total (kWh)', async () => {
    renderPage();
    expect(await screen.findByText('Consumo (kWh)')).toBeInTheDocument();
  });

  it('con consumos pequeños el gráfico y la tarjeta van en Wh', async () => {
    apiMock.get.mockImplementation((path: string) => {
      if (path.startsWith('/energy/stats')) {
        return Promise.resolve(stats({ totalEnergyWh: 32, devices: [] }));
      }
      if (path === '/energy/config') return Promise.resolve(config);
      return Promise.resolve([]);
    });
    renderPage();
    expect(await screen.findByText('Consumo (Wh)')).toBeInTheDocument();
    expect(await screen.findByText('32 Wh')).toBeInTheDocument();
  });

  it('un admin ve el formulario de precio y lo guarda', async () => {
    apiMock.put.mockResolvedValue({ pricePerKwh: 0.2, currency: '€' });
    renderPage();
    const user = userEvent.setup();
    const priceInput = await screen.findByLabelText('Precio por kWh');
    // Espera a que la config cargada esté aplicada antes de teclear: si no, el
    // setPrice tardío del efecto re-renderiza en mitad de la interacción y el
    // click puede caer en un nodo obsoleto (flaky bajo carga).
    await waitFor(() => expect(priceInput).toHaveValue(0.15));
    await user.clear(priceInput);
    await user.type(priceInput, '0.2');
    await user.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() =>
      expect(apiMock.put).toHaveBeenCalledWith('/energy/config', {
        pricePerKwh: 0.2,
        currency: '€',
      }),
    );
  });

  it('un viewer no ve el formulario de precio', async () => {
    asRole('viewer');
    renderPage();
    await screen.findByText('TV');
    expect(screen.queryByLabelText('Precio por kWh')).not.toBeInTheDocument();
  });

  it('muestra el estado vacío sin dispositivos', async () => {
    apiMock.get.mockImplementation((path: string) => {
      if (path.startsWith('/energy/stats'))
        return Promise.resolve(stats({ devices: [], totalEnergyWh: 0, buckets: [] }));
      if (path === '/energy/config') return Promise.resolve(config);
      return Promise.resolve({});
    });
    renderPage();
    expect(await screen.findByText(/Ningún dispositivo reporta consumo/)).toBeInTheDocument();
  });

  describe('estados honestos', () => {
    const sinDatos = 'Aún no hay datos de consumo.';

    it('mientras carga, hay esqueletos y no se dice «sin datos»', async () => {
      apiMock.get.mockImplementation((path: string) => {
        if (path.startsWith('/energy/stats')) return new Promise(() => undefined);
        if (path === '/energy/config') return Promise.resolve(config);
        return Promise.resolve([]);
      });
      const { container } = renderPage();
      await screen.findByText('Consumo total');
      expect(screen.queryByText(sinDatos)).not.toBeInTheDocument();
      expect(screen.queryByText(/Ningún dispositivo reporta consumo/)).not.toBeInTheDocument();
      expect(container.querySelector('.kr-shimmer')).not.toBeNull();
    });

    it('si las estadísticas fallan, lo dice, no pinta «sin datos» y el reintento pinta los datos', async () => {
      let falla = true;
      apiMock.get.mockImplementation((path: string) => {
        if (path.startsWith('/energy/stats'))
          return falla ? Promise.reject(new Error('x')) : Promise.resolve(stats());
        if (path === '/energy/config') return Promise.resolve(config);
        return Promise.resolve([]);
      });
      renderPage();
      expect(await screen.findByText(/No se pudo cargar el consumo/)).toBeInTheDocument();
      expect(screen.queryByText(sinDatos)).not.toBeInTheDocument();
      expect(screen.queryByText(/Ningún dispositivo reporta consumo/)).not.toBeInTheDocument();
      falla = false;
      await userEvent.setup().click(screen.getByRole('button', { name: 'Reintentar' }));
      expect(await screen.findByText('TV')).toBeInTheDocument();
      expect(screen.queryByText(/No se pudo cargar el consumo/)).not.toBeInTheDocument();
    });

    it('si el precio no carga, se dice y no se puede guardar', async () => {
      apiMock.get.mockImplementation((path: string) => {
        if (path.startsWith('/energy/stats')) return Promise.resolve(stats());
        if (path === '/energy/config') return Promise.reject(new Error('x'));
        return Promise.resolve([]);
      });
      renderPage();
      expect(await screen.findByText('No se pudo cargar el precio.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Guardar' })).toBeDisabled();
    });
  });
});
