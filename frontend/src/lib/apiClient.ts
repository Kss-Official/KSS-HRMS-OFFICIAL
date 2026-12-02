// Centralized API Client for Kalpanaaa HRMS Python FastAPI & Neon PostgreSQL Backend
import { safeGetString, safeSetString, safeRemoveItem } from './safeStorage';

export const getBaseUrl = (): string => {
  let rawUrl = '';
  if (typeof window !== 'undefined' && (window as any).env?.VITE_API_BASE_URL) {
    rawUrl = (window as any).env.VITE_API_BASE_URL;
  } else if (import.meta.env.VITE_API_BASE_URL) {
    rawUrl = import.meta.env.VITE_API_BASE_URL;
  }

  // 1. Auto-sanitize accidental Vercel dashboard management URLs (e.g. "https://vercel.com/kss3/kss-hrms-official-ojen")
  if (rawUrl && rawUrl.includes('vercel.com/')) {
    const parts = rawUrl.split('/').filter(Boolean);
    const projectName = parts[parts.length - 1]; // "kss-hrms-official-ojen"
    rawUrl = `https://${projectName}.vercel.app/api/v1`;
  }

  // 2. Ensure trailing /api/v1 if an absolute URL was provided without the API prefix
  if (rawUrl && (rawUrl.startsWith('http://') || rawUrl.startsWith('https://'))) {
    let clean = rawUrl.replace(/\/+$/, '');
    if (!clean.endsWith('/api/v1')) {
      if (clean.endsWith('/api')) {
        clean = `${clean}/v1`;
      } else {
        clean = `${clean}/api/v1`;
      }
    }
    return clean;
  }

  if (rawUrl) {
    return rawUrl.replace(/\/+$/, '');
  }

  // 3. In browser on Vercel deployment, automatically resolve backend URL
  if (typeof window !== 'undefined') {
    if (window.location.hostname.includes('kss-hrms-official')) {
      return 'https://kss-hrms-official-ojen.vercel.app/api/v1';
    }
    return '/api/v1';
  }

  return 'http://127.0.0.1:8000/api/v1';
};

export const API_BASE_URL = getBaseUrl();

export function getAuthToken(): string | null {
  return safeGetString('kalpanaaa_jwt_token');
}

export function setAuthToken(token: string): void {
  safeSetString('kalpanaaa_jwt_token', token);
}

export function getRefreshToken(): string | null {
  return safeGetString('kalpanaaa_refresh_token');
}

export function setRefreshToken(token: string): void {
  safeSetString('kalpanaaa_refresh_token', token);
}

export function removeAuthToken(): void {
  safeRemoveItem('kalpanaaa_jwt_token');
  safeRemoveItem('kalpanaaa_refresh_token');
  try { clearApiCache(); } catch {}
}

// In-flight request deduplication (prevents duplicate concurrent GETs while never serving stale data)
const inFlightRequests = new Map<string, Promise<any>>();

const clearPersistedApiCache = (endpointPrefix?: string): void => {
  if (typeof window === 'undefined') return;
  try {
    for (const store of [sessionStorage, localStorage]) {
      const keysToRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && k.startsWith('kss_api_cache_') && (!endpointPrefix || k.includes(endpointPrefix))) {
          keysToRemove.push(k);
        }
      }
      keysToRemove.forEach(k => store.removeItem(k));
    }
  } catch {}
};

export function clearApiCache(endpointPrefix?: string): void {
  if (!endpointPrefix) {
    inFlightRequests.clear();
  } else {
    for (const key of inFlightRequests.keys()) {
      if (key.includes(endpointPrefix)) {
        inFlightRequests.delete(key);
      }
    }
  }
  clearPersistedApiCache(endpointPrefix);
}

// Cached API responses (employees, attendance, leaves...) are keyed by URL only. If a different user logs in
// on the same browser they must never be served the previous user's cached data, so the cache is tagged with
// the owner (JWT subject) and wiped whenever the owner changes.
const CACHE_OWNER_KEY = 'kss_cache_owner';
function tokenSubject(token: string | null): string {
  if (!token) return 'anon';
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return String(payload.sub || 'anon');
  } catch {
    return 'anon';
  }
}

export function isTokenExpired(token: string | null): boolean {
  if (!token) return true;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (!payload.exp) return false;
    return (payload.exp * 1000) <= (Date.now() + 15000); // 15-second buffer
  } catch {
    return true;
  }
}

function ensureCacheBelongsToCurrentUser(token: string | null): void {
  if (typeof window === 'undefined') return;
  const owner = tokenSubject(token);
  const previous = safeGetString(CACHE_OWNER_KEY);
  if (previous !== owner) {
    clearApiCache();
    safeSetString(CACHE_OWNER_KEY, owner);
  }
}

// In-flight shared promise to deduplicate token refresh across parallel requests
let activeRefreshPromise: Promise<string | null> | null = null;

async function refreshAuthToken(): Promise<string | null> {
  if (activeRefreshPromise) return activeRefreshPromise;

  activeRefreshPromise = (async () => {
    // 1. Try FastAPI refresh token
    const refreshToken = getRefreshToken();
    if (refreshToken) {
      try {
        const refreshRes = await fetch(`${API_BASE_URL}/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: refreshToken })
        });
        if (refreshRes.ok) {
          const refreshData = await refreshRes.json();
          if (refreshData.access_token) {
            setAuthToken(refreshData.access_token);
            return refreshData.access_token;
          }
        }
      } catch (refreshErr) {
        console.warn('[API] Automatic token refresh failed:', refreshErr);
      }
    }

    // 2. Try Firebase session sync as fallback (works even if securetoken.googleapis.com is unreachable)
    if (typeof window !== 'undefined') {
      try {
        const { auth } = await import('./firebase');
        const fbUser = auth.currentUser;
        const cachedEmail = safeGetString('kss_v1_session_email') || safeGetString('kss_last_login_email');
        const userEmail = fbUser?.email || cachedEmail;
        const userUid = fbUser?.uid || safeGetString('kss_v1_session') || null;

        if (userEmail || userUid) {
          const fbToken = fbUser ? await Promise.race([
            fbUser.getIdToken(false),
            new Promise<null>(resolve => setTimeout(() => resolve(null), 2500))
          ]).catch(() => null) : null;

          const cleanEndpoint = API_BASE_URL.endsWith('/api/v1') ? '' : '/api/v1';
          const syncRes = await fetch(`${API_BASE_URL}${cleanEndpoint}/auth/firebase-sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: userEmail, uid: userUid, firebase_token: fbToken })
          });
          if (syncRes.ok) {
            const syncData = await syncRes.json();
            if (syncData.access_token) {
              setAuthToken(syncData.access_token);
              if (syncData.refresh_token) setRefreshToken(syncData.refresh_token);
              return syncData.access_token;
            }
          }
        }
      } catch (fbSyncErr) {
        console.warn('[API] Firebase session recovery failed:', fbSyncErr);
      }
    }

    // Both failed: unauthenticated session
    removeAuthToken();
    clearApiCache();
    return null;
  })().finally(() => {
    activeRefreshPromise = null;
  });

  return activeRefreshPromise;
}

export async function apiRequest<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;

  let token = getAuthToken();
  if ((!token || isTokenExpired(token)) && !cleanEndpoint.startsWith('/auth/')) {
    token = await refreshAuthToken();
  }

  // If still unauthenticated and calling protected resources, fail gracefully without 401 spam
  if (!token && !cleanEndpoint.startsWith('/auth/')) {
    if (method === 'GET') {
      if (cleanEndpoint.startsWith('/employees') || cleanEndpoint.startsWith('/attendance') || cleanEndpoint.startsWith('/leaves')) {
        return [] as any;
      }
      if (cleanEndpoint.startsWith('/settings')) {
        return {} as any;
      }
    }
    throw new Error('Unauthenticated session');
  }

  const forceFresh = (options.headers as any)?.['X-Bypass-Cache'] === 'true';
  ensureCacheBelongsToCurrentUser(token);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> || {}),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const baseUrl = getBaseUrl();
  const url = `${baseUrl}${cleanEndpoint}`;

  // Purge any legacy client response cache entries and deduplicate concurrent GETs
  if (method !== 'GET') {
    if (cleanEndpoint.startsWith('/attendance')) {
      clearApiCache('/attendance');
    } else if (cleanEndpoint.startsWith('/leaves')) {
      clearApiCache('/leaves');
    } else if (cleanEndpoint.startsWith('/employees')) {
      clearApiCache('/employees');
    } else if (cleanEndpoint.startsWith('/settings')) {
      clearApiCache('/settings');
    } else {
      clearApiCache();
    }
  } else {
    // In-flight request deduplication: collapse simultaneous identical GETs without serving stale data
    if (inFlightRequests.has(url)) {
      return inFlightRequests.get(url) as Promise<T>;
    }
  }

  const fetchPromise = (async () => {
    try {
      let response = await fetch(url, {
        ...options,
        cache: 'no-store',
        headers,
      });

      // 401 Session Handling with Automatic Refresh Token & Firebase Session Recovery
      if (
        response.status === 401 &&
        !url.includes('/auth/refresh') &&
        !url.includes('/auth/login') &&
        !url.includes('/auth/firebase-sync')
      ) {
        const freshToken = await refreshAuthToken();
        if (freshToken) {
          headers['Authorization'] = `Bearer ${freshToken}`;
          response = await fetch(url, {
            ...options,
            cache: 'no-store',
            headers,
          });
        }
      }

      if (!response.ok) {
        const errorText = await response.text();
        let errorMessage = `HTTP Error ${response.status}: ${response.statusText}`;
        try {
          const errJson = JSON.parse(errorText);
          if (errJson.detail) {
            errorMessage = typeof errJson.detail === 'string' ? errJson.detail : JSON.stringify(errJson.detail);
          } else if (errJson.message) {
            errorMessage = errJson.message;
          }
        } catch (e) {
          if (errorText) errorMessage = errorText;
        }
        const err: any = new Error(errorMessage);
        err.status = response.status;
        err.statusCode = response.status;
        throw err;
      }

      if (response.status === 204) return {} as T;

      const data = await response.json();
      return data as T;
    } finally {
      if (method === 'GET') {
        inFlightRequests.delete(url);
      }
    }
  })();

  if (method === 'GET') {
    inFlightRequests.set(url, fetchPromise);
  }

  return fetchPromise;
}

// ── Specific FastAPI Backend Helpers ─────────────────────────────────────

export interface ApiLoginResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  employee_id: string;
  employee_code: string;
  email: string;
  full_name: string;
  role: string;
  executive_tier?: string;
}

export async function loginApi(email: string, pass: string): Promise<ApiLoginResponse> {
  const cleanEndpoint = '/auth/login';
  const url = `${getBaseUrl()}${cleanEndpoint}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim(), password: pass.trim() })
  });

  if (!res.ok) {
    const errorText = await res.text();
    let msg = 'Invalid credentials';
    try {
      const j = JSON.parse(errorText);
      msg = j.detail || j.message || msg;
    } catch {}
    throw new Error(msg);
  }

  const data: ApiLoginResponse = await res.json();
  setAuthToken(data.access_token);
  if (data.refresh_token) {
    setRefreshToken(data.refresh_token);
  }
  return data;
}

export async function syncFirebaseSessionApi(
  email?: string | null,
  uid?: string | null,
  firebaseToken?: string | null,
  password?: string | null
): Promise<any> {
  const cleanEndpoint = API_BASE_URL.endsWith('/api/v1') ? '' : '/api/v1';
  const url = `${API_BASE_URL}${cleanEndpoint}/auth/firebase-sync`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email || null,
      uid: uid || null,
      firebase_token: firebaseToken || null,
      password: password || null
    })
  });
  if (!res.ok) {
    throw new Error('Firebase session sync failed');
  }
  const data = await res.json();
  if (data.access_token) {
    setAuthToken(data.access_token);
    if (data.refresh_token) {
      setRefreshToken(data.refresh_token);
    }
  }
  return data;
}

export async function getCurrentProfileApi(): Promise<any> {
  return apiRequest('/auth/me');
}

export async function changePasswordApi(newPassword: string, oldPassword?: string): Promise<any> {
  const payload: any = { new_password: newPassword };
  if (oldPassword && oldPassword.trim().length > 0) {
    payload.old_password = oldPassword.trim();
  }
  return apiRequest('/auth/change-password', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function getEmployeesApi(limit = 200): Promise<any[]> {
  return apiRequest(`/employees/?limit=${limit}`);
}

export async function getAttendanceRecordsApi(limit = 3500, forceFresh = false): Promise<any[]> {
  return apiRequest(`/attendance/records?limit=${limit}`, forceFresh ? { headers: { 'X-Bypass-Cache': 'true' } } : {});
}

export async function checkInApi(params: {
  employee_code?: string;
  latitude?: number;
  longitude?: number;
  is_wfh?: boolean;
  face_descriptor?: number[];
}): Promise<any> {
  return apiRequest('/attendance/check-in', {
    method: 'POST',
    body: JSON.stringify(params)
  });
}

export async function checkOutApi(params: {
  employee_code?: string;
  latitude?: number;
  longitude?: number;
  check_out_at?: string;
  notes?: string;
}): Promise<any> {
  return apiRequest('/attendance/check-out', {
    method: 'POST',
    body: JSON.stringify(params)
  });
}

export async function correctAttendanceApi(params: {
  record_id?: string;
  employee_id?: string;
  employee_code?: string;
  date?: string;
  check_in_at?: string | null;
  check_out_at?: string | null;
  status?: string;
  working_minutes?: number;
  notes?: string;
  is_wfh?: boolean;
  clear_check_in?: boolean;
  clear_check_out?: boolean;
}): Promise<any> {
  return apiRequest('/attendance/correction', {
    method: 'POST',
    body: JSON.stringify(params)
  });
}

export async function undoCheckoutApi(params: {
  record_id?: string;
  employee_id?: string;
  employee_code?: string;
  date?: string;
  notes?: string;
}): Promise<any> {
  const isRealUuid = Boolean(params.record_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.record_id));
  if (isRealUuid) {
    return apiRequest(`/attendance/records/${params.record_id}/undo-checkout`, {
      method: 'POST',
      body: JSON.stringify({
        clear_check_out: true,
        notes: params.notes
      })
    });
  }
  return apiRequest('/attendance/correction', {
    method: 'POST',
    body: JSON.stringify({
      ...params,
      clear_check_out: true,
      status: 'Present',
      working_minutes: 0
    })
  });
}

export async function deleteAttendanceRecordApi(params: {
  record_id?: string;
  employee_id?: string;
  employee_code?: string;
  date?: string;
}): Promise<any> {
  const isRealUuid = Boolean(params.record_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.record_id));
  if (isRealUuid) {
    return apiRequest(`/attendance/records/${params.record_id}`, {
      method: 'DELETE'
    });
  }
  const query = new URLSearchParams();
  if (params.record_id) query.set('record_id', params.record_id);
  if (params.employee_id) query.set('employee_id', params.employee_id);
  if (params.employee_code) query.set('employee_code', params.employee_code);
  if (params.date) query.set('date', params.date);
  return apiRequest(`/attendance/record?${query.toString()}`, {
    method: 'DELETE'
  });
}

export async function breakActionApi(breakType: string): Promise<any> {
  try {
    return await apiRequest('/attendance/breaks/start', {
      method: 'POST',
      body: JSON.stringify({ break_type: breakType })
    });
  } catch {
    return await apiRequest('/attendance/break', {
      method: 'POST',
      body: JSON.stringify({ break_type: breakType })
    });
  }
}

export async function endBreakApi(): Promise<any> {
  return apiRequest('/attendance/breaks/end', {
    method: 'POST'
  });
}

export async function createEmployeeApi(payload: any): Promise<any> {
  return apiRequest('/employees/', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function updateEmployeeApi(id: string, payload: any): Promise<any> {
  return apiRequest(`/employees/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload)
  });
}

export async function deleteEmployeeApi(id: string): Promise<any> {
  return apiRequest(`/employees/${id}`, {
    method: 'DELETE'
  });
}

export async function uploadPhotoApi(employeeId: string, photoData: string): Promise<any> {
  return apiRequest(`/employees/${employeeId}/photo`, {
    method: 'POST',
    body: JSON.stringify({ photo_data: photoData })
  });
}

export async function enrollFaceApi(employeeId: string, faceDescriptor: number[], force = false): Promise<any> {
  return apiRequest(`/employees/${employeeId}/enroll-face`, {
    method: 'POST',
    body: JSON.stringify({ face_descriptor: faceDescriptor, force })
  });
}

export async function resetFaceApi(employeeId: string): Promise<any> {
  return apiRequest(`/employees/${employeeId}/reset-face`, {
    method: 'POST'
  });
}

export async function getLeavesApi(limit = 500): Promise<any[]> {
  return apiRequest(`/leaves/?limit=${limit}`);
}

export async function applyLeaveApi(payload: {
  type: string;
  start_date: string;
  end_date: string;
  reason: string;
  request_code?: string;
}): Promise<any> {
  return apiRequest('/leaves/', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function reviewLeaveApi(
  leaveId: string, 
  action: 'APPROVED' | 'REJECTED' | 'WAITING_CEO' | 'CEO_APPROVAL_NEEDED', 
  notes?: string
): Promise<any> {
  return apiRequest(`/leaves/${encodeURIComponent(leaveId)}/review`, {
    method: 'PATCH',
    body: JSON.stringify({ action, notes })
  });
}

export async function cancelLeaveApi(leaveId: string): Promise<any> {
  return apiRequest(`/leaves/${encodeURIComponent(leaveId)}/cancel`, {
    method: 'PATCH'
  });
}

export async function getSettingsApi(): Promise<any> {
  return apiRequest('/settings/');
}

export async function updateSettingsApi(payload: any): Promise<any> {
  return apiRequest('/settings/', {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
}

export async function getAuditLogsApi(limit = 500): Promise<any[]> {
  return apiRequest(`/audit/?limit=${limit}`);
}

export async function createAuditLogApi(payload: {
  action: string;
  target?: string;
  details?: string;
  entity_type?: string;
  entity_id?: string;
}): Promise<any> {
  return apiRequest('/audit/', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function verifyFaceApi(
  faceDescriptor: number[], 
  threshold = 0.55,
  employeeId?: string,
  employeeCode?: string
): Promise<any> {
  const body: Record<string, any> = { face_descriptor: faceDescriptor, threshold };
  if (employeeId && employeeId.includes('-') && employeeId.length === 36) {
    body.employee_id = employeeId;
  }
  if (employeeCode) {
    body.employee_code = employeeCode;
  } else if (employeeId && !(employeeId.includes('-') && employeeId.length === 36)) {
    body.employee_code = employeeId;
  }

  try {
    return await apiRequest('/attendance/verify-face', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  } catch {
    return await apiRequest('/employees/verify-face', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  }
}

export async function resetAllFacesApi(): Promise<any> {
  return apiRequest('/employees/reset-all-faces', {
    method: 'POST'
  });
}

export async function resetEmployeeFaceApi(employeeId: string): Promise<any> {
  return apiRequest(`/employees/${employeeId}/reset-face`, {
    method: 'POST'
  });
}
