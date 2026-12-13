import { ApiResponse, Bill, OCRResult, Rental, RentalMember, RentalInvite, RentalRole, ExpenseReport } from '@/types';
import { resolveApiUrl } from '@/lib/apiUrl';
import i18n from '@/lib/i18n';
import { getRentalSelection, scopedEndpoint } from '@/lib/rentalSelection';

export interface CreateBillPayload {
  meterReading: number;
  /** Previous period's ending reading (from the capture screen). */
  previousReading?: number;
  electricityRate: number;
  rent: number;
  /** YYYY-MM */
  period: string;
  imageUrl?: string;
  meterReplaced?: boolean;
}

export interface SignedUploadResult {
  uploadUrl: string;
  gcsPath: string;
  expiresAt: string;
}

export interface RequestOptions extends Omit<RequestInit, 'signal'> {
  /** Request-specific timeout in milliseconds. Defaults to 15s. OCR uses 30s. */
  timeoutMs?: number;
  rentalId?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

class ApiService {
  /** Will be replaced with a Firebase Auth token provider once auth is wired in. */
  private authTokenProvider: (() => Promise<string | null>) | null = null;

  setAuthTokenProvider(provider: () => Promise<string | null>) {
    this.authTokenProvider = provider;
  }

  /** Resolved per call so the dev-mode override picks up immediately. */
  getBaseUrl(): string {
    return resolveApiUrl();
  }

  private async request<T>(
    endpoint: string,
    options?: RequestOptions,
  ): Promise<ApiResponse<T>> {
    const baseUrl = this.getBaseUrl();
    const resolvedEndpoint = scopedEndpoint(endpoint, options?.rentalId);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((options?.headers as Record<string, string>) ?? {}),
    };

    if (this.authTokenProvider) {
      try {
        const token = await this.authTokenProvider();
        if (token) headers.Authorization = `Bearer ${token}`;
      } catch (err) {
        console.warn('failed to get auth token, sending request anonymously', err);
      }
    }

    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      const { timeoutMs: _tmo, rentalId: _rental, ...fetchOptions } = options ?? {};
      void _tmo;
      void _rental;
      response = await fetch(`${baseUrl}${resolvedEndpoint}`, {
        ...fetchOptions,
        headers,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if ((err as Error)?.name === 'AbortError') {
        throw new Error(i18n.t('errors.backend.timeout', { seconds: Math.round(timeoutMs / 1000) }));
      }
      if (err instanceof TypeError) {
        throw new Error(i18n.t('errors.backend.unreachable', { url: baseUrl }));
      }
      throw err;
    }
    clearTimeout(timer);

    let data: ApiResponse<T>;
    try {
      data = (await response.json()) as ApiResponse<T>;
    } catch {
      throw new Error(i18n.t('errors.backend.parseFailed', { status: response.status }));
    }

    if (!response.ok || data.success === false) {
      throw new Error(data.error || data.message || `HTTP ${response.status}`);
    }
    return data;
  }

  // OCR
  async processImage(input: { imageBase64?: string; imageUrl?: string; previousReading?: number; previousUsage?: number }, rentalId?: string): Promise<OCRResult> {
    const response = await this.request<OCRResult>('/ocr/process', {
      method: 'POST',
      body: JSON.stringify(input),
      // Gemini can take a few seconds; allow 30s before we give up
      timeoutMs: 60_000,
      rentalId,
    });
    return response.data!;
  }

  // Uploads
  async signUpload(billId: string, contentType: string, rentalId?: string): Promise<SignedUploadResult> {
    const response = await this.request<SignedUploadResult>('/uploads/sign', {
      method: 'POST',
      body: JSON.stringify({ billId, contentType }),
      rentalId,
    });
    return response.data!;
  }

  // Users
  /**
   * Idempotent: backend upserts /users/{uid}. Safe to call on every sign-in.
   */
  async bootstrapUser(profile?: { displayName?: string; photoURL?: string }): Promise<void> {
    await this.request<unknown>('/users/me', {
      method: 'POST',
      body: JSON.stringify({
        displayName: profile?.displayName ?? '',
        photoUrl: profile?.photoURL ?? '',
      }),
    });
  }

  async getMe(): Promise<{ uid: string; email: string; displayName?: string; adFree?: boolean } | null> {
    try {
      const response = await this.request<{ uid: string; email: string; displayName?: string; adFree?: boolean }>('/users/me');
      return response.data ?? null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('not_found')) return null;
      throw err;
    }
  }

  /**
   * Permanently deletes the signed-in user's account and ALL associated data
   * (meter photos, bills, settings, and the Firebase Auth login itself).
   * Irreversible. Must be called while a valid ID token is still held, i.e.
   * before signing out locally.
   */
  async deleteAccount(): Promise<void> {
    await this.request<unknown>('/users/me', { method: 'DELETE' });
  }

  /**
   * Permanently deletes all of the signed-in user's content — meter photos,
   * bills, and settings — while keeping the account/login. Irreversible.
   */
  async clearData(): Promise<void> {
    await this.request<unknown>('/users/me/data', { method: 'DELETE' });
  }

  /**
   * PUT the binary body straight to a signed upload URL (returned by signUpload()).
   * Bypasses the API request envelope; the signed URL is hosted by GCS itself.
   */
  async putBinaryToSignedUrl(
    uploadUrl: string,
    body: ArrayBuffer | Blob | Uint8Array,
    contentType: string,
    timeoutMs: number = 30_000,
  ): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        body: body as any,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`upload failed: HTTP ${res.status}`);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        throw new Error(i18n.t('errors.backend.timeout', { seconds: Math.round(timeoutMs / 1000) }));
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // Bills
  async createBill(payload: CreateBillPayload, rentalId?: string): Promise<Bill> {
    const response = await this.request<Bill>('/bills', {
      method: 'POST',
      body: JSON.stringify(payload),
      rentalId,
    });
    return response.data!;
  }

  async getBills(rentalId = getRentalSelection()): Promise<Bill[]> {
    const response = rentalId === 'all'
      ? await this.request<Bill[]>('/rentals/bills?rentalId=all')
      : await this.request<Bill[]>('/bills', { rentalId });
    return response.data || [];
  }

  async getBill(id: string, rentalId?: string): Promise<Bill> {
    const response = await this.request<Bill>(`/bills/${encodeURIComponent(id)}`, { rentalId });
    return response.data!;
  }

  async getLatestBill(rentalId?: string): Promise<Bill | null> {
    const response = await this.request<Bill>('/bills/latest', { rentalId });
    return response.data || null;
  }

  /** Toggle payment status (true = paid). */
  async setPaymentStatus(id: string, paid: boolean, rentalId?: string): Promise<Bill> {
    const response = await this.request<Bill>(`/bills/${id}/payment`, {
      method: 'PUT',
      body: JSON.stringify({ paid }),
      rentalId,
    });
    return response.data!;
  }

  async deleteBill(id: string, rentalId?: string): Promise<void> {
    await this.request<void>(`/bills/${id}`, {
      method: 'DELETE',
      rentalId,
    });
  }

  async getRentals(): Promise<Rental[]> {
    return (await this.request<Rental[]>('/rentals')).data ?? [];
  }

  async createRental(name: string): Promise<Rental> {
    return (await this.request<Rental>('/rentals', { method: 'POST', body: JSON.stringify({ name }) })).data!;
  }

  async updateRental(id: string, payload: { name?: string; archived?: boolean }): Promise<Rental> {
    return (await this.request<Rental>(`/rentals/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) })).data!;
  }

  async deleteRental(id: string): Promise<void> {
    await this.request(`/rentals/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async getRentalMembers(id: string): Promise<RentalMember[]> {
    return (await this.request<RentalMember[]>(`/rentals/${encodeURIComponent(id)}/members`)).data ?? [];
  }

  async setRentalMemberRole(id: string, uid: string, role: Exclude<RentalRole, 'owner'>): Promise<void> {
    await this.request(`/rentals/${encodeURIComponent(id)}/members/${encodeURIComponent(uid)}`, { method: 'PATCH', body: JSON.stringify({ role }) });
  }

  async removeRentalMember(id: string, uid: string): Promise<void> {
    await this.request(`/rentals/${encodeURIComponent(id)}/members/${encodeURIComponent(uid)}`, { method: 'DELETE' });
  }

  async transferRental(id: string, uid: string): Promise<void> {
    await this.request(`/rentals/${encodeURIComponent(id)}/ownership`, { method: 'POST', body: JSON.stringify({ uid }) });
  }

  async getRentalInvites(id: string): Promise<RentalInvite[]> {
    return (await this.request<RentalInvite[]>(`/rentals/${encodeURIComponent(id)}/invites`)).data ?? [];
  }

  async createRentalInvite(id: string, email: string, role: 'editor' | 'viewer'): Promise<{ invite: RentalInvite; code: string }> {
    return (await this.request<{ invite: RentalInvite; code: string }>(`/rentals/${encodeURIComponent(id)}/invites`, {
      method: 'POST', body: JSON.stringify({ email, role }),
    })).data!;
  }

  async revokeRentalInvite(id: string, invite: string): Promise<void> {
    await this.request(`/rentals/${encodeURIComponent(id)}/invites/${encodeURIComponent(invite)}`, { method: 'DELETE' });
  }

  async acceptRentalInvite(code: string): Promise<Rental> {
    return (await this.request<Rental>('/rentals/accept', { method: 'POST', body: JSON.stringify({ code }) })).data!;
  }

  async getExpenseReport(year: number, rentalId = getRentalSelection()): Promise<ExpenseReport> {
    return (await this.request<ExpenseReport>(`/reports/expenses?year=${year}&rentalId=${encodeURIComponent(rentalId)}`, { timeoutMs: 30_000 })).data!;
  }

  // Auth (LINE) — backend exchanges the OAuth code for a Firebase custom token.
  // Unauthenticated; safe to call before Firebase has a user.
  async exchangeLine(code: string, codeVerifier: string, redirectUri: string): Promise<string> {
    const response = await this.request<{ customToken: string }>('/auth/line/exchange', {
      method: 'POST',
      body: JSON.stringify({ code, codeVerifier, redirectUri }),
    });
    const token = response.data?.customToken;
    if (!token) {
      throw new Error('auth.line.exchangeFailed');
    }
    return token;
  }
}

export default new ApiService();
