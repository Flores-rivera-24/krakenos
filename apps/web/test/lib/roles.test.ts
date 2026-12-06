import { USER_ROLES } from '@krakenos/types';
import { describe, expect, it } from 'vitest';
import { NAV_GROUPS, navGroupsForRole, mobileNavForRole } from '@/components/layout/nav';
import '@/lib/i18n/catalog/fragments/usuarios';
import { t } from '@/lib/i18n';
import { ROLE_LABEL_KEYS, canControlHome, etiquetaDeRol } from '@/lib/roles';

/** Roles del hogar en el cliente (US-179) — capa cosmética del servidor. */
describe('lib/roles + nav por rol (US-179)', () => {
  it('canControlHome: admin y member operan; kid/guest/viewer no', () => {
    expect(canControlHome('admin')).toBe(true);
    expect(canControlHome('member')).toBe(true);
    expect(canControlHome('kid')).toBe(false);
    expect(canControlHome('guest')).toBe(false);
    expect(canControlHome('viewer')).toBe(false);
    expect(canControlHome(undefined)).toBe(false);
  });

  it('hay etiqueta humana para todos los roles', () => {
    for (const role of USER_ROLES) {
      expect(t(ROLE_LABEL_KEYS[role])).toBeTruthy();
    }
  });

  it('etiquetaDeRol nombra cada rol y declara el que no conoce, sin pintarlo crudo', () => {
    expect(etiquetaDeRol('admin', t)).toBe('Administrador');
    expect(etiquetaDeRol('viewer', t)).toBe('Observador');
    expect(etiquetaDeRol('superuser', t)).toBe('Rol no reconocido (superuser)');
    // Ni un valor heredado del prototipo se cuela como rol.
    expect(etiquetaDeRol('constructor', t)).toBe('Rol no reconocido (constructor)');
  });

  it('la intro de «Añadir usuario» usa el nombre del rol, no otro («Solo lectura»)', () => {
    // Una palabra que se ENSEÑA y se COMPARA sale de la misma clave: el rol se llama
    // «Observador» en el selector, y la intro no puede llamarlo de otra manera.
    expect(t('users.addHint')).toContain(`«${t(ROLE_LABEL_KEYS.viewer)}»`);
    expect(t('users.addHint')).not.toContain('Solo lectura');
  });

  it('admin y viewer ven toda la navegación', () => {
    for (const role of ['admin', 'viewer'] as const) {
      expect(navGroupsForRole(role).map((g) => g.id)).toEqual([
        'general',
        'red',
        'hogar',
        'red-avanzada',
        'sistema',
      ]);
    }
  });

  it('member no ve «Red avanzada»; kid/guest ven la UI reducida', () => {
    expect(navGroupsForRole('member').map((g) => g.id)).toEqual([
      'general',
      'red',
      'hogar',
      'sistema',
    ]);
    for (const role of ['kid', 'guest'] as const) {
      const groups = navGroupsForRole(role);
      expect(groups.map((g) => g.id)).toEqual(['general', 'hogar', 'sistema']);
      const paths = groups.flatMap((g) => g.items.map((i) => i.to));
      expect(paths).not.toContain('/firewall');
      expect(paths).not.toContain('/connect');
      expect(paths).toContain('/settings'); // su perfil (contraseña, passkeys)
    }
  });

  it('modo sencillo (US-176): oculta «Red avanzada» para cualquier rol; avanzado = todo', () => {
    expect(navGroupsForRole('admin', 'simple').map((g) => g.id)).toEqual([
      'general',
      'red',
      'hogar',
      'sistema',
    ]);
    expect(navGroupsForRole('admin', 'advanced').map((g) => g.id)).toContain('red-avanzada');
    // Ausente (sesión antigua) = avanzado: el comportamiento de siempre.
    expect(navGroupsForRole('admin').map((g) => g.id)).toContain('red-avanzada');

    const simple = mobileNavForRole('admin', 'simple');
    const paths = [...simple.primary, ...simple.secondary].map((i) => i.to);
    for (const technical of ['/vpn', '/firewall', '/vlans', '/qos', '/dns']) {
      expect(paths).not.toContain(technical);
    }
    expect(paths).toContain('/inventory');
  });

  it('la bottom-nav móvil se filtra al conjunto visible del rol', () => {
    const kid = mobileNavForRole('kid');
    const kidPaths = [...kid.primary, ...kid.secondary].map((i) => i.to);
    expect(kidPaths).not.toContain('/firewall');
    expect(kidPaths).not.toContain('/traffic');
    expect(kidPaths).toContain('/iot');

    const admin = mobileNavForRole('admin');
    expect(admin.primary.map((i) => i.to)).toContain('/traffic');
    // 4 destinos + «Más» = 5 celdas; Conectar va en «Más», el primero (General va antes).
    expect(admin.primary.map((i) => i.to)).toEqual(['/', '/inventory', '/iot', '/traffic']);
    expect(admin.secondary.map((i) => i.to)[0]).toBe('/connect');
  });

  it('el filtro por rol va por `id`, no por el texto: cambiar la cabecera no lo rompe', () => {
    const grupo = NAV_GROUPS.find((g) => g.id === 'red-avanzada');
    if (!grupo) throw new Error('falta el grupo red-avanzada');
    const original = grupo.labelKey;
    grupo.labelKey = 'nav.group.system';
    try {
      expect(navGroupsForRole('member').map((g) => g.id)).not.toContain('red-avanzada');
      expect(navGroupsForRole('admin', 'simple').map((g) => g.id)).not.toContain('red-avanzada');
      expect(navGroupsForRole('admin').map((g) => g.id)).toContain('red-avanzada');
    } finally {
      grupo.labelKey = original;
    }
  });
});
