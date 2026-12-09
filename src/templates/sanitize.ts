/**
 * Email HTML sanitiser.
 *
 * The Workers runtime has no DOM, so this is a targeted, regex-driven cleaner
 * rather than a full HTML parser. It is applied to *stored* template HTML on
 * every write and to rendered output before it is returned by preview
 * endpoints. Contact-supplied values are HTML-escaped by the renderer, which
 * is the primary XSS defence; this layer removes active content that has no
 * legitimate use in a marketing email.
 *
 * Denylist (anything not listed stays, because email HTML needs a lot of
 * presentational markup): script/style/iframe/object/embed/form tags, inline
 * event handlers, and `javascript:` / `data:text/html` URLs.
 */
const DANGEROUS_ELEMENTS = [
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'meta',
  'link',
  'base',
  'template',
];

const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;
const ATTRIBUTE_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("[^"]*"|'[^']*'|[^\s"'`=<>]+)/g;
const BLOCKED_URL_SCHEMES = /^(javascript|vbscript|data)\s*:/i;

export interface SanitizeResult {
  html: string;
  removed: string[];
}

export function sanitizeEmailHtml(input: string): SanitizeResult {
  const removed: string[] = [];
  let html = input;

  // 1. Drop content of elements that can execute or load active content.
  for (const tag of DANGEROUS_ELEMENTS) {
    const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
    const selfClosing = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi');
    const before = html;
    html = html.replace(paired, () => {
      removed.push(`<${tag}>…</${tag}>`);
      return '';
    });
    html = html.replace(selfClosing, () => {
      removed.push(`<${tag}>`);
      return '';
    });
    if (html !== before && !removed.includes(`<${tag}>…</${tag}>`)) {
      // already recorded above
    }
  }

  // 2. Rewrite tags: drop blocked elements entirely, strip event handlers and
  //    dangerous URL schemes from the attributes that survive.
  html = html.replace(TAG_RE, (match, rawName: string, rawAttrs: string) => {
    const name = rawName.toLowerCase();
    if (DANGEROUS_ELEMENTS.includes(name)) {
      if (!removed.includes(`<${name}>`)) {
        removed.push(`<${name}>`);
      }
      return '';
    }
    if (!rawAttrs) {
      return match;
    }

    const kept: string[] = [];
    const attrRe = new RegExp(ATTRIBUTE_RE.source, 'gi');
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(rawAttrs)) !== null) {
      const attrName = m[1]!;
      const attrValue = m[2]!;
      if (/^on/i.test(attrName)) {
        removed.push(`attribute ${attrName}`);
        continue;
      }
      if (
        (attrName === 'href' || attrName === 'src' || attrName === 'xlink:href') &&
        BLOCKED_URL_SCHEMES.test(stripQuotes(attrValue))
      ) {
        removed.push(`url ${attrName}`);
        continue;
      }
      kept.push(`${attrName}=${attrValue}`);
    }
    const close = match.endsWith('/>') ? ' />' : '>';
    return `<${rawName}${kept.length ? ` ${kept.join(' ')}` : ''}${close}`;
  });

  // 3. Remove any leftover `<script`/`<style` openings that survived nesting.
  html = html.replace(/<\/?(?:script|style)\b[^>]*>/gi, '');

  return { html, removed: [...new Set(removed)] };
}

function stripQuotes(value: string): string {
  return value.replace(/^["']|["']$/g, '').trim();
}

/** Escapes a plain-text value for safe interpolation into HTML. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escapes a value for safe interpolation into an HTML attribute. */
export function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/`/g, '&#96;');
}
