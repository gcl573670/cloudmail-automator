/**
 * SQL utilities.
 *
 * Cloudflare's *local* D1 implementation (Miniflare) splits statements on
 * newlines and fails with "incomplete input" for any statement that spans
 * several lines, even though remote D1 handles it correctly. To keep local
 * development, CI and production behaving identically, every multi-statement
 * script goes through `splitSqlStatements()` and is executed one statement at
 * a time with `prepare()`.
 *
 * Constraint for SQL files in `migrations/`: no `CREATE TRIGGER` bodies, since
 * trigger bodies contain semicolons that this splitter does not model.
 */
export function splitSqlStatements(script: string): string[] {
  const statements: string[] = [];
  let current = '';
  let depth = 0;
  let i = 0;
  const len = script.length;

  while (i < len) {
    const ch = script[i]!;
    const next = script[i + 1];

    // Line comment: consume up to (but excluding) the newline.
    if (ch === '-' && next === '-') {
      while (i < len && script[i] !== '\n') {
        current += script[i];
        i += 1;
      }
      continue;
    }

    // Block comment.
    if (ch === '/' && next === '*') {
      current += '/*';
      i += 2;
      while (i < len && !(script[i] === '*' && script[i + 1] === '/')) {
        current += script[i];
        i += 1;
      }
      if (i < len) {
        current += '*/';
        i += 2;
      }
      continue;
    }

    // Single or double quoted literal (with '' / "" escapes).
    if (ch === "'" || ch === '"') {
      const quote = ch;
      current += ch;
      i += 1;
      while (i < len) {
        if (script[i] === quote) {
          if (script[i + 1] === quote) {
            current += quote + quote;
            i += 2;
            continue;
          }
          current += quote;
          i += 1;
          break;
        }
        current += script[i];
        i += 1;
      }
      continue;
    }

    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    }

    if (ch === ';' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }

  return statements;
}

/** Removes leading/trailing whitespace and trailing semicolons. */
export function normalizeSql(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '');
}
