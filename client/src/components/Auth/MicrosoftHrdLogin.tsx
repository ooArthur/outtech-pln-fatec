import React, { useMemo, useState } from 'react';
import type { TStartupConfig } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

type TProvider = NonNullable<TStartupConfig['openidProviders']>[number];

function matchProvider(email: string, providers: TProvider[]): TProvider | null {
  const domain = email.split('@')[1]?.trim().toLowerCase();
  if (!domain) {
    return null;
  }
  const byDomain = providers.find((p) => (p.emailDomains ?? []).includes(domain));
  if (byDomain) {
    return byDomain;
  }
  return providers.find((p) => p.isDefault) ?? providers[0] ?? null;
}

/**
 * Home Realm Discovery: single "Continue with Microsoft" button that asks for
 * the user's e-mail and routes to the OpenID provider whose emailDomains match
 * the address domain (falling back to the default provider).
 */
export default function MicrosoftHrdLogin({ startupConfig }: { startupConfig: TStartupConfig }) {
  const localize = useLocalize();
  const [askEmail, setAskEmail] = useState(false);
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const providers = useMemo(
    () => startupConfig.openidProviders ?? [],
    [startupConfig.openidProviders],
  );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError(localize('com_auth_email_pattern'));
      return;
    }
    const provider = matchProvider(email, providers);
    if (!provider) {
      setError(localize('com_auth_error_login'));
      return;
    }
    window.location.href = `${startupConfig.serverDomain}/oauth/openid/${provider.id}?login_hint=${encodeURIComponent(email)}`;
  };

  if (!askEmail) {
    return (
      <div className="mt-2">
        <button
          type="button"
          data-testid="microsoft-hrd"
          onClick={() => setAskEmail(true)}
          className="flex w-full items-center justify-center gap-x-3 rounded-2xl border border-gray-200 bg-white px-5 py-3 text-gray-900 transition-colors duration-200 hover:bg-gray-50"
        >
          <img src="/microsoft.svg" alt="" className="h-5 w-5" />
          <p>{localize('com_auth_microsoft_hrd_button')}</p>
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="mt-2" aria-label="Microsoft login">
      <input
        type="email"
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        value={email}
        onChange={(e) => {
          setEmail(e.target.value);
          setError(null);
        }}
        aria-label={localize('com_auth_email_address')}
        placeholder={localize('com_auth_microsoft_hrd_placeholder')}
        className="w-full rounded-2xl border border-gray-200 bg-white px-3.5 py-3 text-gray-900 focus:border-[var(--brand-primary,#0088c2)] focus:outline-none"
      />
      {error != null && (
        <span role="alert" className="mt-1 block text-sm text-red-600">
          {error}
        </span>
      )}
      <button
        type="submit"
        data-testid="microsoft-hrd-continue"
        className="mt-3 flex w-full items-center justify-center gap-x-3 rounded-2xl px-5 py-3 font-medium"
        style={{
          background: 'var(--brand-primary, #0088c2)',
          color: 'var(--brand-primary-fg, #fff)',
        }}
      >
        <img src="/microsoft.svg" alt="" className="h-5 w-5" />
        {localize('com_auth_continue')}
      </button>
    </form>
  );
}
