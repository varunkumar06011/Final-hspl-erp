import axios from 'axios';
import { useNetworkStore } from '../stores/networkStore';
import { useAuthStore } from '../stores/authStore';
import { API_BASE_URL } from './appConfig';
import { clearPersistedProjectData } from '../utils/sessionCleanup';

const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30_000,
  headers: {
    'Content-Type': 'application/json',
  },
});

api.interceptors.request.use(
  (config) => {
    // localStorage can throw on iOS standalone WebKit (blocked storage) —
    // proceed without a token rather than crashing the request.
    let token: string | null = null;
    try {
      token = localStorage.getItem('firebaseToken');
    } catch { /* storage unavailable */ }
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

api.interceptors.response.use(
  (response) => {
    // Unified data sync: a successful save refreshes every screen showing related data.
    const method = (response.config?.method ?? 'get').toLowerCase();
    if (method !== 'get' && method !== 'head' && response.config?.url) {
      window.dispatchEvent(new CustomEvent('app:api-write', { detail: response.config.url }));
    }
    // The server saved the upload but found a possible duplicate: tell the user (never blocks).
    const warnings = (response.data as { duplicateWarning?: { message: string }[] } | undefined)?.duplicateWarning;
    if (Array.isArray(warnings) && warnings.length > 0) {
      window.dispatchEvent(new CustomEvent('duplicate-warning', { detail: warnings.map((w) => w.message) }));
    }
    return response;
  },
  (error) => {
    // A 401 with a stored token means the token is expired/invalid — every
    // request will keep failing, so staying "logged in" just hangs the app on
    // dead data. Clear it and send the user to login once.
    if (error.response?.status === 401) {
      try {
        if (localStorage.getItem('firebaseToken')) {
          localStorage.removeItem('firebaseToken');
          localStorage.removeItem('user');
          clearPersistedProjectData();
          if (window.location.pathname !== '/login') {
            window.location.href = '/login';
          }
        }
      } catch { /* storage unavailable — ProtectedRoute handles it */ }
    }

    // TERMS_NOT_ACCEPTED (403) means the session predates legal consent —
    // the backend rejects every call, so log out locally and let
    // ProtectedRoute bounce the user to /login to re-accept.
    if (error.response?.data?.code === 'TERMS_NOT_ACCEPTED') {
      useAuthStore.getState().logout();
    }

    if (error.code === 'ECONNABORTED') {
      error.message = 'Request timed out. Please try again.';
    } else if (!error.response) {
      error.message = 'Network error. Please check your connection.';
      useNetworkStore.getState().setApiNetworkError(true);
    }

    return Promise.reject(error);
  }
);

/** Budget numbers the PO approve endpoint returns when approving would go over a budget head. */
export interface BudgetOverrun {
  budgetHead: string;
  allocated: number;
  committed: number;
  afterApproval: number;
}

/** The over-budget details of a refused PO approval, or null for any other error. */
export function budgetOverrunOf(err: unknown): BudgetOverrun | null {
  if (axios.isAxiosError(err) && err.response?.data?.code === 'BUDGET_OVERRUN') {
    return (err.response.data.budget ?? null) as BudgetOverrun | null;
  }
  return null;
}

export function extractErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data;
    if (data?.details && Array.isArray(data.details) && data.details.length > 0) {
      const detail = data.details[0];
      const field = detail.path ? `[${detail.path}] ` : '';
      return `${data.error}: ${field}${detail.message}`;
    }
    return data?.error ?? err.message ?? 'Request failed';
  }
  if (err instanceof Error) return err.message;
  return 'An unexpected error occurred';
}

export default api;
