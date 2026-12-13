import { UserSettings } from '@/types';
import { resolveApiUrl } from '@/lib/apiUrl';
import { scopedEndpoint } from '@/lib/rentalSelection';

// Resolved per call so the dev-mode override and runtime config picks up
// immediately (rather than freezing whatever was set at module load time).
const baseUrl = (): string => resolveApiUrl();

// Fields aligned with backend models.UserSettings (no userId; that is determined by the token).
type SettingsPayload = Omit<UserSettings, 'userId' | 'updatedAt'>;

const DEFAULT_SETTINGS: UserSettings = {
  defaultElectricityRate: 4.5,
  defaultRent: 8000,
  previousMeterReading: 0,
  landlordName: '',
  paymentMethod: 'bank_transfer',
  messageTemplate: '',
  setupCompleted: false,
};

let authTokenProvider: (() => Promise<string | null>) | null = null;

export function setAuthTokenProvider(p: () => Promise<string | null>) {
  authTokenProvider = p;
}

async function authedFetch(path: string, init: RequestInit = {}, rentalId?: string): Promise<Response> {
  const endpoint = scopedEndpoint(path, rentalId);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (authTokenProvider) {
    try {
      const token = await authTokenProvider();
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch (err) {
      console.warn('settings: failed to get auth token', err);
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    return await fetch(`${baseUrl()}${endpoint}`, { ...init, headers, signal: init.signal ?? controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function toPayload(s: UserSettings): SettingsPayload {
  return {
    defaultElectricityRate: s.defaultElectricityRate,
    defaultRent: s.defaultRent,
    previousMeterReading: s.previousMeterReading,
    landlordName: s.landlordName ?? '',
    paymentMethod: s.paymentMethod ?? '',
    messageTemplate: s.messageTemplate ?? '',
    setupCompleted: s.setupCompleted ?? false,
    language: s.language,
    notificationsEnabled: s.notificationsEnabled,
    autoBackup: s.autoBackup,
  };
}

class SettingsService {
  async getSettings(rentalId?: string): Promise<UserSettings> {
    const res = await authedFetch('/settings', {}, rentalId);
    if (!res.ok) throw new Error('errors.settings.load_failed');
    const result = await res.json();
    if (!result.success || !result.data) throw new Error(result.error || 'errors.settings.load_failed');
    return { ...DEFAULT_SETTINGS, ...result.data };
  }

  /** Full overwrite */
  async saveSettings(settings: UserSettings, rentalId?: string): Promise<void> {
    const res = await authedFetch('/settings', {
      method: 'PUT',
      body: JSON.stringify(toPayload(settings)),
    }, rentalId);
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`save settings failed: HTTP ${res.status} ${txt}`);
    }
  }

  /** Partial update; only sends fields that are present */
  async patchSettings(partial: Partial<SettingsPayload>, rentalId?: string): Promise<UserSettings> {
    const res = await authedFetch('/settings', {
      method: 'PATCH',
      body: JSON.stringify(partial),
    }, rentalId);
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`patch settings failed: HTTP ${res.status} ${txt}`);
    }
    const result = await res.json();
    return { ...DEFAULT_SETTINGS, ...result.data };
  }

  async updatePreviousMeterReading(reading: number): Promise<void> {
    await this.patchSettings({ previousMeterReading: reading });
  }

  async clearSettings(): Promise<void> {
    const res = await authedFetch('/settings', { method: 'DELETE' });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`clear settings failed: HTTP ${res.status} ${txt}`);
    }
  }

  async testConnection(): Promise<boolean> {
    try {
      const res = await fetch(`${baseUrl()}/health`, { method: 'GET' });
      return res.ok;
    } catch {
      return false;
    }
  }
}

export default new SettingsService();
