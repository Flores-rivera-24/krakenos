import type { ApplyUpdateResponse, CancelUpdateResponse, UpdatePlan } from '@krakenos/types';
import { AlertTriangle, ArrowUpCircle, CheckCircle2, RefreshCw, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Callout } from '@/components/ui/callout';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog } from '@/components/ui/dialog';
import { StaleBadge } from '@/components/ui/stale-badge';
import { WidgetError } from '@/components/ui/widget-error';
import { RichText } from '@/components/ui/rich-text';
import { api } from '@/lib/api';
import { describeError } from '@/lib/errors';
import { formatTime } from '@/lib/format';
import { useT } from '@/lib/i18n';
import { usePolling } from '@/lib/use-polling';
import { useAuthStore } from '@/store/auth.store';
import { toast } from '@/store/toast.store';
import '@/lib/i18n/catalog/fragments/ajustes';

/** Comando que activa el helper de root, sin el cual el modo paquete no puede actualizarse desde la app. */
const HELPER_COMMAND = 'sudo krakenos-setup --with-helper';

/** Mensaje propio por código de rechazo: nunca se pinta el texto crudo del servidor. */
const BLOCKED_COPY = {
  NOT_AN_UPGRADE: 'settings.update.blocked.notAnUpgrade',
  MIN_FROM: 'settings.update.blocked.minFrom',
  BAD_SIGNATURE: 'settings.update.blocked.badSignature',
  BAD_PACKAGE: 'settings.update.blocked.badPackage',
  NO_ARTIFACT: 'settings.update.blocked.noArtifact',
  INSTALL_REFUSED: 'settings.update.blocked.installRefused',
} as const;

/** Rechazos que se repetirán igual con la MISMA versión destino: reintentar no sirve, el botón se oculta. */
const SAME_VERSION_REJECTIONS = new Set([
  'BAD_SIGNATURE',
  'BAD_PACKAGE',
  'MIN_FROM',
  'NOT_AN_UPGRADE',
  'INSTALL_REFUSED',
]);

/** ¿Tiene sentido ofrecer otro intento tras la última actualización? */
function retryInvited(plan: UpdatePlan): boolean {
  const r = plan.lastResult;
  if (!r || r.ok) return true;
  // La reversión falló: el sistema puede estar a medias y reintentar encima empeora las cosas.
  if (r.steps.some((s) => s.step === 'rollback' && s.status === 'failed')) return false;
  const rejected = r.steps.some(
    (s) => s.status === 'failed' && s.code && SAME_VERSION_REJECTIONS.has(s.code),
  );
  return !(rejected && r.targetVersion === plan.latest);
}

/**
 * Actualizaciones (US-116 comprobación + US-190 one-click con rollback). Muestra
 * la versión instalada y, si hay un repo configurado, si existe una release más
 * nueva. En despliegues systemd un admin puede **aplicar la actualización desde
 * aquí** (con rollback automático); en Docker se muestra el comando manual, porque
 * el contenedor no puede auto-reemplazarse. Opt-in: sin `UPDATE_CHECK_REPO`, la
 * comprobación aparece desactivada.
 */
export function UpdateCard() {
  const t = useT();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const [plan, setPlan] = useState<UpdatePlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [applying, setApplying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // Solo `windows-service`: reiniciar la app mientras se instala exige confirmación explícita.
  const [confirming, setConfirming] = useState(false);
  const aliveRef = useRef(true);

  const load = useCallback(async () => {
    try {
      const p = await api.get<UpdatePlan>('/system/update/plan');
      if (aliveRef.current) {
        setPlan(p);
        setFailed(false);
      }
    } catch {
      // Un plan ya leído se conserva: un sondeo caído no lo convierte en «desactivada».
      if (aliveRef.current) setFailed(true);
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void load();
    return () => {
      aliveRef.current = false;
    };
  }, [load]);

  // Mientras hay una actualización en curso, refresca el plan cada 5 s para ir
  // mostrando el resultado (correcta / revertida) cuando el actualizador termine.
  // US-262: iba con un `setInterval` a pelo y seguía sondeando con la pestaña
  // oculta; `usePolling` lo para y **relee al volver**, que es justo el momento en
  // que alguien vuelve a mirar si la actualización terminó.
  usePolling(load, 5000, { enabled: Boolean(plan?.inProgress) });

  const apply = async () => {
    setApplying(true);
    try {
      const res = await api.post<ApplyUpdateResponse>('/system/update/apply', {});
      if (res.started) {
        toast.success(t('settings.update.started'));
      } else {
        // Motivo generado por el servidor (fuera de ventana, docker, sin cambios…).
        toast.error(res.message || t('settings.update.error'));
      }
      await load();
    } catch (err) {
      toast.error(describeError(err, t('settings.update.error')));
    } finally {
      if (aliveRef.current) setApplying(false);
    }
  };

  /**
   * Libera el lock de «en curso» (US-232). La caducidad automática ya cubre al
   * actualizador muerto; esto es para el que sigue vivo pero atascado, que antes
   * dejaba la función bloqueada sin más salida que borrar el fichero por SSH.
   */
  const cancel = async () => {
    setCancelling(true);
    try {
      const res = await api.post<CancelUpdateResponse>('/system/update/cancel');
      if (res.cancelled) toast.success(t('settings.update.cancelled'));
      else toast.error(res.message || t('settings.update.cancelError'));
      await load();
    } catch (err) {
      toast.error(describeError(err, t('settings.update.cancelError')));
    } finally {
      if (aliveRef.current) setCancelling(false);
    }
  };

  const failedResult = plan?.lastResult && !plan.lastResult.ok ? plan.lastResult : null;

  const canApply =
    isAdmin && plan?.canSelfUpdate && plan.updateAvailable && !plan.inProgress && !applying;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('settings.update.title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {failed && plan && <StaleBadge />}
        <div className="flex items-center justify-between text-kr-base">
          <span className="text-kr-secondary">{t('settings.update.installed')}</span>
          <span className="font-mono text-kr-primary">{plan?.current ?? '—'}</span>
        </div>

        {/* Tras un fallo, el aviso va PRIMERO: es lo que explica por qué no se ofrece (o se desaconseja) reintentar. */}
        {failedResult && plan && !loading && <LastResult result={failedResult} mode={plan.mode} />}

        {loading ? (
          <p className="flex items-center gap-2 text-kr-sm text-kr-muted">
            <RefreshCw className="h-4 w-4 animate-spin" aria-hidden />
            {t('settings.update.checking')}
          </p>
        ) : !plan && failed ? (
          <WidgetError
            message={t('settings.update.loadError')}
            onRetry={() => {
              setLoading(true);
              void load();
            }}
          />
        ) : !plan || !plan.enabled ? (
          <p className="text-kr-sm text-kr-muted">
            {t('settings.update.disabled', { env: 'UPDATE_CHECK_REPO' })}
          </p>
        ) : plan.inProgress ? (
          <div className="space-y-2">
            <p className="flex items-center gap-2 text-kr-sm text-kr-secondary">
              <RefreshCw className="h-4 w-4 animate-spin" aria-hidden />
              {t('settings.update.inProgress')}
            </p>
            {plan.inProgressSince && (
              <p className="text-kr-xs text-kr-muted">
                {t('settings.update.inProgressSince', {
                  time: formatTime(plan.inProgressSince),
                })}
              </p>
            )}
            {isAdmin && (
              <Button variant="outline" onClick={() => void cancel()} disabled={cancelling}>
                {cancelling ? t('settings.update.cancelling') : t('settings.update.cancel')}
              </Button>
            )}
          </div>
        ) : plan.updateAvailable ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-kr-sm text-warning">
              <ArrowUpCircle className="h-4 w-4 shrink-0" aria-hidden />
              <span>{t('settings.update.available', { version: plan.latest ?? '' })}</span>
            </div>

            {plan.mode === 'windows-service' &&
            (!plan.canSelfUpdate || plan.helperReady === false) ? (
              // Sin la tarea de SYSTEM no hay botón ni comando que dar: se dice qué falta, y solo a quien administra.
              isAdmin && (
                <p className="text-kr-sm text-kr-secondary">{t('settings.update.taskMissing')}</p>
              )
            ) : plan.canSelfUpdate ? (
              plan.blockedReason === 'NODE_TOO_OLD' ? (
                <Callout variant="warning" standing>
                  <RichText>
                    {t('settings.update.nodeTooOld', { version: plan.requiredNode ?? '' })}
                  </RichText>
                </Callout>
              ) : plan.helperReady === false ? (
                isAdmin && (
                  <div className="space-y-2">
                    <p className="text-kr-sm text-kr-secondary">
                      {t('settings.update.helperMissing')}
                    </p>
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 flex-1 overflow-x-auto break-all rounded-md bg-kr-elevated px-2 py-1 font-mono text-kr-xs text-kr-primary">
                        {HELPER_COMMAND}
                      </code>
                      <CopyButton value={HELPER_COMMAND} label={t('settings.update.copyCommand')} />
                    </div>
                  </div>
                )
              ) : (
                isAdmin &&
                retryInvited(plan) && (
                  <Button
                    onClick={() =>
                      plan.mode === 'windows-service' ? setConfirming(true) : void apply()
                    }
                    disabled={!canApply}
                  >
                    {applying ? t('settings.update.applying') : t('settings.update.applyNow')}
                  </Button>
                )
              )
            ) : plan.dockerCommand ? (
              <div className="space-y-2">
                <p className="text-kr-sm text-kr-secondary">{t('settings.update.dockerHint')}</p>
                <div className="flex items-center gap-2">
                  <code className="min-w-0 flex-1 overflow-x-auto break-all rounded-md bg-kr-elevated px-2 py-1 font-mono text-kr-xs text-kr-primary">
                    {plan.dockerCommand}
                  </code>
                  <CopyButton value={plan.dockerCommand} label={t('settings.update.copyCommand')} />
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="flex items-center gap-2 text-kr-sm text-success">
            <CheckCircle2 className="h-4 w-4" aria-hidden />
            {t('settings.update.upToDate')}
            {plan.latest ? ` (${plan.latest})` : ''}
          </p>
        )}

        {plan?.maintenanceWindow && !loading && (
          <p className="text-kr-xs text-kr-muted">
            {t('settings.update.maintenanceWindow', { window: plan.maintenanceWindow })}
          </p>
        )}

        {plan?.lastResult && !failedResult && !loading && (
          <LastResult result={plan.lastResult} mode={plan.mode} />
        )}

        {plan?.enabled && !loading && !plan.inProgress && (
          <div className="flex items-center gap-2 text-kr-xs text-kr-muted">
            {t('settings.update.checkedAgainst')}
          </div>
        )}
      </CardContent>

      {confirming && plan && (
        <Dialog open onClose={() => setConfirming(false)} aria-labelledby="dialog-update-title">
          <h3 id="dialog-update-title" className="text-kr-lg font-semibold text-kr-primary">
            {t('settings.update.confirmTitle', { version: plan.latest ?? '' })}
          </h3>
          <p className="mt-2 text-kr-sm text-kr-secondary">
            {t('settings.update.confirmWindows', { current: plan.current ?? '' })}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setConfirming(false);
                void apply();
              }}
            >
              {t('settings.update.confirm')}
            </Button>
          </div>
        </Dialog>
      )}
    </Card>
  );
}

/** Resumen de la última actualización aplicada (correcta / revertida / fallida). */
function LastResult({
  result,
  mode,
}: {
  result: NonNullable<UpdatePlan['lastResult']>;
  mode: UpdatePlan['mode'];
}) {
  const t = useT();
  if (result.ok) {
    return (
      <p className="flex items-center gap-2 text-kr-xs text-kr-muted">
        <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden />
        {t('settings.update.lastOk', { from: result.fromVersion, to: result.targetVersion ?? '' })}
      </p>
    );
  }
  if (!result.rolledBack && result.steps.some((s) => s.code === 'NODE_TOO_OLD')) {
    return (
      <Callout variant="warning" standing>
        <RichText>{t('settings.update.lastNodeTooOld')}</RichText>
      </Callout>
    );
  }
  const blocked = result.steps.find(
    (s) => s.status === 'failed' && s.code && s.code in BLOCKED_COPY,
  );
  if (!result.rolledBack && blocked?.code && blocked.code !== 'NODE_TOO_OLD') {
    return (
      <Callout variant="warning" standing>
        <RichText>
          {mode === 'windows-service' && blocked.code === 'INSTALL_REFUSED'
            ? t('settings.update.blocked.installRefusedWindows')
            : t(BLOCKED_COPY[blocked.code as keyof typeof BLOCKED_COPY])}
        </RichText>
      </Callout>
    );
  }
  // Un paso `rollback` fallido manda sobre `rolledBack`: la reversión no terminó. Se decide por el
  // `code` tipado, nunca por `detail` (texto libre del sistema).
  const rollbackFailed = result.steps.find((s) => s.step === 'rollback' && s.status === 'failed');
  if (rollbackFailed) {
    return (
      <Callout variant="warning" standing>
        <RichText>
          {rollbackFailed.code === 'NO_PREVIOUS_PACKAGE'
            ? t('settings.update.lastNoPreviousPackage')
            : mode === 'windows-service'
              ? t('settings.update.lastRollbackFailedWindows')
              : t('settings.update.lastRollbackFailed')}
        </RichText>
      </Callout>
    );
  }
  // La nueva nunca se instaló (descarga caída, root no llegó a instalar): no hubo reversión, sigue la de antes.
  if (result.steps.some((s) => s.step === 'rollback' && s.code === 'STILL_INSTALLED')) {
    return (
      <p className="flex items-start gap-2 text-kr-xs text-warning">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        {t('settings.update.lastStillInstalled', { from: result.fromVersion })}
      </p>
    );
  }
  if (result.rolledBack && mode === 'windows-service') {
    return (
      <p className="flex items-start gap-2 text-kr-xs text-warning">
        <RotateCcw className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        {t('settings.update.lastRolledBackWindows', { from: result.fromVersion })}
      </p>
    );
  }
  if (result.rolledBack && mode === 'package') {
    return (
      <p className="flex items-start gap-2 text-kr-xs text-warning">
        <RotateCcw className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        {t('settings.update.lastRolledBackPackage', { from: result.fromVersion })}
      </p>
    );
  }
  return (
    <p className="flex items-center gap-2 text-kr-xs text-warning">
      {result.rolledBack ? (
        <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden />
      ) : (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
      )}
      {result.rolledBack
        ? t('settings.update.lastRolledBack', { from: result.fromVersion })
        : t('settings.update.lastFailed')}
    </p>
  );
}
