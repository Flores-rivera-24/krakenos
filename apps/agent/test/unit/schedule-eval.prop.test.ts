import type { AccessSchedule } from '@krakenos/types';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { activeBlockedMacs, isActiveAt } from '../../src/modules/access/schedule-eval.js';

/**
 * Propiedades de `schedule-eval`. El oráculo está escrito desde el comentario de
 * cabecera del módulo («días en que EMPIEZA la ventana», minutos de inicio y fin,
 * «si end ≤ start, cruza medianoche»), sin copiar la implementación: la semana es
 * una línea de 7 × 1440 minutos y una ventana es un tramo [inicio, inicio + largo)
 * sobre ella, cíclico.
 */

const MIN_DIA = 1440;
const MIN_SEMANA = 7 * MIN_DIA;

/** Largo de la ventana en minutos. `end ≤ start` cruza medianoche; `start == end` dura 24 h. */
function largo(start: number, end: number): number {
  const l = (end - start + MIN_DIA) % MIN_DIA;
  return l === 0 ? MIN_DIA : l;
}

/** Oráculo: ¿cae el minuto `t` de la semana dentro de alguna ventana que empieza en `days`? */
function oraculo(s: AccessSchedule, dow: number, minute: number): boolean {
  if (!s.enabled) return false;
  const t = dow * MIN_DIA + minute;
  const l = largo(s.startMinute, s.endMinute);
  return s.days.some((d) => {
    const desde = d * MIN_DIA + s.startMinute;
    return (((t - desde) % MIN_SEMANA) + MIN_SEMANA) % MIN_SEMANA < l;
  });
}

const MACS = ['aa:aa:aa:aa:aa:aa', 'bb:bb:bb:bb:bb:bb', 'cc:cc:cc:cc:cc:cc'];

const diasDeLaSemana = fc.integer({ min: 0, max: 6 });
// Casi siempre con algún día: un horario sin días no ejerce ninguna rama.
const dias = fc.oneof(
  { weight: 1, arbitrary: fc.constant<number[]>([]) },
  { weight: 5, arbitrary: fc.uniqueArray(diasDeLaSemana, { minLength: 1, maxLength: 7 }) },
);
const minutoDelDia = fc.integer({ min: 0, max: MIN_DIA - 1 });

const horario: fc.Arbitrary<AccessSchedule> = fc
  .record({
    mac: fc.constantFrom(...MACS),
    // Tres de cada cuatro habilitados: uno deshabilitado no ejerce ninguna rama.
    enabled: fc.constantFrom(true, true, true, false),
    days: dias,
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

/**
 * Un (día, minuto) cualquiera, o pegado a una frontera de alguno de los horarios
 * (inicio y fin, ±1 minuto; el día en que empieza y el siguiente). Con 1440 minutos
 * al azar, un `<` que debería ser `<=` casi nunca se pisaría.
 */
function diaYMinuto(schedules: AccessSchedule[]) {
  const minutos = schedules
    .flatMap((s) => [s.startMinute, s.endMinute].flatMap((m) => [m - 1, m, m + 1]))
    .map((m) => (m + MIN_DIA) % MIN_DIA);
  const dias = schedules.flatMap((s) => s.days.flatMap((d) => [d, (d + 1) % 7]));
  const cualquierDia = fc.integer({ min: 0, max: 6 });
  return fc.record({
    dow: dias.length > 0 ? fc.oneof(cualquierDia, fc.constantFrom(...dias)) : cualquierDia,
    minute:
      minutos.length > 0
        ? fc.oneof(
            { weight: 1, arbitrary: minutoDelDia },
            { weight: 4, arbitrary: fc.constantFrom(...minutos) },
          )
        : minutoDelDia,
  });
}

/** Horarios y un (día, minuto) cerca de sus fronteras. */
const horariosYMomento = fc
  .array(horario, { minLength: 1, maxLength: 6 })
  .chain((schedules) => diaYMinuto(schedules).map((m) => ({ schedules, ...m })));

/**
 * Un `Date` construido en hora LOCAL a partir de (día, minuto), sin usar `getDay`:
 * 2026-07-05 es domingo, y se suman `dow` días más semanas enteras (que cruzan
 * cambios de horario de verano).
 */
function aFechaLocal(dow: number, minute: number, semanas: number, segundos: number) {
  const h = Math.floor(minute / 60);
  const mi = minute % 60;
  return { date: new Date(2026, 6, 5 + dow + 7 * semanas, h, mi, segundos), h, mi };
}

/** Horarios y un instante local con su día y minuto esperados. */
const horariosEnInstanteLocal = horariosYMomento
  .chain((c) =>
    fc
      .record({
        semanas: fc.integer({ min: 0, max: 300 }),
        segundos: fc.integer({ min: 0, max: 59 }),
      })
      .map((x) => ({ ...c, ...x, ...aFechaLocal(c.dow, c.minute, x.semanas, x.segundos) })),
  )
  // Descarta las horas que no existen en la zona (salto de horario de verano).
  .filter((i) => i.date.getHours() === i.h && i.date.getMinutes() === i.mi);

describe('schedule-eval (propiedades)', () => {
  it('isActiveAt coincide con el oráculo por minuto de la semana', () => {
    fc.assert(
      fc.property(horariosYMomento, ({ schedules, dow, minute }) => {
        for (const s of schedules) {
          expect(isActiveAt(s, dow, minute)).toBe(oraculo(s, dow, minute));
        }
      }),
    );
  });

  it('start == end es una ventana de 24 h exactas desde el inicio', () => {
    fc.assert(
      fc.property(
        horario,
        fc.integer({ min: 0, max: 6 }),
        minutoDelDia,
        fc.integer({ min: 0, max: MIN_DIA - 1 }),
        (base, dow, inicio, k) => {
          const s = { ...base, enabled: true, days: [dow], startMinute: inicio, endMinute: inicio };
          const desde = dow * MIN_DIA + inicio;
          const en = (delta: number) => {
            const t = (desde + delta) % MIN_SEMANA;
            return isActiveAt(s, Math.floor(t / MIN_DIA), t % MIN_DIA);
          };
          expect(en(k)).toBe(true); // dentro de las 24 h
          expect(en(MIN_DIA)).toBe(false); // al cumplirse las 24 h se acaba
        },
      ),
    );
  });

  it('un horario deshabilitado o sin días no está activo nunca', () => {
    fc.assert(
      fc.property(horario, fc.integer({ min: 0, max: 6 }), minutoDelDia, (s, dow, minute) => {
        expect(isActiveAt({ ...s, enabled: false }, dow, minute)).toBe(false);
        expect(isActiveAt({ ...s, days: [] }, dow, minute)).toBe(false);
      }),
    );
  });

  it('una ventana que cruza medianoche sigue activa al día siguiente antes de su fin', () => {
    fc.assert(
      fc.property(horario, fc.integer({ min: 0, max: 6 }), (base, dow) => {
        const s = { ...base, enabled: true, days: [dow], startMinute: 21 * 60, endMinute: 7 * 60 };
        expect(isActiveAt(s, dow, 21 * 60)).toBe(true);
        expect(isActiveAt(s, (dow + 1) % 7, 7 * 60 - 1)).toBe(true);
        expect(isActiveAt(s, (dow + 1) % 7, 7 * 60)).toBe(false);
        expect(isActiveAt(s, dow, 21 * 60 - 1)).toBe(false);
      }),
    );
  });

  it('activeBlockedMacs devuelve exactamente las MACs con algún horario activo (hora local)', () => {
    fc.assert(
      fc.property(horariosEnInstanteLocal, ({ schedules, dow, minute, date }) => {
        const esperado = new Set(
          schedules.filter((s) => oraculo(s, dow, minute)).map((s) => s.mac),
        );
        expect(activeBlockedMacs(schedules, date)).toEqual(esperado);
      }),
    );
  });

  it('activeBlockedMacs no depende del orden de los horarios', () => {
    fc.assert(
      fc.property(horariosEnInstanteLocal, ({ schedules, date }) => {
        const alReves = [...schedules].reverse();
        expect(activeBlockedMacs(alReves, date)).toEqual(activeBlockedMacs(schedules, date));
      }),
    );
  });
});
