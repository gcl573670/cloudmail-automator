/**
 * Minimal SMTP client for Microsoft 365 / Outlook SMTP AUTH submission.
 *
 * Used when a provider is configured with `transport: 'smtp'`:
 *   * Microsoft 365 Business / Exchange Online -> smtp.office365.com:587
 *   * Outlook.com personal accounts            -> smtp-mail.outlook.com:587
 * Both require STARTTLS, AUTH LOGIN and enforce the same mailbox limits as
 * the Graph transport (documented in src/microsoft/accountTypes.ts).
 *
 * The protocol engine (`runSmtpSend`) is transport-agnostic: it speaks to a
 * `SmtpSession`, so tests can drive it with a scripted fake server and never
 * open a socket. The real session is created from `cloudflare:sockets`
 * (dynamically imported so test runs never touch it).
 *
 * Microsoft's documented SMTP AUTH behaviours are classified explicitly:
 *   535 / tenant-disabled AUTH  -> permanent auth failure (with guidance)
 *   554 5.2.0 SubmissionQuotaExceeded, 550 5.1.90 -> `quota_exceeded`
 *   550/554 5.7.1 / 5.7.520 / 5.7.232 / 5.7.233   -> `policy_blocked`
 *   432 4.3.2 concurrent connections, 4.2.1 rate    -> `rate_limited`
 * Everything else follows the usual 5xx permanent / 4xx temporary rule.
 */

import { classifyNetworkFailure, type ProviderError } from '../email/providers/types';

export interface SmtpSession {
  /** Reads one CRLF-terminated line (without the CRLF). */
  readLine(): Promise<string>;
  /** Writes raw text (caller includes CRLF where required). */
  write(data: string): Promise<void>;
  /** Upgrades the connection after a successful STARTTLS. */
  startTls(): Promise<void>;
  /** Closes the connection; safe to call more than once. */
  close(): Promise<void>;
}

export type SmtpSessionFactory = () => Promise<SmtpSession>;

export interface SmtpSendOptions {
  host: string;
  port?: number;
  username: string;
  password: string;
  from: string;
  to: string[];
  /** Fully formatted header lines (no trailing CRLF). */
  headers: string[];
  /** Message body (MIME part already assembled by the caller). */
  body: string;
  /** Test seam: an already-open session (banner already received is NOT read). */
  session?: SmtpSession;
  /** Test seam: custom factory (defaults to cloudflare:sockets). */
  sessionFactory?: SmtpSessionFactory;
  heloName?: string;
}

export interface SmtpReply {
  code: number;
  lines: string[];
  text: string;
}

export type SmtpSendOutcome =
  { ok: true; messageId: string | null } | { ok: false; error: ProviderError };

const READ_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Session plumbing
// ---------------------------------------------------------------------------

class LineReader {
  private buffer = '';
  private done = false;
  private readonly decoder = new TextDecoder();

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async readLine(timeoutMs = READ_TIMEOUT_MS): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.buffer.indexOf('\r\n');
      if (index >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 2);
        return line;
      }
      if (this.done) {
        throw new Error('The SMTP server closed the connection.');
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('Timed out waiting for an SMTP response.');
      }
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for an SMTP response.')), remaining),
        ),
      ]);
      if (chunk.done) {
        this.done = true;
        continue;
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }
}

class SocketSmtpSession implements SmtpSession {
  private socket: SocketConnector;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private reader: LineReader;
  private closed = false;

  constructor(socket: SocketConnector) {
    this.socket = socket;
    this.writer = socket.writable.getWriter();
    this.reader = new LineReader(socket.readable.getReader());
  }

  async write(data: string): Promise<void> {
    await this.writer.write(new TextEncoder().encode(data));
  }

  async readLine(): Promise<string> {
    return this.reader.readLine();
  }

  async startTls(): Promise<void> {
    const upgraded = this.socket.startTls();
    this.socket = upgraded;
    this.writer = upgraded.writable.getWriter();
    this.reader = new LineReader(upgraded.readable.getReader());
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.writer.releaseLock();
    } catch {
      /* already released */
    }
    try {
      this.socket.close();
    } catch {
      /* already closed */
    }
  }
}

type SocketConnector = {
  startTls(): SocketConnector;
  writable: WritableStream<Uint8Array>;
  readable: ReadableStream<Uint8Array>;
  close(): void;
};

/**
 * Real session over `cloudflare:sockets` with opportunistic STARTTLS.
 * Imported dynamically: test environments never load the sockets API.
 */
async function createSocketSession(host: string, port: number): Promise<SmtpSession> {
  const { connect } = (await import('cloudflare:sockets')) as {
    connect: (
      address: { hostname: string; port: number },
      options?: { secureTransport?: string },
    ) => SocketConnector;
  };
  const socket = connect({ hostname: host, port }, { secureTransport: 'starttls' });
  return new SocketSmtpSession(socket);
}

// ---------------------------------------------------------------------------
// Protocol engine
// ---------------------------------------------------------------------------

async function readReply(session: SmtpSession): Promise<SmtpReply> {
  const lines: string[] = [];
  for (;;) {
    const line = await session.readLine();
    lines.push(line);
    const text = lines.join('\n');
    if (/^\d{3} /.test(line)) {
      return { code: Number.parseInt(line.slice(0, 3), 10), lines, text };
    }
    if (!/^\d{3}-/.test(line)) {
      const code = Number.parseInt(line.slice(0, 3), 10);
      return { code: Number.isFinite(code) ? code : 0, lines, text };
    }
  }
}

async function send(session: SmtpSession, command: string): Promise<SmtpReply> {
  await session.write(`${command}\r\n`);
  return readReply(session);
}

function base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** RFC 5321 dot-stuffing: lines beginning with '.' get an extra '.'. */
export function dotStuff(body: string): string {
  return body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

/**
 * Classifies an SMTP failure reply into the platform's normalised error
 * codes. `permanent: false` failures are retried with backoff; policy and
 * quota enforcement additionally triggers a Microsoft-wide hold in the
 * dispatcher (never account rotation).
 */
export function classifySmtpReply(reply: SmtpReply, phase: string): ProviderError {
  const text = reply.text.toLowerCase();
  const retryAfterMs = 60_000;

  if (phase === 'auth') {
    if (reply.code === 535 || reply.code === 534) {
      return {
        code: 'auth_failed',
        message:
          `SMTP AUTH was rejected (${reply.lines.at(-1) ?? reply.code}). ` +
          'For Microsoft 365 this usually means SMTP AUTH is disabled for the mailbox or tenant — ' +
          'enable it in the Exchange admin center (Settings > Mail flow > SMTP AUTH) or use the Graph transport.',
        permanent: true,
        status: reply.code,
        providerRaw: reply.text,
      };
    }
    if (reply.code >= 400 && reply.code < 500) {
      return {
        code: 'auth_temporary',
        message: `SMTP AUTH could not complete (${reply.lines.at(-1) ?? reply.code}).`,
        permanent: false,
        retryAfterMs,
        status: reply.code,
        providerRaw: reply.text,
      };
    }
  }

  // Daily submission quota (554 5.2.0 SubmissionQuotaExceeded / 550 5.1.90).
  const isQuota = /submissionquota|5\.2\.0|5\.1\.90|quota exceeded/.test(text);

  // Microsoft policy / anti-spam enforcement (EOP, outbound spam policy,
  // restricted sender). Temporary from our perspective: the mailbox is held
  // for a window, but the recipient itself may be fine via another provider.
  const isPolicy =
    /5\.7\.(1|139|520|232|233|234|52)\b/.test(text) ||
    (!isQuota && /policy|restricted|not authorized to send|spam/i.test(text));

  if (isQuota) {
    return {
      code: 'quota_exceeded',
      message: `The mailbox hit its Microsoft sending quota (${reply.lines.at(-1) ?? reply.code}). It resets on Microsoft's schedule; do not switch accounts to keep sending.`,
      permanent: false,
      retryAfterMs: 15 * 60_000,
      status: reply.code,
      providerRaw: reply.text,
    };
  }

  if (isPolicy) {
    return {
      code: 'policy_blocked',
      message: `Microsoft refused the message under its sending policy (${reply.lines.at(-1) ?? reply.code}).`,
      permanent: false,
      retryAfterMs,
      status: reply.code,
      providerRaw: reply.text,
    };
  }

  // Message-rate and concurrent-connection throttling.
  if (
    reply.code === 432 ||
    reply.code === 450 ||
    /4\.(2\.1|3\.2)/.test(text) ||
    /rate limit|too many/i.test(text)
  ) {
    return {
      code: 'rate_limited',
      message: `Microsoft throttled the submission (${reply.lines.at(-1) ?? reply.code}).`,
      permanent: false,
      retryAfterMs,
      status: reply.code,
      providerRaw: reply.text,
    };
  }

  if (reply.code >= 500) {
    return {
      code: 'rejected',
      message: `The SMTP server rejected the message (${reply.lines.at(-1) ?? reply.code}).`,
      permanent: true,
      status: reply.code,
      providerRaw: reply.text,
    };
  }

  if (reply.code >= 400) {
    return {
      code: 'provider_unavailable',
      message: `The SMTP server deferred the message (${reply.lines.at(-1) ?? reply.code}).`,
      permanent: false,
      retryAfterMs: 30_000,
      status: reply.code,
      providerRaw: reply.text,
    };
  }

  return {
    code: 'unknown',
    message: `Unexpected SMTP reply ${reply.code}.`,
    permanent: false,
    retryAfterMs: 30_000,
    status: reply.code,
    providerRaw: reply.text,
  };
}

function extractMessageId(reply: SmtpReply): string | null {
  const match = reply.text.match(/<([^>]+)>/);
  return match?.[1] ?? null;
}

/**
 * Runs one full SMTP submission: banner -> EHLO -> STARTTLS -> EHLO ->
 * AUTH LOGIN -> MAIL FROM -> RCPT TO -> DATA -> QUIT.
 */
export async function runSmtpSend(options: SmtpSendOptions): Promise<SmtpSendOutcome> {
  const port = options.port ?? 587;
  const helo = options.heloName ?? 'cloudmail-automator';
  let session: SmtpSession;

  try {
    session =
      options.session ??
      (options.sessionFactory
        ? await options.sessionFactory()
        : await createSocketSession(options.host, port));
  } catch (err) {
    return { ok: false, error: classifyNetworkFailure(err, 'microsoft') };
  }

  try {
    const banner = await readReply(session);
    if (banner.code !== 220) {
      return {
        ok: false,
        error: {
          code: 'provider_unavailable',
          message: `Unexpected SMTP banner (${banner.lines.at(-1) ?? banner.code}).`,
          permanent: false,
          retryAfterMs: 30_000,
          status: banner.code,
        },
      };
    }

    let reply = await send(session, `EHLO ${helo}`);
    if (reply.code !== 250) {
      return { ok: false, error: classifySmtpReply(reply, 'ehlo') };
    }

    // Both Microsoft endpoints require STARTTLS before credentials.
    reply = await send(session, 'STARTTLS');
    if (reply.code !== 220) {
      return {
        ok: false,
        error: {
          code: 'provider_unavailable',
          message: `STARTTLS was not accepted (${reply.lines.at(-1) ?? reply.code}); refusing to send credentials in plain text.`,
          permanent: false,
          retryAfterMs: 30_000,
          status: reply.code,
        },
      };
    }
    await session.startTls();

    reply = await send(session, `EHLO ${helo}`);
    if (reply.code !== 250) {
      return { ok: false, error: classifySmtpReply(reply, 'ehlo') };
    }

    reply = await send(session, 'AUTH LOGIN');
    if (reply.code !== 334) {
      return { ok: false, error: classifySmtpReply(reply, 'auth') };
    }
    reply = await send(session, base64(options.username));
    if (reply.code !== 334) {
      return { ok: false, error: classifySmtpReply(reply, 'auth') };
    }
    reply = await send(session, base64(options.password));
    if (reply.code !== 235) {
      return { ok: false, error: classifySmtpReply(reply, 'auth') };
    }

    reply = await send(session, `MAIL FROM:<${options.from}>`);
    if (reply.code !== 250) {
      return { ok: false, error: classifySmtpReply(reply, 'mailfrom') };
    }

    for (const recipient of options.to) {
      reply = await send(session, `RCPT TO:<${recipient}>`);
      if (reply.code !== 250 && reply.code !== 251) {
        return { ok: false, error: classifySmtpReply(reply, 'rcpt') };
      }
    }

    reply = await send(session, 'DATA');
    if (reply.code !== 354) {
      return { ok: false, error: classifySmtpReply(reply, 'data') };
    }

    await session.write(
      `${options.headers.join('\r\n')}\r\n\r\n${dotStuff(options.body)}\r\n.\r\n`,
    );
    reply = await readReply(session);
    if (reply.code !== 250) {
      return { ok: false, error: classifySmtpReply(reply, 'data') };
    }

    try {
      await session.write('QUIT\r\n');
    } catch {
      /* the message is already accepted; a failed goodbye is irrelevant */
    }

    return { ok: true, messageId: extractMessageId(reply) };
  } catch (err) {
    return { ok: false, error: classifyNetworkFailure(err, 'microsoft') };
  } finally {
    try {
      await session.close();
    } catch {
      /* nothing useful to do */
    }
  }
}

/** Runs the AUTH exchange only — used by the health check. */
export async function runSmtpAuthCheck(options: {
  host: string;
  port?: number;
  username: string;
  password: string;
  session?: SmtpSession;
  sessionFactory?: SmtpSessionFactory;
}): Promise<{ ok: boolean; detail: string }> {
  let session: SmtpSession;
  try {
    session =
      options.session ??
      (options.sessionFactory
        ? await options.sessionFactory()
        : await createSocketSession(options.host, options.port ?? 587));
  } catch (err) {
    return { ok: false, detail: classifyNetworkFailure(err, 'microsoft').message };
  }

  try {
    const banner = await readReply(session);
    if (banner.code !== 220) {
      return { ok: false, detail: `Unexpected SMTP banner ${banner.code}.` };
    }
    let reply = await send(session, 'EHLO cloudmail-automator');
    if (reply.code !== 250) return { ok: false, detail: `EHLO failed: ${reply.code}.` };

    reply = await send(session, 'STARTTLS');
    if (reply.code !== 220) return { ok: false, detail: `STARTTLS refused: ${reply.code}.` };
    await session.startTls();

    reply = await send(session, 'EHLO cloudmail-automator');
    if (reply.code !== 250) return { ok: false, detail: `EHLO failed: ${reply.code}.` };

    reply = await send(session, 'AUTH LOGIN');
    if (reply.code !== 334) {
      return { ok: false, detail: classifySmtpReply(reply, 'auth').message };
    }
    reply = await send(session, base64(options.username));
    if (reply.code !== 334) {
      return { ok: false, detail: classifySmtpReply(reply, 'auth').message };
    }
    reply = await send(session, base64(options.password));
    if (reply.code !== 235) {
      return { ok: false, detail: classifySmtpReply(reply, 'auth').message };
    }

    try {
      await session.write('QUIT\r\n');
    } catch {
      /* ignore */
    }
    return { ok: true, detail: `SMTP AUTH accepted for ${options.username}.` };
  } catch (err) {
    return { ok: false, detail: classifyNetworkFailure(err, 'microsoft').message };
  } finally {
    try {
      await session.close();
    } catch {
      /* ignore */
    }
  }
}
