import settingsService, { setAuthTokenProvider } from '../settings';
import { setRentalSelection } from '@/lib/rentalSelection';

jest.mock('@/lib/apiUrl', () => ({ resolveApiUrl: () => 'https://api.example.invalid/api/v1' }));

const originalFetch = global.fetch;

describe('space settings loading', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
    setAuthTokenProvider(async () => null);
    setRentalSelection('personal');
  });
  afterEach(() => { global.fetch = originalFetch; setRentalSelection('personal'); });

  it('does not replace a failed room load with a zero meter baseline', async () => {
    jest.mocked(fetch).mockResolvedValue({ ok: false, status: 503 } as Response);
    await expect(settingsService.getSettings('room-one')).rejects.toThrow('errors.settings.load_failed');
  });

  it('does not treat an invalid envelope as first-time settings', async () => {
    jest.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: null }) } as Response);
    await expect(settingsService.getSettings('room-one')).rejects.toThrow('errors.settings.load_failed');
  });

  it('keeps the explicit room while preserving valid server settings', async () => {
    setRentalSelection('room-two');
    jest.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: {
      previousMeterReading: 39100, defaultRent: 11500, setupCompleted: true,
    } }) } as Response);
    const result = await settingsService.getSettings('room-one');
    expect(result.previousMeterReading).toBe(39100);
    expect(result.defaultRent).toBe(11500);
    expect(jest.mocked(fetch).mock.calls[0][0]).toBe('https://api.example.invalid/api/v1/settings?rentalId=room-one');
  });
});