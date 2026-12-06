import type { AccessSchedule, BlockReason } from '@krakenos/types';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluateBlocked } from '../../src/modules/access/blocked-eval.js';
import { activeBlockedMacs } from '../../src/modules/access/schedule-eval.js';

/**
 * Propiedades de `evaluateBlocked`: una por fila de la tabla de fuentes del
 * comentario de cabecera (manual, horario, pausa) y por la trampa de
 * `pausedUntil`, que no se limpia al expirar y se compara siempre con `now`.
 */

const MAC = 'aa:aa:aa:aa:aa:aa';
const OTRA = 'bb:bb:bb:bb:bb:bb';
const ORDEN: BlockReason[] = ['manual', 'schedule', 'paused'];

const minutoDelDia = fc.integer({ min: 0, max: 1439 });

const horario: fc.Arbitrary<AccessSchedule> = fc
  .record({
    mac: fc.constantFrom(MAC, OTRA),
    enabled: fc.boolean(),
    days: fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { maxLength: 7 }),
    startMinute: minutoDelDia,
    endMinute: minutoDelDia,
  })
  .map((p) => ({
    id: 's1',
    name: 'Prop',
    personId: null,
    createdAt: '2026-07-03T00:00:00.000Z',
    ...p,
  }));

const horarios = fc.array(horario, { maxLength: 6 });
const ahora = fc.date({
  min: new Date(2020, 0, 1),
  max: new Date(2032, 11, 31),
  noInvalidDate: true,
});
const desfaseMs = fc.integer({ min: 1, max: 30 * 24 * 3_600_000 });

/** Un caso base con las tres fuentes apagadas, sobre el que cada fila enciende la suya. */
function inerte(now: Date) {
  return { isBlocked: false, pausedUntil: null, schedules: [], mac: MAC, now };
}

describe('evaluateBlocked (propiedades)', () => {
  it('fila manual: isBlocked=true da la razón «manual», sea cual sea el resto', () => {
    fc.assert(
      fc.property(horarios, ahora, (schedules, now) => {
        const r = evaluateBlocked({ ...inerte(now), isBlocked: true, schedules });
        expect(r.blocked).toBe(true);
        expect(r.reasons).toContain('manual');
      }),
    );
  });

  it('fila manual: con isBlocked=false nunca aparece «manual»', () => {
    fc.assert(
      fc.property(horarios, ahora, (schedules, now) => {
        const r = evaluateBlocked({ ...inerte(now), schedules });
        expect(r.reasons).not.toContain('manual');
      }),
    );
  });

  it('fila pausa: una pausa en el futuro bloquea y devuelve su fin', () => {
    fc.assert(
      fc.property(ahora, desfaseMs, (now, delta) => {
        const fin = new Date(now.getTime() + delta);
        const r = evaluateBlocked({ ...inerte(now), pausedUntil: fin });
        expect(r.blocked).toBe(true);
        expect(r.reasons).toEqual(['paused']);
        expect(r.pausedUntil).toEqual(fin);
      }),
    );
  });

  it('fila pausa caducada: pausedUntil <= now no bloquea y no se devuelve', () => {
    fc.assert(
      fc.property(
        ahora,
        fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 30 * 24 * 3_600_000 })),
        (now, atras) => {
          // atras = 0 es el instante exacto de caducar: la pausa ya no cuenta.
          const r = evaluateBlocked({
            ...inerte(now),
            pausedUntil: new Date(now.getTime() - atras),
          });
          expect(r.blocked).toBe(false);
          expect(r.reasons).toEqual([]);
          expect(r.pausedUntil).toBeNull();
        },
      ),
    );
  });

  it('fila horario: la fuente horario es exactamente activeBlockedMacs (cableado; la semántica la prueba schedule-eval.prop)', () => {
    fc.assert(
      fc.property(horarios, ahora, (schedules, now) => {
        const r = evaluateBlocked({ ...inerte(now), schedules });
        expect(r.reasons.includes('schedule')).toBe(activeBlockedMacs(schedules, now).has(MAC));
      }),
    );
  });

  it('fila horario: los horarios de otra MAC no bloquean a este dispositivo', () => {
    fc.assert(
      fc.property(horarios, ahora, (schedules, now) => {
        const ajenos = schedules.map((s) => ({ ...s, mac: OTRA }));
        const r = evaluateBlocked({ ...inerte(now), schedules: ajenos });
        expect(r.blocked).toBe(false);
      }),
    );
  });

  it('combinación (la fuente horario se toma de activeBlockedMacs: cableado): razones = unión de las fuentes, en orden estable, y blocked ⇔ hay alguna', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(fc.oneof(fc.constant(0), fc.integer({ min: -1000, max: 1000 })), { nil: null }),
        horarios,
        ahora,
        (isBlocked, offsetMs, schedules, now) => {
          const pausedUntil = offsetMs === null ? null : new Date(now.getTime() + offsetMs);
          const r = evaluateBlocked({ isBlocked, pausedUntil, schedules, mac: MAC, now });
          const esperadas = ORDEN.filter(
            (razon) =>
              (razon === 'manual' && isBlocked) ||
              (razon === 'schedule' && activeBlockedMacs(schedules, now).has(MAC)) ||
              (razon === 'paused' && pausedUntil !== null && offsetMs! > 0),
          );
          expect(r.reasons).toEqual(esperadas);
          expect(r.blocked).toBe(esperadas.length > 0);
          expect(r.pausedUntil).toEqual(esperadas.includes('paused') ? pausedUntil : null);
        },
      ),
    );
  });
});
