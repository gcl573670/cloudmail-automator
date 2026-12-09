import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, errorMessage } from '../lib/api';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input } from '../components/Input';
import { Icon } from '../components/Icon';
import type { LoginResult, User } from '../lib/types';

export interface LoginPageProps {
  bootError?: string | null;
  onLoggedIn: (user: User) => void;
}

export default function LoginPage({ bootError, onLoggedIn }: LoginPageProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(bootError ?? null);
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!email.trim() || !password) {
      setError('Enter your email address and password.');
      return;
    }
    setSubmitting(true);
    try {
      const data = await api.post<LoginResult>('/auth/login', {
        email: email.trim(),
        password,
      });
      onLoggedIn(data.user);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'unauthorized') setError(err.message || 'Invalid email or password.');
        else if (err.code === 'rate_limited')
          setError(err.message || 'Too many attempts. Please wait 15 minutes and try again.');
        else setError(errorMessage(err, 'Sign in failed. Please try again.'));
      } else {
        setError(errorMessage(err, 'Sign in failed. Please try again.'));
      }
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <span
            aria-hidden="true"
            className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-blue-600 text-white"
          >
            <Icon name="mail" className="h-6 w-6" />
          </span>
          <h1 className="mt-4 text-xl font-semibold text-slate-900">Sign in to CloudMail</h1>
          <p className="mt-1.5 text-sm text-slate-500">
            Manage contacts, campaigns and sending capacity.
          </p>
        </div>

        <form
          onSubmit={onSubmit}
          noValidate
          className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-sm"
        >
          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
            >
              <Icon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}

          <FormField label="Email address" required>
            <Input
              type="email"
              autoComplete="username"
              autoFocus
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="admin@example.com"
            />
          </FormField>

          <FormField label="Password" required>
            <Input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="Your password"
            />
          </FormField>

          <Button type="submit" loading={submitting} size="lg" className="w-full">
            {submitting ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>

        <p className="mt-4 text-center text-xs text-slate-500">
          Sessions are tied to this browser. Signing out revokes the session on the server.
        </p>
      </div>
    </div>
  );
}
