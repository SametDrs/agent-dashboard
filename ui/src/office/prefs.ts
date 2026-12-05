export interface OfficePrefs {
  elevator: boolean;
}

export const DEFAULT_OFFICE_PREFS: OfficePrefs = { elevator: true };

const key = 'ad-office';

export function loadOfficePrefs(): OfficePrefs {
  try {
    const saved: Partial<OfficePrefs> | null = JSON.parse(localStorage.getItem(key) ?? 'null');
    return { elevator: typeof saved?.elevator === 'boolean' ? saved.elevator : DEFAULT_OFFICE_PREFS.elevator };
  } catch {
    return { ...DEFAULT_OFFICE_PREFS };
  }
}

export function saveOfficePrefs(prefs: OfficePrefs) {
  try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { /* Preferences still apply in memory. */ }
}
