import { ArrowRight, CheckCircle2, Circle, Router, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { getIntegrations } from '@/lib/integrations';
import { cn } from '@/lib/utils';
import { useAuthStore } from '@/store/auth.store';
import { useT } from '@/lib/i18n';
import '@/lib/i18n/catalog/fragments/panel';

const DISMISS_KEY = 'krakenos-onboarding-dismissed';

interface Step {
  id: string;
  label: string;
  description: string;
  to: string;
  done: boolean;
}

/**
 * Tarjeta de "primeros pasos" (US-145) para el primer arranque: guía a un usuario
 * nuevo a conectar sus dispositivos. Marca como hechos los pasos ya configurados
 * (según `/api/integrations`), se descarta a mano y desaparece sola cuando lo esencial
 * (red + un IoT) ya está conectado. Solo para administradores (quien da de alta equipos).
 */
export function GettingStarted() {
  const t = useT();
  const role = useAuthStore((s) => s.user?.role);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [routerDone, setRouterDone] = useState(false);
  const [iotDone, setIotDone] = useState(false);

  useEffect(() => {
    // Solo el administrador lee la config: para los demás roles `/api/integrations` es un 403.
    if (role !== 'admin') return;
    let active = true;
    getIntegrations()
      .then((domains) => {
        if (!active) return;
        setRouterDone(domains.find((d) => d.domain === 'driver')?.source === 'db');
        setIotDone(domains.find((d) => d.domain === 'iot')?.source === 'db');
      })
      .catch(() => undefined); // sin datos: se muestran los pasos sin marcar
    return () => {
      active = false;
    };
  }, [role]);

  // Solo el administrador conecta equipos; y no molestamos si ya está descartada o
  // si lo esencial (red + un dispositivo IoT) ya está conectado.
  if (role !== 'admin' || dismissed || (routerDone && iotDone)) return null;

  const dismiss = (): void => {
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* ignore */
    }
    setDismissed(true);
  };

  const steps: Step[] = [
    {
      id: 'router',
      label: t('gettingStarted.network.title'),
      description: t('gettingStarted.network.desc'),
      to: '/connect',
      done: routerDone,
    },
    {
      id: 'iot',
      label: t('gettingStarted.iot.title'),
      description: t('gettingStarted.iot.desc'),
      to: '/connect',
      done: iotDone,
    },
    {
      id: 'wifi',
      label: t('gettingStarted.wifi.title'),
      description: t('gettingStarted.wifi.desc'),
      to: '/wifi',
      done: false,
    },
    {
      id: 'camera',
      label: t('gettingStarted.camera.title'),
      description: t('gettingStarted.camera.desc'),
      to: '/cameras',
      done: false,
    },
  ];

  return (
    <section
      aria-labelledby="onboarding-title"
      className="rounded-xl border border-kr bg-kr-surface p-5"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-kr-elevated text-kr-accent">
            <Router className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <h3 id="onboarding-title" className="text-kr-lg font-semibold text-kr-primary">
              {t('gettingStarted.welcome')}
            </h3>
            <p className="text-kr-sm text-kr-secondary">{t('gettingStarted.intro')}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t('gettingStarted.dismiss')}
          className="relative tap-target rounded-sm p-1 text-kr-secondary hover:bg-kr-elevated hover:text-kr-primary"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <ul className="mt-4 grid gap-2 sm:grid-cols-2">
        {steps.map((step) => (
          <li key={step.id}>
            <Link
              to={step.to}
              className={cn(
                'flex items-start gap-3 rounded-lg border border-kr p-3 transition-colors hover:bg-kr-elevated',
                step.done && 'opacity-70',
              )}
            >
              {step.done ? (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
              ) : (
                <Circle className="mt-0.5 h-5 w-5 shrink-0 text-kr-secondary" aria-hidden />
              )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-kr-base font-medium text-kr-primary">
                  {step.label}
                  {step.done && (
                    <span className="text-kr-xs text-success">{t('gettingStarted.done')}</span>
                  )}
                </span>
                <span className="block text-kr-sm text-kr-secondary">{step.description}</span>
              </span>
              {!step.done && (
                <ArrowRight className="mt-0.5 h-4 w-4 shrink-0 text-kr-secondary" aria-hidden />
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
