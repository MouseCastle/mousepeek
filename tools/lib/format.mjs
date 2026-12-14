import { BODY_LINES } from './constants.mjs';
import { disposeAst } from '../_ast.mjs';

export class MousepeekCliError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.name = 'MousepeekCliError';
    this.code = code;
  }
}

let customDieHandler = null;
export function setDieHandler(fn) {
  customDieHandler = typeof fn === 'function' ? fn : null;
}

export function die(msg, code = 2) {
  if (customDieHandler) {
    customDieHandler(msg, code);
    return;
  }
  console.error(msg);
  disposeAst();
  process.exit(code);
}

/**
 * Unified character-budget line slicer used across skeleton, body, and peek sections.
 */
export function sliceByCharBudget(lines, charBudget, { minItems = 0, initialChars = 0 } = {}) {
  const kept = [];
  let used = initialChars;
  let cutIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const cost = lines[i].length + 1;
    if (used + cost > charBudget && kept.length >= minItems) {
      cutIndex = i;
      break;
    }
    kept.push(lines[i]);
    used += cost;
  }
  return { kept, cutIndex, hidden: cutIndex === -1 ? 0 : lines.length - kept.length, used };
}

export function formatBodyLines(firstLine, lines, rel, maxLines = BODY_LINES) {
  const cap = Math.max(1, maxLines);
  const out = [];
  const shown = lines.slice(0, cap);
  for (let i = 0; i < shown.length; i++) {
    out.push(`${String(firstLine + i).padStart(5)}  ${shown[i]}`);
  }
  if (lines.length > cap) {
    const nextStart = firstLine + cap;
    const nextEnd = firstLine + lines.length - 1;
    out.push(`  ... ${lines.length - cap} more lines. Continue with: body ${rel}:${nextStart}-${nextEnd}`);
  }
  return out;
}

export function emitBudgetedBody(firstLine, lines, rel, charBudget, maxLines = BODY_LINES) {
  const formatted = formatBodyLines(firstLine, lines, rel, maxLines);
  const { kept, cutIndex } = sliceByCharBudget(formatted, charBudget, { minItems: 6 });
  if (cutIndex !== -1) {
    const nextLineNo = firstLine + cutIndex;
    const endLineNo = firstLine + lines.length - 1;
    kept.push(`  ... (truncated for output budget; continue with: body ${rel}:${nextLineNo}-${endLineNo})`);
  }
  return kept;
}

export function formatSymbolRow(sym, { includeBases = true } = {}) {
  const span = sym.end_line > sym.line ? `${sym.line}-${sym.end_line}` : String(sym.line);
  const bases = includeBases && Array.isArray(sym.bases) && sym.bases.length ? ` : ${sym.bases.join(', ')}` : '';
  const note = sym.doc ? `  — ${sym.doc}` : '';
  return `  ${span.padStart(11)}  ${sym.kind.padEnd(9)} ${sym.qualname}${bases}${note}`;
}

export function formatUncertaintyLine(uncertainty, hintTarget = '') {
  if (!uncertainty) return '';
  const parts = [];
  if (uncertainty.errors > 0 || uncertainty.hasError) {
    parts.push(`AST ERROR ${Math.max(1, uncertainty.errors)}`);
  }
  if (uncertainty.macros > 0) {
    parts.push(`macros ${uncertainty.macros}`);
  }
  if (!parts.length) return '';
  const hint = hintTarget ? ` -> cross-check with \`refs ${hintTarget}\`` : ' -> cross-check with `refs`';
  return `# uncertainty: ${parts.join(' / ')} detected${hint}`;
}
