import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  COMPONENTES_SOPORTADOS,
  normalizaPrefijo,
  parseDiscoveryConfig,
  parseDiscoveryTopic,
  type EntidadDescubierta,
  type TopicDeConfig,
} from '../../src/iot/mqtt-discovery.parsers.js';

/**
 * Propiedades de los parsers de MQTT Discovery entrante. Lo que llega es lo que
 * publica cualquier aparato del broker, así que el contrato es defensivo: nunca
 * lanzan, y lo que devuelven cumple sus tipos.
 */

/** Claves del esquema de discovery, completas y abreviadas (las de Tasmota). */
const CLAVES = [
  '~',
  'name',
  'unique_id',
  'uniq_id',
  'device',
  'dev',
  'identifiers',
  'ids',
  'state_topic',
  'stat_t',
  'command_topic',
  'cmd_t',
  'value_template',
  'val_tpl',
  'state_value_template',
  'device_class',
  'dev_cla',
  'unit_of_measurement',
  'availability',
  'avty',
  'availability_topic',
  'payload_on',
  'payload_off',
  'payload_available',
  'payload_not_available',
  'brightness_scale',
  'position_open',
  'position_closed',
  'payload_open',
  'payload_close',
  'brightness_state_topic',
  'brightness_command_topic',
  'brightness_value_template',
  'position_topic',
  'set_position_topic',
  'temperature_state_topic',
  'temperature_command_topic',
  'current_temperature_topic',
];

/** Objetos con claves del esquema y valores de CUALQUIER tipo (casi siempre el equivocado). */
const objetoDelEsquema = fc.dictionary(fc.constantFrom(...CLAVES), fc.anything());

/** Variante con `device` y `availability` con forma casi correcta pero contenido arbitrario. */
const objetoCasiValido = fc.record(
  {
    '~': fc.anything(),
    name: fc.anything(),
    unique_id: fc.anything(),
    device: fc.oneof(
      fc.anything(),
      fc.dictionary(fc.constantFrom('identifiers', 'ids', 'name', 'mf', 'mdl'), fc.anything()),
    ),
    state_topic: fc.anything(),
    availability: fc.oneof(
      fc.anything(),
      fc.array(fc.dictionary(fc.constantFrom('topic', 'payload_available'), fc.anything())),
    ),
    brightness_scale: fc.anything(),
    position_open: fc.anything(),
  },
  { requiredKeys: [] },
);

const componente = fc.oneof(fc.constantFrom<string>(...COMPONENTES_SOPORTADOS), fc.string());

const topicDeConfig: fc.Arbitrary<TopicDeConfig> = fc.record({
  component: componente,
  nodeId: fc.option(fc.string(), { nil: null }),
  objectId: fc.string(),
});

const crudo = fc.oneof(fc.anything(), fc.jsonValue(), objetoDelEsquema, objetoCasiValido);

const textoNoVacio = (e: unknown) => e === null || (typeof e === 'string' && e !== '');

/** Comprueba que una entidad cumple los tipos declarados de `EntidadDescubierta`. */
function esBienFormada(topic: TopicDeConfig, e: EntidadDescubierta): void {
  expect(e.component).toBe(topic.component);
  expect((COMPONENTES_SOPORTADOS as readonly string[]).includes(e.component)).toBe(true);
  expect(e.objectId).toBe(topic.objectId);
  expect(typeof e.name).toBe('string');
  expect(typeof e.deviceName).toBe('string');
  // La clave de agrupación viaja en `/api/iot/devices/:id`: sin `/`, comodines ni espacios.
  expect(typeof e.deviceKey).toBe('string');
  expect(e.deviceKey).not.toMatch(/[/+#\s]/);
  for (const campo of [
    e.uniqueId,
    e.stateTopic,
    e.commandTopic,
    e.deviceClass,
    e.unit,
    e.brightnessStateTopic,
    e.brightnessCommandTopic,
    e.positionTopic,
    e.setPositionTopic,
    e.temperatureStateTopic,
    e.temperatureCommandTopic,
    e.currentTemperatureTopic,
  ]) {
    expect(textoNoVacio(campo)).toBe(true);
  }
  for (const campo of [e.payloadOn, e.payloadOff, e.payloadOpen, e.payloadClose]) {
    expect(typeof campo).toBe('string');
    expect(campo).not.toBe('');
  }
  for (const n of [e.brightnessScale, e.positionOpen, e.positionClosed]) {
    expect(Number.isFinite(n)).toBe(true);
  }
  for (const p of [e.plantilla, e.brightnessPlantilla]) {
    expect(['directa', 'ruta', 'no-soportada']).toContain(p.tipo);
    if (p.tipo === 'ruta') expect(p.ruta.length).toBeGreaterThan(0);
  }
  expect(Array.isArray(e.availability)).toBe(true);
  for (const r of e.availability) {
    for (const v of [r.topic, r.online, r.offline]) {
      expect(typeof v).toBe('string');
      expect(v).not.toBe('');
    }
  }
}

describe('parseDiscoveryConfig (propiedades)', () => {
  it('nunca lanza y devuelve null o una entidad bien formada, con cualquier payload', () => {
    fc.assert(
      fc.property(topicDeConfig, crudo, (topic, raw) => {
        const r = parseDiscoveryConfig(topic, raw);
        if (r !== null) esBienFormada(topic, r);
      }),
    );
  });

  it('un payload que no es un objeto no produce entidad', () => {
    fc.assert(
      fc.property(
        topicDeConfig,
        fc.oneof(
          fc.constant(null),
          fc.boolean(),
          fc.double(),
          fc.string(),
          fc.array(fc.anything()),
        ),
        (topic, raw) => {
          expect(parseDiscoveryConfig(topic, raw)).toBeNull();
        },
      ),
    );
  });

  it('un componente fuera del contrato se ignora, sea cual sea el payload', () => {
    fc.assert(
      fc.property(
        topicDeConfig.filter(
          (t) => !(COMPONENTES_SOPORTADOS as readonly string[]).includes(t.component),
        ),
        crudo,
        (topic, raw) => {
          expect(parseDiscoveryConfig(topic, raw)).toBeNull();
        },
      ),
    );
  });

  // Un payload válido: componente soportado, nodo que no es el nuestro y campos mínimos.
  const ident = fc.stringMatching(/^[a-z0-9]{1,12}$/);
  const validoNoNuestro = fc.record({
    component: fc.constantFrom<string>(...COMPONENTES_SOPORTADOS),
    nodeId: fc.option(
      ident.filter((s) => s !== 'krakenos'),
      { nil: null },
    ),
    objectId: ident,
    name: fc.string({ minLength: 1 }).filter((s) => s.trim() !== ''),
    uniqueId: ident,
    stateTopic: fc.stringMatching(/^[a-z0-9]{1,8}(\/[a-z0-9]{1,8}){0,3}$/),
  });

  it('un payload válido (componente soportado + campos mínimos) NO da null y conserva sus datos', () => {
    fc.assert(
      fc.property(validoNoNuestro, (v) => {
        const topic: TopicDeConfig = {
          component: v.component,
          nodeId: v.nodeId,
          objectId: v.objectId,
        };
        const r = parseDiscoveryConfig(topic, {
          name: v.name,
          unique_id: v.uniqueId,
          state_topic: v.stateTopic,
        });
        expect(r).not.toBeNull();
        expect(r?.name).toBe(v.name);
        expect(r?.uniqueId).toBe(v.uniqueId);
        expect(r?.stateTopic).toBe(v.stateTopic);
        esBienFormada(topic, r as EntidadDescubierta);
      }),
    );
  });

  it('las claves abreviadas (Tasmota) dan lo mismo que las completas', () => {
    fc.assert(
      fc.property(validoNoNuestro, (v) => {
        const topic: TopicDeConfig = {
          component: v.component,
          nodeId: v.nodeId,
          objectId: v.objectId,
        };
        const completa = parseDiscoveryConfig(topic, {
          name: v.name,
          unique_id: v.uniqueId,
          state_topic: v.stateTopic,
          command_topic: `${v.stateTopic}/set`,
        });
        const corta = parseDiscoveryConfig(topic, {
          name: v.name,
          uniq_id: v.uniqueId,
          stat_t: v.stateTopic,
          cmd_t: `${v.stateTopic}/set`,
        });
        expect(corta).not.toBeNull();
        expect(corta).toEqual(completa);
      }),
    );
  });

  it('el topic base «~» se resuelve al principio del valor', () => {
    fc.assert(
      fc.property(
        validoNoNuestro,
        fc.stringMatching(/^[a-z0-9]{1,8}\/$/),
        fc.stringMatching(/^[a-z0-9]{1,8}$/),
        (v, base, resto) => {
          const topic: TopicDeConfig = {
            component: v.component,
            nodeId: v.nodeId,
            objectId: v.objectId,
          };
          const r = parseDiscoveryConfig(topic, {
            '~': base,
            unique_id: v.uniqueId,
            stat_t: `~${resto}`,
          });
          expect(r?.stateTopic).toBe(`${base}${resto}`);
        },
      ),
    );
  });

  it('lo que publica KrakenOS (nodo krakenos o id con prefijo krakenos_) no se ingiere', () => {
    fc.assert(
      fc.property(
        validoNoNuestro,
        ident,
        fc.constantFrom('unique_id', 'device_ids'),
        (v, sufijo, donde) => {
          const propio = `krakenos_${sufijo}`;
          const delNodo = parseDiscoveryConfig(
            { component: v.component, nodeId: 'krakenos', objectId: v.objectId },
            { name: v.name, unique_id: v.uniqueId },
          );
          expect(delNodo).toBeNull();
          const config =
            donde === 'unique_id'
              ? { name: v.name, unique_id: propio }
              : { name: v.name, unique_id: v.uniqueId, device: { identifiers: [propio] } };
          const delId = parseDiscoveryConfig(
            { component: v.component, nodeId: v.nodeId, objectId: v.objectId },
            config,
          );
          expect(delId).toBeNull();
        },
      ),
    );
  });
});

describe('parseDiscoveryTopic (propiedades)', () => {
  it('nunca lanza con topics y prefijos arbitrarios', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (topic, prefix) => {
        parseDiscoveryTopic(topic, prefix);
      }),
    );
  });

  it('si reconoce un topic, este es exactamente <prefijo>/<componente>/[<nodo>/]<objeto>/config', () => {
    // Con un alfabeto pequeño abundan los topics que casi encajan; además, uno
    // armado con un prefijo al que se le pega un resto antes de la primera barra.
    const trozo = fc.stringMatching(/^[a-c/]{0,12}$/);
    const letras = fc.stringMatching(/^[a-c]{1,3}$/);
    const casiEncaja = fc
      .tuple(
        letras,
        fc.stringMatching(/^[a-c]{0,3}$/),
        fc.array(letras, { minLength: 2, maxLength: 3 }),
      )
      .map(([prefix, resto, medio]) => ({
        prefix,
        topic: `${prefix}${resto}/${medio.join('/')}/config`,
      }));
    fc.assert(
      fc.property(
        fc.oneof(fc.record({ topic: trozo, prefix: trozo }), casiEncaja),
        ({ topic, prefix }) => {
          const r = parseDiscoveryTopic(topic, prefix);
          if (r === null) return;
          const base = normalizaPrefijo(prefix);
          expect(base).not.toBe('');
          const medio = r.nodeId === null ? [r.component] : [r.component, r.nodeId];
          expect(topic).toBe([base, ...medio, r.objectId, 'config'].join('/'));
          for (const parte of [r.component, r.nodeId ?? 'x', r.objectId]) {
            expect(parte).not.toBe('');
            expect(parte).not.toContain('/');
          }
        },
      ),
    );
  });

  it('un topic construido con sus partes se reconoce, con o sin barras finales en el prefijo', () => {
    const segmento = fc.string({ minLength: 1 }).filter((s) => !s.includes('/'));
    const prefijo = fc.string({ minLength: 1 }).filter((p) => normalizaPrefijo(p) !== '');
    fc.assert(
      fc.property(
        prefijo,
        fc.nat({ max: 3 }),
        segmento,
        fc.option(segmento, { nil: null }),
        segmento,
        (prefix, barras, component, nodeId, objectId) => {
          const base = normalizaPrefijo(prefix);
          const topic = [
            base,
            component,
            ...(nodeId === null ? [] : [nodeId]),
            objectId,
            'config',
          ].join('/');
          const r = parseDiscoveryTopic(topic, base + '/'.repeat(barras));
          expect(r).toEqual({ component, nodeId, objectId });
        },
      ),
    );
  });

  it('un topic que no acaba en «/config» no se reconoce', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,6}$/),
        fc.stringMatching(/^[a-z]{1,6}$/),
        fc.stringMatching(/^[a-z]{1,6}$/),
        fc.stringMatching(/^[a-z]{1,6}$/).filter((s) => s !== 'config'),
        (prefix, c, o, final) => {
          expect(parseDiscoveryTopic(`${prefix}/${c}/${o}/${final}`, prefix)).toBeNull();
        },
      ),
    );
  });
});
