import { extractVariables } from './renderer';
import { BUILTIN_VARIABLES } from './renderer';
import { sanitizeEmailHtml } from './sanitize';

export type TemplateIssueCode =
  | 'empty_html'
  | 'empty_subject'
  | 'unbalanced_tags'
  | 'missing_unsubscribe_link'
  | 'unknown_variable'
  | 'oversized'
  | 'missing_alt_text'
  | 'missing_preheader'
  | 'missing_text_version'
  | 'table_layout_recommended';

export interface TemplateIssue {
  code: TemplateIssueCode;
  message: string;
  location: 'subject' | 'html' | 'text' | 'template';
}

export interface TemplateValidation {
  valid: boolean;
  errors: TemplateIssue[];
  warnings: TemplateIssue[];
  variables: string[];
  removedBySanitizer: string[];
}

const MAX_HTML_BYTES = 100 * 1024;

/** Elements whose opening tag must be closed for the document to be well formed. */
const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const KNOWN_VARIABLES = new Set<string>([
  ...BUILTIN_VARIABLES,
  'unsubscribe',
  'preferences_url',
  'postal_address',
]);

/**
 * Validates a template before a campaign can be activated.
 *
 * Errors block activation; warnings do not.
 */
export function validateTemplate(input: {
  subject?: string;
  html: string;
  text?: string;
  /** Extra variables the caller guarantees (e.g. custom field names). */
  knownVariables?: string[];
}): TemplateValidation {
  const errors: TemplateIssue[] = [];
  const warnings: TemplateIssue[] = [];
  const html = input.html ?? '';
  const subject = input.subject ?? '';

  const byteLength = new TextEncoder().encode(html).length;
  if (html.trim().length === 0) {
    errors.push({
      code: 'empty_html',
      message: 'The template has no HTML content.',
      location: 'html',
    });
  }
  if (byteLength > MAX_HTML_BYTES) {
    errors.push({
      code: 'oversized',
      message: `The HTML is ${Math.round(byteLength / 1024)} KB; the maximum is 100 KB.`,
      location: 'html',
    });
  }
  if (subject.trim().length === 0) {
    errors.push({
      code: 'empty_subject',
      message: 'The campaign subject line is empty.',
      location: 'subject',
    });
  }

  // --- tag balance ---------------------------------------------------------
  const balance = checkTagBalance(html);
  if (!balance.ok) {
    errors.push({
      code: 'unbalanced_tags',
      message: `Unbalanced HTML tags: ${balance.detail}`,
      location: 'html',
    });
  }

  // --- unsubscribe ---------------------------------------------------------
  const hasUnsubscribeVariable = /\{\{\s*unsubscribe_url\s*\}\}/.test(html);
  const hasUnsubscribeLink = /unsubscribe/i.test(html) || /list-unsubscribe/i.test(html);
  if (!hasUnsubscribeVariable && !hasUnsubscribeLink) {
    errors.push({
      code: 'missing_unsubscribe_link',
      message:
        'Marketing templates must include an unsubscribe link. Add {{unsubscribe_url}} (an unsubscribe footer is appended automatically if it is missing).',
      location: 'html',
    });
  }

  // --- variables -----------------------------------------------------------
  const used = extractVariables(`${subject}\n${html}\n${input.text ?? ''}`);
  const known = new Set<string>([...KNOWN_VARIABLES, ...(input.knownVariables ?? [])]);
  const unknown = used.filter((v) => !known.has(v));
  for (const name of unknown) {
    warnings.push({
      code: 'unknown_variable',
      message: `Variable {{${name}}} is not a built-in variable and was not declared; it will render empty.`,
      location: 'template',
    });
  }

  // --- images without alt text --------------------------------------------
  const imgWithoutAlt = (html.match(/<img\b[^>]*>/gi) ?? []).filter(
    (tag) => !/\balt\s*=/i.test(tag),
  );
  if (imgWithoutAlt.length > 0) {
    warnings.push({
      code: 'missing_alt_text',
      message: `${imgWithoutAlt.length} image(s) have no alt attribute (accessibility and image-blocking clients).`,
      location: 'html',
    });
  }

  // --- deliverability warnings --------------------------------------------
  if (!input.text || input.text.trim().length === 0) {
    warnings.push({
      code: 'missing_text_version',
      message:
        'No plain-text alternative. Spam filters and text-only clients will see an empty message.',
      location: 'text',
    });
  }
  if (html && !/preheader/i.test(html) && !/display:\s*none/i.test(html)) {
    warnings.push({
      code: 'missing_preheader',
      message: 'No hidden preheader text; inbox clients will preview the first sentence instead.',
      location: 'html',
    });
  }
  if (html && !/<table\b/i.test(html) && html.includes('<div')) {
    warnings.push({
      code: 'table_layout_recommended',
      message:
        'Consider a table-based layout; several desktop and mobile clients render <div> layouts inconsistently.',
      location: 'html',
    });
  }

  const sanitizer = sanitizeEmailHtml(html);

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    variables: used,
    removedBySanitizer: sanitizer.removed,
  };
}

/** Best-effort well-formedness check for the tags we care about. */
export function checkTagBalance(html: string): { ok: boolean; detail: string } {
  const stack: string[] = [];
  const re = /<\/?([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let m: RegExpExecArray | null;
  const problems: string[] = [];

  while ((m = re.exec(html)) !== null) {
    const raw = m[0];
    const name = m[1]!.toLowerCase();
    const isClosing = raw.startsWith('</');
    const selfClosing = raw.endsWith('/>') || VOID_ELEMENTS.has(name);

    if (isClosing) {
      if (stack.length === 0) {
        problems.push(`unexpected </${name}>`);
        continue;
      }
      const top = stack.pop()!;
      if (top !== name) {
        problems.push(`expected </${top}> but found </${name}>`);
      }
      continue;
    }
    if (selfClosing) {
      continue;
    }
    stack.push(name);
  }

  if (stack.length > 0) {
    problems.push(`unclosed <${stack.join('>, <')}>`);
  }

  return { ok: problems.length === 0, detail: problems.slice(0, 3).join('; ') };
}
