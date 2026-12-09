import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, errorMessage } from '../lib/api';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input } from '../components/Input';
import { Icon } from '../components/Icon';
import { Spinner } from '../components/Spinner';
import type { SetupResult, User } from '../lib/types';

interface StrengthResult {
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  hints: string[];
}

export function passwordStrength(password: string): StrengthResult {
  const hints: string[] = [];
  let score = 0;

  if (password.length >= 12) score += 1;
  else hints.push('Use at least 12 characters');

  if (/[a-zA-Z]/.test(password)) score += 1;
  else hints.push('Add at least one letter');

  if (/\d/.test(password)) score += 1;
  else hints.push('Add at least one number');

  if (password.length >= 16 && /[^a-zA-Z0-9]/.test(password)) score += 1;
  else if (password.length >= 16) hints.push('A symbol makes it even stronger');
  else hints.push('Longer passwords (16+) are harder to crack');

  const labels = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'] as const;
  const clamped = Math.min(Math.max(score, 0), 4) as 0 | 1 | 2 | 3 | 4;
  return { score: clamped, label: labels[clamped], hints };
}

const STRENGTH_COLORS = [
  'bg-red-500',
  'bg-red-500',
  'bg-amber-500',
  'bg-blue-500',
  'bg-emerald-500',
];

export interface SetupPageProps {
  onComplete: (user: User) => void;
}

export default function SetupPage({ onComplete }: SetupPageProps) {
  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  const strength = useMemo(() => passwordStrength(password), [password]);

  const validate = (): Record<string, string> => {
    const errors: Record<string, string> = {};
    if (!token.trim()) errors.token = 'The setup token is required.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      errors.email = 'Enter a valid email address.';
    if (password.length < 12) errors.password = 'Password must be at least 12 characters.';
    else if (!/[a-zA-Z]/.test(password) || !/\d/.test(password))
      errors.password = 'Password must contain at least one letter and one digit.';
    if (confirm !== password) errors.confirm = 'Passwords do not match.';
    return errors;
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const errors = validate();
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setSubmitting(true);
    try {
      const data = await api.post<SetupResult>('/setup', {
        token: token.trim(),
        email: email.trim(),
        password,
      });
      onComplete(data.user);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'unauthorized') {
        setError('That setup token is not valid. Check the SETUP_ADMIN_TOKEN value.');
      } else if (err instanceof ApiError && err.code === 'conflict') {
        setError('This server is already set up. Sign in instead.');
      } else {
        setError(errorMessage(err, 'Setup failed. Please try again.'));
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
          <h1 className="mt-4 text-xl font-semibold text-slate-900">Welcome to CloudMail</h1>
          <p className="mt-1.5 text-sm text-slate-500">
            Create the administrator account to finish setting up your account.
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

          <FormField
            label="Setup token"
            hint="The SETUP_ADMIN_TOKEN value from your Worker configuration."
            error={fieldErrors.token}
            required
          >
            <Input
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="••••••••••••"
            />
          </FormField>

          <FormField label="Admin email" error={fieldErrors.email} required>
            <Input
              type="email"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="admin@example.com"
            />
          </FormField>

          <FormField
            label="Password"
            error={fieldErrors.password}
            required
            hint={
              password
                ? undefined
                : 'Minimum 12 characters, with at least one letter and one digit.'
            }
          >
            <Input
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="At least 12 characters"
            />
          </FormField>

          {password ? (
            <div aria-live="polite">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-600">
                  Password strength: {strength.label}
                </span>
              </div>
              <div className="mt-1.5 flex gap-1" aria-hidden="true">
                {[0, 1, 2, 3].map((step) => (
                  <span
                    key={step}
                    className={`h-1.5 flex-1 rounded-full transition ${
                      step < strength.score ? STRENGTH_COLORS[strength.score] : 'bg-slate-200'
                    }`}
                  />
                ))}
              </div>
              <ul className="mt-2 space-y-0.5 text-xs text-slate-500">
                {strength.hints.map((hint) => (
                  <li key={hint} className="flex items-center gap-1.5">
                    <span aria-hidden="true" className="h-1 w-1 rounded-full bg-slate-400" />
                    {hint}
                  </li>
                ))}
                {strength.hints.length === 0 ? (
                  <li className="flex items-center gap-1.5 text-emerald-600">
                    <Icon name="check" className="h-3.5 w-3.5" />
                    Great — this password meets all requirements.
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}

          <FormField label="Confirm password" error={fieldErrors.confirm} required>
            <Input
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              placeholder="Repeat the password"
            />
          </FormField>

          <Button type="submit" loading={submitting} size="lg" className="w-full">
            {submitting ? 'Creating account…' : 'Create admin account'}
          </Button>
        </form>

        <p className="mt-4 text-center text-xs text-slate-500">
          {submitting ? (
            <Spinner size={13} label="Working" />
          ) : (
            'Your password is stored securely by the server.'
          )}
        </p>
      </div>
    </div>
  );
}
