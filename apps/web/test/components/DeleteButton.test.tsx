import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DeleteButton } from '@/components/ui/delete-button';

describe('DeleteButton', () => {
  /**
   * US-235 (AUD3-29): la auditoría contó 11 borrados que no confirmaban nada — un
   * toque y el peer de VPN o la regla de firewall desaparecían. La confirmación
   * vive en el componente compartido, así que cubre los once.
   */
  describe('confirmación de dos pasos', () => {
    it('el primer click NO borra: pide confirmar', () => {
      const onDelete = vi.fn().mockResolvedValue(undefined);
      render(<DeleteButton onDelete={onDelete}>Eliminar</DeleteButton>);

      fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));

      expect(onDelete).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Confirmar' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancelar' })).toBeInTheDocument();
    });

    it('con `disabled`, el click no arma la confirmación', () => {
      const onDelete = vi.fn().mockResolvedValue(undefined);
      render(
        <DeleteButton onDelete={onDelete} disabled>
          Eliminar
        </DeleteButton>,
      );

      const boton = screen.getByRole('button', { name: 'Eliminar' });
      expect(boton).toBeDisabled();
      fireEvent.click(boton);

      expect(screen.queryByRole('button', { name: 'Confirmar' })).toBeNull();
      expect(onDelete).not.toHaveBeenCalled();
    });

    it('el segundo click sí borra', async () => {
      const onDelete = vi.fn().mockResolvedValue(undefined);
      render(<DeleteButton onDelete={onDelete}>Eliminar</DeleteButton>);

      fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));

      await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
    });

    it('el grupo armado lleva items-center por defecto y acepta armedClassName', () => {
      const { unmount } = render(
        <DeleteButton onDelete={() => Promise.resolve()}>Eliminar</DeleteButton>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
      expect(screen.getByRole('group').className).toBe('inline-flex gap-1 items-center');
      unmount();
      render(
        <DeleteButton armedClassName="flex-col" onDelete={() => Promise.resolve()}>
          Eliminar
        </DeleteButton>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
      expect(screen.getByRole('group').className).toBe('inline-flex gap-1 flex-col');
    });

    it('«Cancelar» vuelve atrás sin borrar', () => {
      const onDelete = vi.fn().mockResolvedValue(undefined);
      render(<DeleteButton onDelete={onDelete}>Eliminar</DeleteButton>);

      fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

      expect(onDelete).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Eliminar' })).toBeInTheDocument();
    });

    it('el foco pasa a «Confirmar» para no perder al usuario de teclado', () => {
      render(<DeleteButton onDelete={() => Promise.resolve()}>Eliminar</DeleteButton>);
      fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));

      expect(screen.getByRole('button', { name: 'Confirmar' })).toHaveFocus();
    });

    it('se desarma solo: un click distraído un minuto después no borra', () => {
      vi.useFakeTimers();
      try {
        const onDelete = vi.fn().mockResolvedValue(undefined);
        render(<DeleteButton onDelete={onDelete}>Eliminar</DeleteButton>);
        fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));

        act(() => {
          vi.advanceTimersByTime(10000);
        });

        expect(screen.queryByRole('button', { name: 'Confirmar' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Eliminar' })).toBeInTheDocument();
        expect(onDelete).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('sigue armado a los 9 s', () => {
      vi.useFakeTimers();
      try {
        render(<DeleteButton onDelete={() => Promise.resolve()}>Eliminar</DeleteButton>);
        fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
        act(() => {
          vi.advanceTimersByTime(9000);
        });
        expect(screen.getByRole('button', { name: 'Confirmar' })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('al desarmarse por tiempo, el foco vuelve al botón original', () => {
      vi.useFakeTimers();
      try {
        render(<DeleteButton onDelete={() => Promise.resolve()}>Eliminar</DeleteButton>);
        fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
        expect(screen.getByRole('button', { name: 'Confirmar' })).toHaveFocus();
        act(() => {
          vi.advanceTimersByTime(10000);
        });
        expect(screen.getByRole('button', { name: 'Eliminar' })).toHaveFocus();
      } finally {
        vi.useRealTimers();
      }
    });

    it('«Cancelar» devuelve el foco al botón original', () => {
      render(<DeleteButton onDelete={() => Promise.resolve()}>Eliminar</DeleteButton>);
      fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
      expect(screen.getByRole('button', { name: 'Eliminar' })).toHaveFocus();
    });

    it('si el foco ya salió del grupo, desarmarse no lo mueve', () => {
      vi.useFakeTimers();
      try {
        render(
          <div>
            <DeleteButton onDelete={() => Promise.resolve()}>Eliminar</DeleteButton>
            <button type="button">Otro</button>
          </div>,
        );
        fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
        screen.getByRole('button', { name: 'Otro' }).focus();
        act(() => {
          vi.advanceTimersByTime(10000);
        });
        expect(screen.getByRole('button', { name: 'Otro' })).toHaveFocus();
      } finally {
        vi.useRealTimers();
      }
    });

    it('el grupo de confirmación se llama como el botón', () => {
      render(
        <DeleteButton onDelete={() => Promise.resolve()} aria-label="Eliminar escena Cine">
          Eliminar
        </DeleteButton>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Eliminar escena Cine' }));
      const grupo = screen.getByRole('group', { name: 'Eliminar escena Cine' });
      expect(within(grupo).getByRole('button', { name: 'Confirmar' })).toBeInTheDocument();
      expect(within(grupo).getByRole('button', { name: 'Cancelar' })).toBeInTheDocument();
    });

    it('`skipConfirm` borra directo (solo para lo trivial y reversible)', async () => {
      const onDelete = vi.fn().mockResolvedValue(undefined);
      render(
        <DeleteButton onDelete={onDelete} skipConfirm>
          Quitar
        </DeleteButton>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Quitar' }));
      await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
    });
  });

  it('muestra spinner y se deshabilita mientras la petición está en vuelo', async () => {
    let resolve!: () => void;
    const onDelete = vi.fn().mockReturnValue(
      new Promise<void>((r) => {
        resolve = r;
      }),
    );
    render(<DeleteButton onDelete={onDelete}>Eliminar</DeleteButton>);

    fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));

    const btn = await screen.findByRole('button', { name: 'Eliminar' });
    await waitFor(() => expect(btn).toHaveAttribute('aria-disabled', 'true'));
    expect(btn).toHaveAttribute('aria-busy', 'true');

    // Un segundo click no relanza la acción mientras está pendiente.
    fireEvent.click(btn);
    expect(onDelete).toHaveBeenCalledTimes(1);

    resolve();
    await waitFor(() => expect(btn).toHaveAttribute('aria-disabled', 'false'));
  });

  it('no propaga el click a la fila contenedora', () => {
    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick}>
        <DeleteButton onDelete={() => Promise.resolve()}>Eliminar</DeleteButton>
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
    expect(onRowClick).not.toHaveBeenCalled();
  });

  describe('pendiente', () => {
    const pendiente = () => {
      let resolver: () => void = () => {};
      const onDelete = vi.fn(() => new Promise<void>((r) => (resolver = r)));
      render(
        <DeleteButton skipConfirm onDelete={onDelete}>
          Eliminar
        </DeleteButton>,
      );
      const boton = screen.getByRole('button', { name: 'Eliminar' });
      boton.focus();
      fireEvent.click(boton);
      return { boton, onDelete, resolver: () => resolver() };
    };

    it('conserva el foco y anuncia aria-disabled sin usar `disabled`', async () => {
      const { boton, resolver } = pendiente();
      expect(boton).toHaveFocus();
      expect(boton).toHaveAttribute('aria-disabled', 'true');
      expect(boton).not.toBeDisabled();
      expect(boton).toHaveAttribute('aria-busy', 'true');
      await act(async () => resolver());
      expect(boton).toHaveAttribute('aria-disabled', 'false');
    });

    it('un segundo clic mientras está pendiente no vuelve a borrar', () => {
      const { boton, onDelete } = pendiente();
      fireEvent.click(boton);
      expect(onDelete).toHaveBeenCalledTimes(1);
    });

    describe('flujo con confirmación', () => {
      const confirmar = (onDelete: () => Promise<unknown>) => {
        render(<DeleteButton onDelete={onDelete}>Eliminar</DeleteButton>);
        fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
        fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
        return screen.getByRole('button', { name: 'Eliminar' });
      };

      it('tras confirmar, el foco queda en el botón principal con aria-disabled', () => {
        const boton = confirmar(() => new Promise<void>(() => {}));
        expect(boton).toHaveFocus();
        expect(boton).toHaveAttribute('aria-disabled', 'true');
      });

      it('si la acción falla, el foco sigue ahí y Enter vuelve a armar', async () => {
        // Como los handlers reales: capturan el fallo, avisan y resuelven (si rechazara, el rechazo
        // saldría sin capturar de `handle`, que no tiene catch).
        let fallar: () => void = () => {};
        const boton = confirmar(() => new Promise<void>((r) => (fallar = r)));
        await act(async () => fallar());
        await waitFor(() => expect(boton).toHaveAttribute('aria-disabled', 'false'));
        expect(boton).toHaveFocus();
        fireEvent.click(boton); // Enter sobre un button dispara click
        expect(screen.getByRole('button', { name: 'Confirmar' })).toBeInTheDocument();
      });

      it('una sola llamada aunque se pulse varias veces mientras está pendiente', () => {
        const onDelete = vi.fn(() => new Promise<void>(() => {}));
        const boton = confirmar(onDelete);
        fireEvent.click(boton);
        fireEvent.click(boton);
        expect(onDelete).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('button', { name: 'Confirmar' })).toBeNull();
      });
    });
  });
});
