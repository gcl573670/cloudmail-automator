import { escapeHtml } from './sanitize';

/** Variables every marketing email can rely on. */
export const BUILTIN_VARIABLES = [
  'first_name',
  'last_name',
  'email',
  'company',
  'unsubscribe_url',
  'list_name',
  'campaign_name',
] as const;

const VARIABLE_RE = /\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}/g;

export interface RenderData {
  [key: string]: unknown;
}

export interface RenderResult {
  output: string;
  used: string[];
  missing: string[];
}

function lookup(data: RenderData, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = data;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function stringify(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

/**
 * Substitutes `{{variable}}` placeholders.
 *
 * `escape` must be `true` for HTML fragments and attributes; it must be `false`
 * for subject lines and plain-text bodies (where `&amp;` would be wrong).
 * Missing variables render as an empty string and are reported so callers can
 * warn before a campaign is activated.
 */
export function renderTemplate(
  template: string,
  data: RenderData,
  options: { escape?: boolean } = {},
): RenderResult {
  const escape = options.escape ?? false;
  const used: string[] = [];
  const missing: string[] = [];

  const output = template.replace(VARIABLE_RE, (_match, name: string) => {
    if (!used.includes(name)) {
      used.push(name);
    }
    const value = lookup(data, name);
    if (value === undefined || value === null || value === '') {
      if (!missing.includes(name)) {
        missing.push(name);
      }
      return '';
    }
    const text = stringify(value);
    return escape ? escapeHtml(text) : text;
  });

  return { output, used, missing };
}

/** Extracts the distinct variable names used by a template. */
export function extractVariables(template: string): string[] {
  const found = new Set<string>();
  let m: RegExpExecArray | null;
  const re = new RegExp(VARIABLE_RE.source, 'g');
  while ((m = re.exec(template)) !== null) {
    if (m[1]) {
      found.add(m[1]);
    }
  }
  return [...found];
}

/**
 * Builds the HTML comment block that marks the end of the tracked content and
 * appends an unsubscribe footer when the template does not provide one.
 */
export function ensureUnsubscribeFooter(
  html: string,
  unsubscribeUrl: string,
  enabled = true,
): string {
  if (!enabled) {
    return html;
  }
  if (html.includes('{{unsubscribe_url}}')) {
    return html;
  }
  const footer = `<div style="max-width:600px;margin:24px auto 0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#6b7280;text-align:center;">
  You received this email because you subscribed to our list.<br />
  <a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280;text-decoration:underline;">Unsubscribe</a>
</div>`;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${footer}</body>`);
  }
  return `${html}${footer}`;
}

/** Converts an HTML fragment to a reasonable plain-text alternative. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Renders subject + html + text in one call. */
export function renderEmail(
  input: { subject: string; html: string; text?: string },
  data: RenderData,
): { subject: string; html: string; text: string; missing: string[] } {
  const subject = renderTemplate(input.subject, data, { escape: false });
  const html = renderTemplate(input.html, data, { escape: true });
  const textSource = input.text && input.text.trim().length > 0 ? input.text : '';
  const text = textSource
    ? renderTemplate(textSource, data, { escape: false })
    : { output: htmlToText(html.output), missing: [] as string[] };

  const missing = [...new Set([...subject.missing, ...html.missing, ...text.missing])];
  return { subject: subject.output, html: html.output, text: text.output, missing };
}
