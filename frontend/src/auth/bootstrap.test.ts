// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IPublicClientApplication } from '@azure/msal-browser';
import { startAuth } from './bootstrap.js';

const fake = (redirect: () => Promise<unknown>) =>
  ({ initialize: vi.fn(async () => undefined), handleRedirectPromise: vi.fn(redirect) }) as unknown as IPublicClientApplication;

afterEach(() => vi.restoreAllMocks());

describe('startAuth (Sprint 8.4)', () => {
  it('initializes, then finishes a returning sign-in', async () => {
    const msal = fake(async () => null);
    await startAuth(msal);
    expect(msal.initialize).toHaveBeenCalled();
    expect(msal.handleRedirectPromise).toHaveBeenCalled();
  });

  it('a failed or cancelled sign-in still lets the app render, logging only the error code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const msal = fake(async () => {
      throw Object.assign(new Error('details that might name an account'), { errorCode: 'no_token_request_cache_error' });
    });
    await expect(startAuth(msal)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('Sign-in did not complete:', 'no_token_request_cache_error');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('details');
  });
});
