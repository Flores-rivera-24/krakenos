import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type {
  IntegrationConfigValues,
  IntegrationDomain,
  SaveIntegrationConfigRequest,
} from '@krakenos/types';
import { env } from '../../config/env.js';
import { assertConfigEgressAllowed } from '../../integrations/config-egress.js';
import type { IntegrationConfigStore } from '../../integrations/integration-config.store.js';
import type { IntegrationRuntime } from '../../integrations/runtime.js';
import { saveDomainConfig } from '../../integrations/save-domain-config.js';
import { EgressBlockedError, type EgressPolicy } from '../../net/egress.js';
import {
  INTEGRATION_DOMAINS,
  getKindSchema,
  iotBackends,
  isSecretKey,
  listKinds,
} from '../../integrations/schema.js';
import { testConnection } from '../../integrations/test-connection.js';
import {
  deleteIntegrationSchema,
  overviewSchema,
  saveIntegrationSchema,
  statusSchema,
  testIntegrationSchema,
} from './integrations.schemas.js';

interface IntegrationsRoutesOpts {
  runtime: IntegrationRuntime;
  store: IntegrationConfigStore;
}

/** ¿`kind` es válido para `domain`? En `iot`, cada backend del CSV debe existir. */
function isKnownKind(domain: IntegrationDomain, kind: string): boolean {
  if (domain === 'iot') {
    const backends = iotBackends(kind);
    return backends.length > 0 && backends.every((b) => getKindSchema('iot', b) !== undefined);
  }
  return getKindSchema(domain, kind) !== undefined;
}

/**
 * Para probar/guardar tras editar solo campos no-secretos, completa los secretos
 * omitidos con los ya guardados (mismo `kind`), para no obligar a reescribir claves.
 */
async function mergeStoredSecrets(
  store: IntegrationConfigStore,
  domain: IntegrationDomain,
  kind: string,
  config: IntegrationConfigValues,
): Promise<IntegrationConfigValues> {
  const stored = await store.getDecrypted(domain);
  if (!stored || stored.kind !== kind) return config;
  const merged: IntegrationConfigValues = { ...config };
  for (const [key, value] of Object.entries(stored.values)) {
    if (isSecretKey(domain, kind, key)) {
      const provided = merged[key];
      if (provided === undefined || provided === '') merged[key] = value;
    }
  }
  return merged;
}

/**
 * Valida los campos de red de una config contra la política de egress. Si algún
 * destino está prohibido, responde 400 y devuelve la reply (señal de "cortar");
 * si todo está permitido, devuelve `null` y el llamante sigue.
 */
async function checkEgress(
  domain: IntegrationDomain,
  config: IntegrationConfigValues,
  policy: EgressPolicy,
  reply: FastifyReply,
): Promise<FastifyReply | null> {
  try {
    await assertConfigEgressAllowed(domain, config, policy);
    return null;
  } catch (err) {
    if (err instanceof EgressBlockedError) {
      return reply.code(400).send({
        code: 'EGRESS_BLOCKED',
        message: `Destino de red no permitido: ${err.message}`,
      });
    }
    throw err;
  }
}

export const integrationsRoutes: FastifyPluginAsync<IntegrationsRoutesOpts> = async (app, opts) => {
  const { runtime, store } = opts;

  // Política de egress: por defecto solo bloquea metadata/link-local; con
  // EGRESS_STRICT también loopback + rangos privados (multi-tenant, Fase 4).
  const egressPolicy: EgressPolicy = { blockPrivate: env.egressStrict };

  // `/status`: cualquier usuario autenticado. El resto (la config, también la lectura): solo admin.
  app.addHook('preHandler', app.authenticate);
  const adminOnly = app.requireRole('admin');

  // Catálogo de integraciones + config efectiva por dominio (secretos redactados).
  app.get('/', { schema: overviewSchema, preHandler: adminOnly }, async () => {
    const infos = await store.list();
    const byDomain = new Map(infos.map((i) => [i.domain, i]));
    const states = runtime.states();
    const domains = INTEGRATION_DOMAINS.map((domain) => {
      const current = byDomain.get(domain) ?? null;
      // Lo que está VIVO, no lo que hay guardado: una config guardada con `enabled: false`
      // (o que no se pudo aplicar) deja el manager de `.env` atendiendo, y decir `source: 'db'`
      // y `effectiveKind` de la guardada mentía sobre qué opera de verdad.
      const live = runtime.live(domain);
      return {
        domain,
        kinds: listKinds(domain),
        current,
        effectiveKind: live.kind,
        source: live.source,
        state: states[domain],
      };
    });
    return { domains };
  });

  // Estado de los ocho dominios, SIN el catálogo ni la config: es lo que necesita cualquier
  // pantalla para no enseñar un vacío engañoso ni datos de demostración como propios. Lectura
  // autenticada de cualquier rol (no lleva nada sensible): kid/guest/viewer ven las mismas
  // páginas que el admin y tienen que poder saber si lo que ven está conectado.
  app.get('/status', { schema: statusSchema }, async () => ({ states: runtime.states() }));

  // Guarda la config de un dominio (cifra secretos) y recarga el manager en caliente.
  app.put<{ Params: { domain: IntegrationDomain }; Body: SaveIntegrationConfigRequest }>(
    '/:domain',
    { schema: saveIntegrationSchema, preHandler: adminOnly },
    async (req, reply) => {
      const { domain } = req.params;
      const { kind, enabled, config } = req.body;
      if (!isKnownKind(domain, kind)) {
        return reply.code(400).send({
          code: 'UNKNOWN_KIND',
          message: `Integración desconocida para ${domain}: ${kind}`,
        });
      }
      const blocked = await checkEgress(domain, config, egressPolicy, reply);
      if (blocked) return blocked;
      await saveDomainConfig(store, domain, kind, config, enabled ?? true);
      // `fallback: true` = la config se guardó pero el manager vivo no pudo
      // construirse con ella y quedó en el de `.env` — sin esto la UI diría
      // "aplicado" mientras opera otro manager (US-205 / AUD-09).
      const { fallback } = await runtime.reconfigure(domain);
      app.audit({
        action: 'integration.save',
        userId: req.user.sub,
        detail: `${domain}:${kind}${fallback ? ' · fallback a .env' : ''}`,
        ip: req.ip,
      });
      const info = await store.getInfo(domain);
      return { ...info, fallback };
    },
  );

  // Prueba la conexión de una config propuesta (sin guardarla).
  app.post<{ Params: { domain: IntegrationDomain }; Body: SaveIntegrationConfigRequest }>(
    '/:domain/test',
    { schema: testIntegrationSchema, preHandler: adminOnly },
    async (req, reply) => {
      const { domain } = req.params;
      const { kind, config } = req.body;
      if (!isKnownKind(domain, kind)) {
        return reply.code(400).send({
          code: 'UNKNOWN_KIND',
          message: `Integración desconocida para ${domain}: ${kind}`,
        });
      }
      const blocked = await checkEgress(domain, config, egressPolicy, reply);
      if (blocked) return blocked;
      const values = await mergeStoredSecrets(store, domain, kind, config);
      return testConnection(domain, { kind, values });
    },
  );

  // Elimina la config guardada de un dominio y vuelve al fallback de `.env`.
  app.delete<{ Params: { domain: IntegrationDomain } }>(
    '/:domain',
    { schema: deleteIntegrationSchema, preHandler: adminOnly },
    async (req, reply) => {
      const { domain } = req.params;
      await store.remove(domain);
      await runtime.reconfigure(domain);
      app.audit({ action: 'integration.remove', userId: req.user.sub, detail: domain, ip: req.ip });
      return reply.code(204).send();
    },
  );
};
