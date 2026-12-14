/**
 * Generic C/C++ declaration attribute-macro masker (1:1 line/char offsets)
 * and language-specific Tree-sitter AST node extraction helpers.
 */

const KEEP_CPP_UPPER = new Set([
  'NULL', 'TRUE', 'FALSE', 'EOF', 'NAN', 'INF',
  'FILE', 'LINE', 'DATE', 'TIME', 'SIZE_MAX', 'INT_MAX', 'UINT_MAX'
]);

function isUpperMacro(tok) {
  return !KEEP_CPP_UPPER.has(tok) && /^[A-Z][A-Z0-9_]{2,}$/.test(tok) && tok.includes('_');
}

export function maskCppMacros(text) {
  const blank = s => ' '.repeat(s.length);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!/[A-Z]{2}_/.test(line)) continue;
    if (/^\s*#/.test(line)) continue;

    // 1. class/struct/union/enum [class] EXPORT_MACRO Name [FINAL_MACRO] [:|{]
    line = line.replace(
      /\b(class|struct|union|enum(?:\s+class)?)\s+([A-Z][A-Z0-9_]{2,}(?:\s+[A-Z][A-Z0-9_]{2,})*)\s+(?=[A-Za-z_])/g,
      (_m, kw, macs) => `${kw} ${macs.split(/(\s+)/).map(p => (isUpperMacro(p) ? blank(p) : p)).join('')} `
    );
    line = line.replace(
      /(\b(?:class|struct|union)\s+[A-Za-z_][A-Za-z0-9_<>:]*\s+)([A-Z][A-Z0-9_]{2,})(?=\s*(?::|\{|$|\/))/g,
      (m, pre, tok) => (isUpperMacro(tok) ? pre + blank(tok) : m)
    );

    // 2. Leading ALL_CAPS_MACRO(s) before member/function declaration
    line = line.replace(
      /^(\s*)((?:[A-Z][A-Z0-9_]{2,}\s+)+)(?=(?:virtual|static|inline|explicit|constexpr|consteval|friend|extern|template|typename|const|volatile|unsigned|signed|void|bool|char|short|int|long|float|double|auto|size_t|[A-Za-z_][A-Za-z0-9_<>:]*\s+[*&]*\s*[A-Za-z_~]))/g,
      (_m, indent, macs) => indent + macs.replace(/[A-Z][A-Z0-9_]{2,}/g, tok => (isUpperMacro(tok) ? blank(tok) : tok))
    );

    // 3. Standalone attribute macro on its own line (e.g. MY_EXPORT / Q_OBJECT)
    line = line.replace(
      /^(\s*)([A-Z][A-Z0-9_]{2,})(\s*)$/,
      (m, a, tok, c) => (isUpperMacro(tok) ? a + blank(tok) + c : m)
    );

    // 4. Trailing qualifier macro after `)` / `const` / `noexcept`
    line = line.replace(
      /(\)(?:\s*(?:const|volatile|noexcept|&|&&))*\s+)([A-Z][A-Z0-9_]{2,}(?:\s+[A-Z][A-Z0-9_]{2,})*)(?=\s*(?:;|{|\=|:|$|\/))/g,
      (_m, pre, macs) => pre + macs.replace(/[A-Z][A-Z0-9_]{2,}/g, tok => (isUpperMacro(tok) ? blank(tok) : tok))
    );

    // 5. Parameter annotation macros: `(MY_OUT int& x, MY_IN_OUT Buf& b)`
    line = line.replace(
      /([(,]\s*)([A-Z][A-Z0-9_]{2,})(\s+)(?=(?:const\s+|volatile\s+|struct\s+|enum\s+)?[A-Za-z_][A-Za-z0-9_:<>]*[\s*&]+[A-Za-z_])/g,
      (m, pre, tok, sp) => (isUpperMacro(tok) ? pre + blank(tok) + sp : m)
    );

    // 6. Calling-convention/export macro between return type and function name
    line = line.replace(
      /(\b(?:void|int|bool|char|float|double|size_t|[A-Za-z_][A-Za-z0-9_:<>]*)[*&\s]+)([A-Z][A-Z0-9_]{2,})(\s+[A-Za-z_~][A-Za-z0-9_:]*\s*\()/g,
      (m, pre, tok, post) => (isUpperMacro(tok) ? pre + blank(tok) + post : m)
    );

    // 7. Leading attribute-macro with parenthesized arg: `MY_WRAP_AS(alias) int foo(`
    line = line.replace(
      /^(\s*)([A-Z][A-Z0-9_]{2,}\([^()]*\))(\s+)(?=[A-Za-z_~])/g,
      (m, indent, mac, sp) => (isUpperMacro(mac.split('(')[0]) ? indent + blank(mac) + sp : m)
    );

    lines[i] = line;
  }
  return lines.join('\n');
}

export function extractCppDeclName(node) {
  if (!node) return '';
  const t = node.type;
  if (
    t === 'identifier' ||
    t === 'field_identifier' ||
    t === 'type_identifier' ||
    t === 'destructor_name' ||
    t === 'operator_name'
  ) {
    return node.text;
  }
  if (t === 'qualified_identifier') {
    return node.text.replace(/\s+/g, '');
  }
  const inner = node.childForFieldName('declarator') || node.childForFieldName('name');
  if (inner) return extractCppDeclName(inner);
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i);
    if (c.type !== 'parameter_list' && c.type !== 'type_qualifier' && c.type !== 'virtual_specifier') {
      const r = extractCppDeclName(c);
      if (r) return r;
    }
  }
  return '';
}

export function extractGoReceiverType(methodNode) {
  const recv = methodNode.childForFieldName('receiver');
  if (!recv) return '';
  const m = recv.text.match(/\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)/);
  return m ? m[1] : '';
}

export function enclosingChain(node, langKey) {
  const parts = [];
  let cur = node.parent;
  while (cur) {
    const t = cur.type;
    if (
      t === 'class_specifier' ||
      t === 'struct_specifier' ||
      t === 'union_specifier' ||
      t === 'namespace_definition' ||
      t === 'class_definition' ||
      t === 'class_declaration' ||
      t === 'abstract_class_declaration' ||
      t === 'struct_declaration' ||
      t === 'interface_declaration' ||
      t === 'record_declaration' ||
      t === 'object_declaration'
    ) {
      const nm = cur.childForFieldName('name') ||
        (langKey === 'kotlin' ? cur.namedChildren.find(c => c.type === 'type_identifier') : null);
      if (nm) {
        const txt = nm.text.replace(/<.*>$/, '').replace(/\s+/g, '').trim();
        if (txt) parts.unshift(txt);
      }
    } else if (t === 'impl_item') {
      const ty = cur.childForFieldName('type');
      if (ty) {
        const txt = ty.text.replace(/<.*>$/, '').replace(/\s+/g, '').trim();
        if (txt) parts.unshift(txt);
      }
    } else if (t === 'trait_item') {
      const nm = cur.childForFieldName('name');
      if (nm) parts.unshift(nm.text.trim());
    } else if (langKey === 'python' && t === 'function_definition') {
      const nm = cur.childForFieldName('name');
      if (nm) parts.unshift(nm.text.trim());
    }
    cur = cur.parent;
  }
  return parts;
}

export function extractPythonDocstring(node) {
  const body = node.childForFieldName('body');
  if (!body || body.namedChildCount === 0) return '';
  const first = body.namedChild(0);
  if (!first || first.type !== 'expression_statement' || first.namedChildCount === 0) return '';
  const str = first.namedChild(0);
  if (!str || str.type !== 'string') return '';
  const raw = str.text
    .replace(/^[rRuUbBfF]{0,2}(?:"""|'''|"|')/, '')
    .replace(/(?:"""|'''|"|')$/, '')
    .trim();
  const firstLine = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  if (!firstLine) return '';
  return firstLine.length > 90 ? `${firstLine.slice(0, 89)}…` : firstLine;
}

export function extractCallName(targetNode) {
  if (!targetNode) return { name: '', raw: '' };
  const raw = targetNode.text.replace(/\s+/g, '');
  const t = targetNode.type;
  if (t === 'identifier' || t === 'field_identifier' || t === 'simple_identifier') {
    return { name: targetNode.text, raw };
  }
  if (
    t === 'attribute' ||
    t === 'member_expression' ||
    t === 'field_expression' ||
    t === 'selector_expression' ||
    t === 'scoped_identifier' ||
    t === 'qualified_identifier'
  ) {
    const field = targetNode.childForFieldName('attribute') ||
      targetNode.childForFieldName('property') ||
      targetNode.childForFieldName('field') ||
      targetNode.childForFieldName('name');
    if (field) return { name: field.text, raw };
  }
  const m = raw.match(/([A-Za-z_]\w*)(?:<[^<>]*>)?$/);
  return { name: m ? m[1] : '', raw };
}

export function normalizeImportText(node, langKey) {
  const txt = node.text.trim().replace(/\s+/g, ' ');
  if (langKey === 'cpp' || langKey === 'c') {
    const m = txt.match(/["<]([^">]+)[">]/);
    return m ? m[1] : txt;
  }
  if (langKey === 'python') {
    const fromM = txt.match(/^from\s+(\S+)\s+import/);
    if (fromM) return fromM[1];
    const impM = txt.match(/^import\s+(.+)$/);
    return impM ? impM[1].split(',')[0].trim().split(/\s+/)[0] : txt;
  }
  if (langKey === 'javascript' || langKey === 'typescript' || langKey === 'tsx') {
    const m = txt.match(/from\s+['"]([^'"]+)['"]/) || txt.match(/^import\s+['"]([^'"]+)['"]/);
    return m ? m[1] : txt;
  }
  if (langKey === 'rust') {
    return txt.replace(/^pub(?:\([^)]*\))?\s+/, '').replace(/^use\s+/, '').replace(/;$/, '').trim();
  }
  if (langKey === 'go') {
    const m = txt.match(/"([^"]+)"/);
    return m ? m[1] : txt;
  }
  return txt.replace(/;$/, '').slice(0, 80);
}

export function maskSkipSpans(rawLines, skipSpans) {
  if (!skipSpans || !skipSpans.length) return rawLines;
  const chars = rawLines.map(l => l.split(''));
  const applySpan = (sr, sc, er, ec) => {
    for (let r = sr; r <= er && r < chars.length; r++) {
      const row = chars[r];
      const from = r === sr ? Math.max(0, sc) : 0;
      const to = r === er ? Math.min(row.length, ec) : row.length;
      for (let c = from; c < to; c++) row[c] = ' ';
    }
  };
  if (typeof skipSpans[0] === 'number') {
    for (let i = 0; i + 3 < skipSpans.length; i += 4) {
      applySpan(skipSpans[i], skipSpans[i + 1], skipSpans[i + 2], skipSpans[i + 3]);
    }
  } else {
    for (const [sr, sc, er, ec] of skipSpans) {
      applySpan(sr, sc, er, ec);
    }
  }
  return chars.map(a => a.join(''));
}

export function extractBases(node, langKey) {
  if (!node) return [];
  const cleanType = (raw) => raw
    .replace(/\b(?:public|private|protected|virtual|extends|implements)\b/g, '')
    .replace(/\(.*\)$/s, '')
    .replace(/\s+/g, ' ')
    .trim();

  const out = [];
  const pushClean = (raw) => {
    const t = cleanType(raw);
    if (t && t !== 'object' && !out.includes(t)) out.push(t);
  };

  if (langKey === 'cpp') {
    const bc = node.namedChildren.find(c => c.type === 'base_class_clause');
    if (bc) {
      const inner = bc.text.replace(/^:\s*/, '');
      for (const seg of inner.split(',')) pushClean(seg);
    }
  } else if (langKey === 'python') {
    const sc = node.childForFieldName('superclasses');
    if (sc) {
      for (let i = 0; i < sc.namedChildCount; i++) {
        const ch = sc.namedChild(i);
        if (ch.type !== 'keyword_argument') pushClean(ch.text);
      }
    }
  } else if (langKey === 'typescript' || langKey === 'tsx' || langKey === 'javascript') {
    const heritage = node.namedChildren.find(c => c.type === 'class_heritage');
    if (heritage) {
      for (let i = 0; i < heritage.namedChildCount; i++) {
        const clause = heritage.namedChild(i);
        const stripped = clause.text.replace(/^(?:extends|implements)\s+/, '');
        for (const seg of stripped.split(',')) pushClean(seg);
      }
    }
  } else if (langKey === 'java') {
    const sup = node.childForFieldName('superclass');
    if (sup) pushClean(sup.text);
    const ifaces = node.childForFieldName('interfaces');
    if (ifaces) {
      for (const seg of ifaces.text.replace(/^implements\s+/, '').split(',')) pushClean(seg);
    }
  } else if (langKey === 'c_sharp') {
    const bases = node.childForFieldName('bases');
    if (bases) {
      for (const seg of bases.text.replace(/^:\s*/, '').split(',')) pushClean(seg);
    }
  } else if (langKey === 'kotlin') {
    for (const ch of node.namedChildren) {
      if (ch.type === 'delegation_specifier') pushClean(ch.text);
    }
  } else if (langKey === 'rust' && node.type === 'impl_item') {
    const tr = node.childForFieldName('trait');
    if (tr) pushClean(tr.text);
  }
  return out.slice(0, 4);
}

export function mapDefKind(capName, chain, langKey) {
  if (capName === 'def.class') return 'class';
  if (capName === 'def.struct') return 'struct';
  if (capName === 'def.enum') return 'enum';
  if (capName === 'def.interface') return 'interface';
  if (capName === 'def.trait') return 'trait';
  if (capName === 'def.type') return 'type';
  if (capName === 'def.impl') return 'impl';
  if (capName === 'def.method' || capName === 'def.method_decl') return 'method';
  if (capName === 'def.arrow') return 'func';
  if (capName === 'def.func' || capName === 'def.decl_fn') {
    if (langKey === 'python' && chain.length > 0) return 'method';
    if (langKey === 'rust' && chain.length > 0) return 'method';
    if ((langKey === 'cpp' || langKey === 'c') && chain.length > 0) return 'method';
    return 'func';
  }
  return 'func';
}
