// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { IPublicClientApplication } from '@azure/msal-browser';

/**
 * Start MSAL and finish any sign-in redirect that is returning to the app.
 *
 * Sprint 8.4: this never rejects. A sign-in that was cancelled, timed out, or left stale state
 * behind makes `handleRedirectPromise()` throw; before this, that left the visitor on a blank page.
 * Now the app still renders, showing the splash page so they can tap Sign in again.
 *
 * PII (D32): only MSAL's error code is logged, never the error message (it can carry account hints).
 */
export async function startAuth(instance: IPublicClientApplication): Promise<void> {
  try {
    await instance.initialize();
    await instance.handleRedirectPromise();
  } catch (err) {
    const code = (err as { errorCode?: unknown } | null)?.errorCode;
    console.warn('Sign-in did not complete:', typeof code === 'string' ? code : 'unknown');
  }
}
