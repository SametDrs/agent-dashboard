export interface OfficePrefs {
  elevator: boolean;
}

export const DEFAULT_OFFICE_PREFS: OfficePrefs = { elevator: true };

const key = 'ad-office';

/** The elevator animation defaults to off when the OS asks for reduced motion; a saved choice wins. */
function prefersReducedMotion(): boolean {
  try { return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

export function loadOfficePrefs(): OfficePrefs {
  try {
    const saved: Partial<OfficePrefs> | null = JSON.parse(localStorage.getItem(key) ?? 'null');
    return { elevator: typeof saved?.elevator === 'boolean' ? saved.elevator : DEFAULT_OFFICE_PREFS.elevator && !prefersReducedMotion() };
  } catch {
    return { elevator: DEFAULT_OFFICE_PREFS.elevator && !prefersReducedMotion() };
  }
}

export function saveOfficePrefs(prefs: OfficePrefs) {
  try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { /* Preferences still apply in memory. */ }
}
