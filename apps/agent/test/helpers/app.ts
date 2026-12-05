import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { RATE_LIMIT_OPTIONS } from '../../src/plugins/rate-limit-store.js';
import type {
  CameraManager,
  DnsManager,
  FirewallManager,
  HardwareDriver,
  IotManager,
  MdnsResponderStatus,
  QosManager,
  UserRole,
  VlanManager,
  VpnManager,
} from '@krakenos/types';
import bcrypt from 'bcrypt';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { io as ioClient, type Socket } from 'socket.io-client';
import { MockDriver } from '../../src/drivers/mock.driver.js';
import { wrapDriverErrors } from '../../src/drivers/driver-error.js';
import { auditRoutes } from '../../src/modules/audit/audit.routes.js';
import { authRoutes } from '../../src/modules/auth/auth.routes.js';
import { tokensRoutes } from '../../src/modules/tokens/tokens.routes.js';
import { webauthnRoutes } from '../../src/modules/webauthn/webauthn.routes.js';
import { BackupCodeService } from '../../src/webauthn/backup-codes.service.js';
import { WebAuthnService } from '../../src/webauthn/webauthn.service.js';
import { camerasRoutes } from '../../src/modules/cameras/cameras.routes.js';
import { DnsHistoryService } from '../../src/modules/dns/dns-history.service.js';
import { dnsRoutes } from '../../src/modules/dns/dns.routes.js';
import { firewallRoutes } from '../../src/modules/firewall/firewall.routes.js';
import { qosRoutes } from '../../src/modules/qos/qos.routes.js';
import { vlanRoutes } from '../../src/modules/vlan/vlan.routes.js';
import { inventoryRoutes } from '../../src/modules/inventory/inventory.routes.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { accessRoutes } from '../../src/modules/access/access.routes.js';
import { AccessScheduleService } from '../../src/modules/access/access.service.js';
import { peopleRoutes } from '../../src/modules/people/people.routes.js';
import { PeopleService } from '../../src/modules/people/people.service.js';
import { roomsRoutes } from '../../src/modules/rooms/rooms.routes.js';
import { RoomService } from '../../src/modules/rooms/rooms.service.js';
import { favoritesRoutes } from '../../src/modules/favorites/favorites.routes.js';
import { scenesRoutes } from '../../src/modules/scenes/scenes.routes.js';
import { SceneService } from '../../src/modules/scenes/scenes.service.js';
import { HomeEventBus } from '../../src/automations/event-bus.js';
import { automationsRoutes } from '../../src/modules/automations/automations.routes.js';
import { AutomationService } from '../../src/modules/automations/automations.service.js';
import { weatherRoutes } from '../../src/modules/weather/weather.routes.js';
import { WeatherService } from '../../src/modules/weather/weather.service.js';
import { presenceRoutes } from '../../src/modules/presence/presence.routes.js';
import { PresenceService } from '../../src/modules/presence/presence.service.js';
import { discoveryRoutes } from '../../src/modules/discovery/discovery.routes.js';
import { DiscoveryService } from '../../src/modules/discovery/discovery.service.js';
import { pushRoutes } from '../../src/modules/push/push.routes.js';
import { PushService } from '../../src/modules/push/push.service.js';
import { alertsRoutes } from '../../src/modules/alerts/alerts.routes.js';
import { AlertConfigService } from '../../src/alerts/alert-config.js';
import { iotRoutes } from '../../src/modules/iot/iot.routes.js';
import { tuyaConfigRoutes } from '../../src/modules/iot/tuya-config.routes.js';
import { setupRoutes } from '../../src/modules/setup/setup.routes.js';
import {
  accessRequestsRoutes,
  invitationsRoutes,
} from '../../src/modules/onboarding/onboarding.routes.js';
import { usersRoutes } from '../../src/modules/users/users.routes.js';
import { systemRoutes } from '../../src/modules/system/system.routes.js';
import { TrafficService } from '../../src/modules/traffic/traffic.service.js';
import { trafficRoutes } from '../../src/modules/traffic/traffic.routes.js';
import { EnergyService } from '../../src/modules/energy/energy.service.js';
import { energyRoutes } from '../../src/modules/energy/energy.routes.js';
import { interopRoutes } from '../../src/modules/interop/interop.routes.js';
import { MqttPublisher } from '../../src/modules/interop/mqtt-publisher.service.js';
import { compatibilityRoutes } from '../../src/modules/compatibility/compatibility.routes.js';
import { EnergyAlertService } from '../../src/modules/energy/energy-alerts.service.js';
import { energyAlertsRoutes } from '../../src/modules/energy/energy-alerts.routes.js';
import { alarmRoutes } from '../../src/modules/alarm/alarm.routes.js';
import { AlarmService } from '../../src/modules/alarm/alarm.service.js';
import { WellbeingService } from '../../src/modules/wellbeing/wellbeing.service.js';
import { wellbeingRoutes } from '../../src/modules/wellbeing/wellbeing.routes.js';
import { MatterBridgeService } from '../../src/modules/matter-bridge/matter-bridge.service.js';
import { matterBridgeRoutes } from '../../src/modules/matter-bridge/matter-bridge.routes.js';
import { MockMatterBridgeStack } from '../../src/iot/matter-bridge/stack.js';
import { ReportsService } from '../../src/modules/reports/reports.service.js';
import { reportsRoutes } from '../../src/modules/reports/reports.routes.js';
import { vpnRoutes } from '../../src/modules/vpn/vpn.routes.js';
import { wifiRoutes } from '../../src/modules/wifi/wifi.routes.js';
import { coverageRoutes } from '../../src/modules/coverage/coverage.routes.js';
import { MockCameraManager } from '../../src/cameras/mock.cameras.js';
import { MotionService } from '../../src/modules/cameras/motion.service.js';
import { RecordingService } from '../../src/modules/cameras/recording.service.js';
import { MockDnsManager } from '../../src/dns/mock.dns.js';
import { MockFirewallManager } from '../../src/firewall/mock.firewall.js';
import { MockIotManager } from '../../src/iot/mock.iot.js';
import type { TuyaDeviceRecord } from '../../src/iot/tuya.store.js';
import type { CameraDefinition } from '../../src/cameras/rtsp.cameras.js';
import { MemoryJsonStore, type JsonStore } from '../../src/store/json-store.js';
import { MockQosManager } from '../../src/qos/mock.qos.js';
import { MockVlanManager } from '../../src/vlan/mock.vlan.js';
import { MockVpnManager } from '../../src/vpn/mock.vpn.js';
import type { TailscaleTransport } from '../../src/vpn/tailscale.js';
import { registerErrorHandler } from '../../src/plugins/error-handler.js';
import { auditPlugin } from '../../src/plugins/audit.js';
import { authPlugin } from '../../src/plugins/auth.js';
import { metricsPlugin } from '../../src/plugins/metrics.js';
import { healthRoutes } from '../../src/plugins/health.js';
import { prismaPlugin } from '../../src/plugins/prisma.js';
import { socketioPlugin } from '../../src/plugins/socketio.js';
import { createSecretbox, generateSecretboxKey } from '../../src/config/secretbox.js';
import { IntegrationConfigStore } from '../../src/integrations/integration-config.store.js';
import { buildIntegrationRuntime } from '../../src/integrations/runtime.js';
import { integrationsRoutes } from '../../src/modules/integrations/integrations.routes.js';

export interface CollectedRoute {
  method: string;
  url: string;
  /** Qué partes del `schema` declara la ruta. */
  schema: { body: boolean; querystring: boolean; params: boolean; response: boolean };
}

export interface BuildTestAppOptions {
  /** Registra también las rutas HTTP (para tests de integración con inject). */
  routes?: boolean;
  /**
   * Driver a inyectar en las rutas; por defecto un `MockDriver` nuevo. Acepta
   * cualquier `HardwareDriver` (p. ej. `FailingDriver`) para probar caminos de fallo.
   */
  driver?: HardwareDriver;
  /** Gestor de VPN a inyectar; por defecto un `MockVpnManager` nuevo. */
  vpn?: VpnManager;
  /** Gestor de cortafuegos a inyectar; por defecto un `MockFirewallManager` nuevo. */
  firewall?: FirewallManager;
  /** Gestor de QoS a inyectar; por defecto un `MockQosManager` nuevo. */
  qos?: QosManager;
  /**
   * Entorno con el que VPN, cortafuegos y QoS deciden si este equipo puede ser puerta de
   * enlace. Por defecto Linux con el helper presente: los tests no dependen de la máquina
   * que los corre. El helper es el mismo para los tres dominios.
   */
  gateway?: { platform?: NodeJS.Platform; helperExists?: boolean };
  /**
   * Transporte de la LocalAPI de Tailscale (US-215); por defecto uno que simula
   * la ausencia del socket (→ `not-installed`), sin tocar el sistema.
   */
  tailscale?: TailscaleTransport;
  /** Registra `@fastify/rate-limit` (global:false) como en producción. */
  rateLimit?: boolean;
  /** Tope de la subida de restauración (US-233): permite probar el 413 sin 2 GB. */
  maxRestoreBytes?: number;
  /** Directorio de copias automáticas (US-233): un temporal por test. */
  autoBackupDir?: string;
  /**
   * Staging de la restauración; por defecto un temporal por app. NUNCA el real
   * (`var/restore-staging`): el siguiente arranque del agente lo aplicaría sobre la base y
   * las claves de desarrollo.
   */
  restoreStagingDir?: string;
  /** Fichero del token de setup; por defecto un temporal. NUNCA el real (`<data>/setup-token`). */
  setupTokenFile?: string;
  /** Certificado público de la CA local (`GET /api/system/ca-cert`); por defecto el de `env`. */
  caCertPath?: string;
  /** Estado del respondedor mDNS que expone `/api/system/tls` (US-283). */
  mdnsStatus?: () => MdnsResponderStatus;
  /** Store inyectado en las rutas de config Tuya; por defecto uno en memoria nuevo. */
  tuyaStore?: JsonStore<TuyaDeviceRecord>;
  /** Store inyectado en la gestión de cámaras (US-148); por defecto uno en memoria. */
  cameraStore?: JsonStore<CameraDefinition>;
  /** Gestor IoT para las rutas `/api/iot`; por defecto el `MockIotManager` compartido. */
  iot?: IotManager;
  /** Fuente de cámaras a inyectar (p. ej. Frigate con transporte falso, US-214). */
  cameras?: CameraManager;
  /** Gestor de VLANs a inyectar; por defecto un `MockVlanManager` nuevo. */
  vlan?: VlanManager;
  /** Gestor de DNS a inyectar; por defecto un `MockDnsManager` nuevo. */
  dns?: DnsManager;
}

/**
 * Construye una instancia de Fastify para pruebas: mismos plugins que el
 * servidor real (prisma, audit, auth JWT, socket.io) pero sin logger,
 * rate-limit ni CORS. Con `routes: true` monta además los módulos HTTP.
 */
export async function buildTestApp(opts: BuildTestAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerErrorHandler(app); // el mismo manejador de errores que el servidor real

  // Recolecta la tabla de rutas real a medida que se registran (AUD-22): la suite
  // de autorización la usa para fallar si una ruta de escritura nueva no está
  // clasificada, en vez de enumerarlas a mano y arriesgarse a olvidar una.
  // Además de método y URL guarda qué partes del `schema` declara cada ruta
  // (`body`, `querystring`, `params`, `response`): lo lee el gate de schemas.
  const collectedRoutes: CollectedRoute[] = [];
  app.addHook('onRoute', (r) => {
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    const sch = (r.schema ?? {}) as Record<string, unknown>;
    const schema = {
      body: sch.body !== undefined,
      querystring: sch.querystring !== undefined,
      params: sch.params !== undefined,
      response: sch.response !== undefined,
    };
    for (const method of methods) collectedRoutes.push({ method, url: r.url, schema });
  });
  (app as unknown as { collectedRoutes: typeof collectedRoutes }).collectedRoutes = collectedRoutes;

  if (opts.rateLimit) {
    await app.register(rateLimit, RATE_LIMIT_OPTIONS);
  }
  await app.register(cookie); // refresh token en cookie httpOnly (US-91)
  await app.register(prismaPlugin);
  await app.register(auditPlugin);
  await app.register(metricsPlugin);
  await app.register(authPlugin);
  await app.register(socketioPlugin);
  // Throttle a 0: los tests necesitan observar la escritura del canario (US-233).
  await app.register(healthRoutes, { readinessThrottleMs: 0 });

  // Los temporales que crea el helper se borran con `app.close()`.
  const tmpMk = (prefix: string): string => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    app.addHook('onClose', async () => rmSync(d, { recursive: true, force: true }));
    return d;
  };

  if (opts.routes) {
    // Mismo envoltorio que producción: fallos del driver → 502 tipados (US-98).
    const driver = wrapDriverErrors(opts.driver ?? new MockDriver());
    // Instancia compartida (no arrancamos su barrido en tests: sin timers).
    const inventoryService = new InventoryService(app, driver);
    // Push: decorado como en producción (las claves VAPID se generan al vuelo).
    const pushService = new PushService(app);
    app.decorate('push', pushService);
    await app.register(setupRoutes, {
      prefix: '/api/setup',
      setupTokenFile: opts.setupTokenFile ?? join(tmpMk('krakenos-setup-'), 'setup-token'),
    });
    await app.register(authRoutes, { prefix: '/api/auth' });
    await app.register(tokensRoutes, { prefix: '/api/tokens' });
    await app.register(usersRoutes, { prefix: '/api/users' });
    await app.register(invitationsRoutes, { prefix: '/api/invitations' });
    await app.register(accessRequestsRoutes, { prefix: '/api/access-requests' });
    await app.register(webauthnRoutes, {
      prefix: '/api/webauthn',
      service: new WebAuthnService(app.prisma, {
        rpName: 'KrakenOS',
        rpID: 'localhost',
        origin: 'http://localhost:5173',
      }),
      backupCodes: new BackupCodeService(app.prisma),
    });
    await app.register(inventoryRoutes, {
      prefix: '/api/inventory',
      driver,
      service: inventoryService,
    });
    const accessServiceForTests = new AccessScheduleService(app, driver);
    await app.register(accessRoutes, {
      prefix: '/api/access',
      service: accessServiceForTests,
    });
    // Personas del hogar (US-240). Comparte el servicio de acceso con las rutas de
    // `/api/access`, como en producción: si no, la pausa por persona y la pausa por
    // dispositivo tendrían estados `managedBlocked` distintos.
    await app.register(peopleRoutes, {
      prefix: '/api/people',
      service: new PeopleService(app, accessServiceForTests),
    });
    // Habitaciones/grupos (US-165) + favoritos (US-170). El `RoomService` comparte
    // el mismo `MockIotManager` que las rutas IoT para que la acción de grupo y el
    // estado agregado reflejen los mismos dispositivos.
    const sharedIot = new MockIotManager();
    await app.register(roomsRoutes, {
      prefix: '/api/rooms',
      service: new RoomService(app, sharedIot, inventoryService),
    });
    await app.register(favoritesRoutes, { prefix: '/api/favorites' });
    const sceneServiceForTests = new SceneService(app, sharedIot);
    await app.register(scenesRoutes, { prefix: '/api/scenes', service: sceneServiceForTests });
    // Automatizaciones (US-167). Sin timers ni watcher: los tests publican en el
    // bus o llaman a `tick()` a mano. El bus se comparte con presencia (US-169),
    // como en producción.
    const homeBus = new HomeEventBus();
    await app.register(automationsRoutes, {
      prefix: '/api/automations',
      service: new AutomationService(app, {
        iot: sharedIot,
        scenes: sceneServiceForTests,
        inventory: inventoryService,
        access: new AccessScheduleService(app, driver),
        bus: homeBus,
      }),
    });
    // Tiempo exterior (US-254). Sin `start()`: el barrido es horario y los tests
    // llaman a `refresh()` a mano. El fetch por defecto no se usa porque el
    // opt-in viene apagado — que es justo lo que comprueba su test.
    await app.register(weatherRoutes, {
      prefix: '/api/weather',
      service: new WeatherService(app, { bus: homeBus }),
    });
    // Presencia + modos del hogar (US-169). Sin timers: los tests llaman a
    // `onEvent()`/`tick()` a mano o publican en el bus.
    await app.register(presenceRoutes, {
      prefix: '/api/presence',
      service: new PresenceService(app, homeBus),
    });
    // Configuración de integraciones (US-142): runtime + store propios para el test app.
    // Se crean AQUÍ (antes del descubrimiento) porque la adopción de un toque
    // (US-249) escribe config de integración reusando ambos, igual que en producción.
    const integrationStore = new IntegrationConfigStore(
      app.prisma,
      createSecretbox(generateSecretboxKey()),
    );
    const runtime = await buildIntegrationRuntime(app, integrationStore);
    // Auto-descubrimiento (US-175) con transporte inerte: los tests nunca abren
    // sockets multicast reales (los de comportamiento inyectan un fake propio).
    // Respuestas SSDP que un test puede sembrar antes de `POST /api/discovery/scan`
    // para ejercitar el descubrimiento y la adopción (US-249) **por HTTP**, sin
    // abrir un socket multicast real.
    const discoveryProbes: { data: Buffer; from: string }[] = [];
    app.decorate('discoveryProbes', discoveryProbes);
    await app.register(discoveryRoutes, {
      prefix: '/api/discovery',
      service: new DiscoveryService(
        app,
        { probe: async (group: string) => (group === '239.255.255.250' ? discoveryProbes : []) },
        1,
        integrationStore,
        runtime,
      ),
    });
    await app.register(wifiRoutes, { prefix: '/api/wifi', driver });
    await app.register(coverageRoutes, { prefix: '/api/coverage', driver });
    await app.register(systemRoutes, {
      prefix: '/api/system',
      driver,
      inventoryService,
      maxRestoreBytes: opts.maxRestoreBytes,
      autoBackupDir: opts.autoBackupDir,
      caCertPath: opts.caCertPath,
      mdnsStatus: opts.mdnsStatus,
      restoreStagingDir: opts.restoreStagingDir ?? join(tmpMk('krakenos-restore-'), 'staging'),
    });
    const gateway = {
      helperPath: '/test/krakenos-helper',
      platform: opts.gateway?.platform ?? ('linux' as const),
      pathExists: () => opts.gateway?.helperExists ?? true,
    };
    const vpn = opts.vpn ?? new MockVpnManager({ endpoint: 'vpn.test', listenPort: 51820 });
    // Tailscale (US-215): por defecto "socket ausente" (ENOENT → not-installed);
    // los tests de comportamiento inyectan su transporte falso.
    const tailscale =
      opts.tailscale ??
      ({
        fetchStatus: () =>
          Promise.reject(Object.assign(new Error('no socket'), { code: 'ENOENT' })),
      } satisfies TailscaleTransport);
    await app.register(vpnRoutes, { prefix: '/api/vpn', vpn, tailscale, gateway });
    await app.register(auditRoutes, { prefix: '/api/audit' });
    await app.register(pushRoutes, { prefix: '/api/push', service: pushService });
    await app.register(alertsRoutes, {
      prefix: '/api/alerts',
      service: new AlertConfigService(app),
    });
    // Sin arrancar el intervalo: los tests muestrean manualmente vía el servicio.
    await app.register(trafficRoutes, {
      prefix: '/api/traffic',
      service: new TrafficService(app, driver),
    });
    // Energía (US-181/182): sin arrancar timers; los tests consultan vía servicio.
    const energyService = new EnergyService(app, new MockIotManager());
    await app.register(energyRoutes, { prefix: '/api/energy', service: energyService });
    await app.register(compatibilityRoutes, { prefix: '/api/compatibility' });
    // Interop MQTT (US-174): publicador con transporte falso (no conecta a broker).
    await app.register(interopRoutes, {
      prefix: '/api/interop',
      publisher: new MqttPublisher({
        prisma: app.prisma,
        secretbox: createSecretbox(generateSecretboxKey()),
        snapshot: async () => ({
          iot: [],
          energy: null,
          devicesOnline: 0,
          homeMode: null,
          alarmPhase: null,
          blockedDevices: [],
          roomSignals: [],
        }),
        transportFactory: () => ({
          subscribe: async () => {},
          publish: async () => {},
          dispose: async () => {},
        }),
      }),
    });
    // Alertas de energía (US-183): sin arrancar el timer; el tick se invoca a mano.
    await app.register(energyAlertsRoutes, {
      prefix: '/api/energy/alerts',
      service: new EnergyAlertService(app, sharedIot, homeBus),
    });
    await app.register(alarmRoutes, {
      prefix: '/api/alarm',
      alarm: new AlarmService(app, sharedIot, homeBus),
    });
    await app.register(wellbeingRoutes, {
      prefix: '/api/wellbeing',
      service: new WellbeingService(app, driver),
    });
    // Puente Matter (US-171): stack mock; comparte el IoT de las rutas IoT.
    await app.register(matterBridgeRoutes, {
      prefix: '/api/matter-bridge',
      service: new MatterBridgeService(app, sharedIot, new MockMatterBridgeStack()),
    });
    await app.register(reportsRoutes, {
      prefix: '/api/reports',
      service: new ReportsService(app, new TrafficService(app, driver), energyService),
    });
    await app.register(iotRoutes, { prefix: '/api/iot', iot: opts.iot ?? new MockIotManager() });
    await app.register(tuyaConfigRoutes, {
      prefix: '/api/iot/tuya',
      store: opts.tuyaStore ?? new MemoryJsonStore<TuyaDeviceRecord>(),
    });
    const cameraManager = opts.cameras ?? new MockCameraManager();
    const recordingDir = tmpMk('krakenos-rec-');
    const recordingService = new RecordingService(app, cameraManager, recordingDir);
    const motionService = new MotionService(app, cameraManager, new HomeEventBus(() => {}), {
      intervalMs: 3_600_000, // sin sondeo en tests; los tests llaman a tick() directamente
      recorder: recordingService,
    });
    await app.register(camerasRoutes, {
      prefix: '/api/cameras',
      cameras: cameraManager,
      store: opts.cameraStore ?? new MemoryJsonStore<CameraDefinition>(),
      motion: motionService,
      recording: recordingService,
    });
    await app.register(firewallRoutes, {
      prefix: '/api/firewall',
      firewall: opts.firewall ?? new MockFirewallManager(),
      gateway,
    });
    await app.register(vlanRoutes, {
      prefix: '/api/vlans',
      vlan: opts.vlan ?? new MockVlanManager(),
    });
    await app.register(qosRoutes, {
      prefix: '/api/qos',
      qos: opts.qos ?? new MockQosManager(),
      gateway,
    });
    const dnsManager = opts.dns ?? new MockDnsManager();
    await app.register(dnsRoutes, {
      prefix: '/api/dns',
      dns: dnsManager,
      // Sin arrancar su barrido: los tests siembran las filas que necesitan.
      history: new DnsHistoryService(app, dnsManager),
    });
    await app.register(integrationsRoutes, {
      prefix: '/api/integrations',
      runtime,
      store: integrationStore,
    });
  }

  await app.ready();
  return app;
}

/** Vacía todas las tablas para aislar cada test. */
export async function resetDb(app: FastifyInstance): Promise<void> {
  await app.prisma.refreshToken.deleteMany();
  await app.prisma.apiToken.deleteMany();
  await app.prisma.auditLog.deleteMany();
  await app.prisma.trafficSample.deleteMany();
  await app.prisma.deviceTrafficSample.deleteMany();
  await app.prisma.pushSubscription.deleteMany();
  await app.prisma.webAuthnCredential.deleteMany();
  await app.prisma.backupCode.deleteMany();
  await app.prisma.favorite.deleteMany();
  await app.prisma.iotRoomMember.deleteMany();
  await app.prisma.device.deleteMany();
  await app.prisma.room.deleteMany();
  await app.prisma.scene.deleteMany();
  await app.prisma.iotSchedule.deleteMany();
  await app.prisma.automationRun.deleteMany();
  await app.prisma.automationRule.deleteMany();
  // US-230 (AUD3-34): faltaban 2 de las 29 tablas. Sin limpiarlas, las filas de
  // energía se filtraban de un test a otro (el rollup y las alertas comparten
  // `deviceId` entre suites) y un fallo aparecía en el test equivocado.
  await app.prisma.energySample.deleteMany();
  await app.prisma.energyAlertRule.deleteMany();
  await app.prisma.recording.deleteMany();
  await app.prisma.presenceEvent.deleteMany();
  await app.prisma.dnsQueryLog.deleteMany();
  await app.prisma.knownDestination.deleteMany();
  await app.prisma.accessSchedule.deleteMany();
  // US-272/268. Mismo motivo que la nota de arriba sobre energía: sin limpiarlas, la
  // solicitud de un test reaparece en el siguiente y el fallo sale en el test
  // equivocado. `AccessRequest.email` es UNIQUE, así que además rompía por 409.
  await app.prisma.invitation.deleteMany();
  await app.prisma.accessRequest.deleteMany();
  await app.prisma.alertRule.deleteMany();
  await app.prisma.floorPlan.deleteMany(); // cascada a SurveyScan y SurveySample
  await app.prisma.integrationConfig.deleteMany();
  await app.prisma.setting.deleteMany();
  await app.prisma.user.deleteMany();
}

export interface SeedUserOptions {
  email?: string;
  password?: string;
  displayName?: string;
  role?: UserRole;
}

/** Crea un usuario con contraseña hasheada y lo devuelve junto a la contraseña en claro. */
export async function seedUser(
  app: FastifyInstance,
  opts: SeedUserOptions = {},
): Promise<{ id: string; email: string; role: UserRole; password: string }> {
  const email = opts.email ?? 'admin@krakenos.test';
  const password = opts.password ?? 'password123';
  const role = opts.role ?? 'admin';
  const passwordHash = await bcrypt.hash(password, 4); // cost bajo: tests rápidos
  const user = await app.prisma.user.create({
    data: { email, displayName: opts.displayName ?? 'Tester', passwordHash, role },
  });
  return { id: user.id, email, role, password };
}

/** Firma un access token válido para el usuario dado. */
export function signAccess(
  app: FastifyInstance,
  user: { id: string; email: string; role: UserRole },
): string {
  return app.jwt.sign({ sub: user.id, email: user.email, role: user.role, type: 'access' });
}

/**
 * Firma un token efímero `mfa-pending` (US-51) para un usuario. Con `expired: true`
 * usa `clockTimestamp` (una hora en el pasado) para situar `iat`/`exp` en el pasado y
 * producir un token ya expirado, sin esperas reales en el test.
 */
export function signMfaPending(
  app: FastifyInstance,
  userId: string,
  opts: { expired?: boolean; jti?: string } = {},
): string {
  const signOptions = opts.expired
    ? { expiresIn: 120, clockTimestamp: Date.now() - 60 * 60 * 1000 }
    : { expiresIn: 120 };
  // `jti` único (anti-replay, US-88); se puede fijar para tests de replay.
  return app.jwt.sign(
    { sub: userId, type: 'mfa-pending', jti: opts.jti ?? randomUUID() },
    signOptions,
  );
}

/** Header de autorización `Bearer` listo para inject. */
export function authHeader(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

/** Extrae el valor de la cookie del refresh token de una respuesta de inject (US-91). */
export function refreshCookie(res: { cookies: Array<{ name: string; value: string }> }): string {
  return res.cookies.find((c) => c.name === 'krakenos_rt')?.value ?? '';
}

/** Cookies para inject que envían el refresh token (US-91). */
export function refreshCookieHeader(token: string): { krakenos_rt: string } {
  return { krakenos_rt: token };
}

/**
 * Conecta un cliente Socket.io **autenticado**: firma un access token al vuelo y
 * lo envía en el handshake (`auth.token`), como exige el middleware del agente.
 * El middleware solo valida la firma/tipo del JWT, así que no hace falta que el
 * usuario exista en la DB.
 */
export function connectSocket(
  app: FastifyInstance,
  baseUrl: string,
  user: { id: string; email: string; role: UserRole } = {
    id: 'sock-user',
    email: 'sock@krakenos.test',
    role: 'admin',
  },
): Socket {
  return ioClient(baseUrl, {
    transports: ['websocket'],
    forceNew: true,
    auth: { token: signAccess(app, user) },
  });
}

/** Pausa `ms` milisegundos. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reintenta `fn` hasta que no lance o se agote `timeout`. Útil para asertar
 * efectos asíncronos best-effort (p. ej. el audit log se escribe sin await).
 */
export async function eventually<T>(
  fn: () => Promise<T> | T,
  timeout = 2000,
  interval = 25,
): Promise<T> {
  const start = Date.now();
  let lastErr: unknown;
  do {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      await sleep(interval);
    }
  } while (Date.now() - start < timeout);
  throw lastErr;
}

/** Arranca el servidor en un puerto efímero local y devuelve la URL base. */
export async function listenOnEphemeralPort(app: FastifyInstance): Promise<string> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No se pudo determinar el puerto del servidor de pruebas');
  }
  return `http://127.0.0.1:${address.port}`;
}
