import { get, post } from './api';
import type {
  ApkImportRequest,
  OnboardingInstallRequest,
  OnboardingJob,
  OnboardingStatus,
} from './types';

export const ONBOARDING_ENDPOINTS = {
  status: '/api/onboarding/status',
  install: '/api/onboarding/install',
  cancel: '/api/onboarding/cancel',
  importApk: '/api/onboarding/import-apk',
} as const;

export function fetchOnboardingStatus(signal?: AbortSignal) {
  return get<OnboardingStatus>(ONBOARDING_ENDPOINTS.status, signal);
}

export function startOnboardingInstall(request: OnboardingInstallRequest) {
  return post<{ job: OnboardingJob; status?: OnboardingStatus }>(ONBOARDING_ENDPOINTS.install, request);
}

export function cancelOnboardingJob(jobId?: string) {
  return post<{ ok: boolean; job?: OnboardingJob }>(ONBOARDING_ENDPOINTS.cancel, jobId ? { jobId } : {});
}

export function importBedrockApk(request: ApkImportRequest) {
  return post<{ ok: boolean; status?: OnboardingStatus; message?: string }>(ONBOARDING_ENDPOINTS.importApk, request);
}
