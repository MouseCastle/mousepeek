#!/usr/bin/env node
/**
 * mousepeek — Bounded 3-step code navigation & symbol-diff CLI
 * powered by a single lazy-loaded Tree-sitter AST engine (`web-tree-sitter` + `queries/*.scm`).
 *
 * Commands:
 *   mousepeek find start [--root DIR] [--base|--wide] [--session ID] [WORD...]
 *   mousepeek find skeleton [--root DIR] [--session ID] [--no-inline] FILE...
 *   mousepeek find body [--root DIR] [--session ID] TARGET...
 *   mousepeek find limits [--root DIR] [--session ID]
 *   mousepeek peek [--root DIR] [--callers N|--no-callers] [--callees N|--no-callees] [--all-callees] [--body-lines N] TARGET...
 *   mousepeek refs [--root DIR] [--path|-p DIR|FILE] [--exclude|-x SUBSTR] [--code-only] [--no-tests|--product-only] [--and] [--regex|-E] [-C|-A|-B N] [-l|--files] [-c|--count] [--defs] [--subclasses BASE] [--kind KINDS] [--limit N] [--substring] [-i|--ignore-case] [WORD...]
 *   mousepeek changed [--root DIR] [--base-ref REF] [--callers N|--no-impact] [--product-only] [--path|-p DIR|FILE] [--exclude|-x SUBSTR]
 *   mousepeek mcp [--root DIR]
 */
import fs from 'fs';
import path from 'path';
import { BODY_LINES } from './lib/constants.mjs';
import { loadConfig } from './lib/config-fs.mjs';
import { die } from './lib/format.mjs';
import { cmdFindBody, cmdFindLimits, cmdFindSkeleton, cmdFindStart } from './lib/commands/find.mjs';
import { cmdPeek } from './lib/commands/peek.mjs';
import { cmdRefs } from './lib/commands/refs.mjs';
import { cmdChanged } from './lib/commands/changed.mjs';
import { startMcpServer } from './mcp-server.mjs';
import { disposeAst } from './_ast.mjs';

function usage() {
  console.log([
    'mousepeek — Peek the skeleton first (bounded Tree-sitter AST code navigation & 1-shot context CLI)',
    '',
    'Usage:',
    '  mousepeek find start [--root DIR] [--base|--wide] [--session ID] [WORD...]',
    '  mousepeek find skeleton [--root DIR] [--session ID] [--no-inline] FILE...',
    '  mousepeek find body [--root DIR] [--session ID] TARGET...',
    '  mousepeek find limits [--root DIR] [--session ID]',
    '  mousepeek peek [--root DIR] [--callers N|--no-callers] [--callees N|--no-callees] [--all-callees] [--body-lines N] TARGET...',
    '  mousepeek refs [--root DIR] [--path|-p DIR|FILE] [--exclude|-x SUBSTR] [--code-only] [--no-tests|--product-only] [--and] [--regex|-E] [-C|-A|-B N] [-l|--files] [-c|--count] [--defs] [--subclasses BASE] [--kind KINDS] [--limit N] [--substring] [-i] [WORD...]',
    '  mousepeek changed [--root DIR] [--base-ref REF] [--callers N|--no-impact] [--product-only] [--path|-p DIR|FILE] [--exclude|-x SUBSTR]',
    '  mousepeek mcp [--root DIR]'
  ].join('\n'));
}

function parseNonNegInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function parseCli(argv) {
  const opts = {
    root: '.',
    mode: null,
    session: 'default',
    limit: 80,
    maxCallers: null,
    maxCallees: null,
    includeSinkCallees: false,
    bodyLines: null,
    noInline: false,
    substring: false,
    ignoreCase: false,
    codeOnly: false,
    noTests: false,
    andMode: false,
    regex: false,
    beforeContext: 0,
    afterContext: 0,
    filesOnly: false,
    countOnly: false,
    defsOnly: false,
    subclasses: [],
    kinds: [],
    paths: [],
    excludes: [],
    baseRef: 'HEAD',
    noImpact: false,
    help: false
  };
  const clampCtx = (raw) => Math.min(10, parseNonNegInt(raw, 0));
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--root' && i + 1 < argv.length) opts.root = argv[++i];
    else if (a === '--session' && i + 1 < argv.length) opts.session = argv[++i];
    else if (a === '--base') opts.mode = 'base';
    else if (a === '--wide') opts.mode = 'wide';
    else if (a === '--limit' && i + 1 < argv.length) opts.limit = Math.max(1, parseNonNegInt(argv[++i], 80));
    else if (a === '--callers' && i + 1 < argv.length) opts.maxCallers = parseNonNegInt(argv[++i], 12);
    else if (a === '--callees' && i + 1 < argv.length) opts.maxCallees = parseNonNegInt(argv[++i], 12);
    else if (a === '--no-callers') opts.maxCallers = 0;
    else if (a === '--no-callees') opts.maxCallees = 0;
    else if (a === '--all-callees') opts.includeSinkCallees = true;
    else if (a === '--body-lines' && i + 1 < argv.length) opts.bodyLines = Math.max(1, parseNonNegInt(argv[++i], BODY_LINES));
    else if (a === '--no-inline') opts.noInline = true;
    else if (a === '--substring') opts.substring = true;
    else if (a === '-i' || a === '--ignore-case') opts.ignoreCase = true;
    else if (a === '--code-only') opts.codeOnly = true;
    else if (a === '--no-tests' || a === '--product-only') opts.noTests = true;
    else if (a === '--and') opts.andMode = true;
    else if (a === '--regex' || a === '-E') opts.regex = true;
    else if ((a === '-C' || a === '--context') && i + 1 < argv.length) {
      const n = clampCtx(argv[++i]);
      opts.beforeContext = n;
      opts.afterContext = n;
    } else if (/^-C\d+$/.test(a)) {
      const n = clampCtx(a.slice(2));
      opts.beforeContext = n;
      opts.afterContext = n;
    } else if ((a === '-A' || a === '--after-context') && i + 1 < argv.length) {
      opts.afterContext = clampCtx(argv[++i]);
    } else if (/^-A\d+$/.test(a)) {
      opts.afterContext = clampCtx(a.slice(2));
    } else if ((a === '-B' || a === '--before-context') && i + 1 < argv.length) {
      opts.beforeContext = clampCtx(argv[++i]);
    } else if (/^-B\d+$/.test(a)) {
      opts.beforeContext = clampCtx(a.slice(2));
    } else if (a === '-l' || a === '--files' || a === '--files-with-matches') opts.filesOnly = true;
    else if (a === '-c' || a === '--count') opts.countOnly = true;
    else if (a === '--defs' || a === '--definitions') opts.defsOnly = true;
    else if ((a === '--subclasses' || a === '--subclass') && i + 1 < argv.length) opts.subclasses.push(argv[++i]);
    else if (a === '--kind' && i + 1 < argv.length) opts.kinds.push(argv[++i]);
    else if ((a === '--path' || a === '-p') && i + 1 < argv.length) opts.paths.push(argv[++i]);
    else if ((a === '--exclude' || a === '-x') && i + 1 < argv.length) opts.excludes.push(argv[++i]);
    else if (a === '--no-impact') opts.noImpact = true;
    else if (a === '--base-ref' && i + 1 < argv.length) opts.baseRef = argv[++i];
    else if (a.startsWith('-')) die(`Unknown option: ${a}`);
    else pos.push(a);
  }
  return { opts, pos };
}

async function main() {
  const { opts, pos } = parseCli(process.argv.slice(2));
  if (opts.help || !pos.length) {
    usage();
    process.exit(opts.help ? 0 : 2);
  }

  const root = path.resolve(opts.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    die(`Target path is not a directory: ${root}`);
  }
  const [cmd, ...rest] = pos;
  if (cmd === 'mcp') {
    startMcpServer({ defaultRoot: root });
    return;
  }
  const cfg = loadConfig(root);

  try {
    if (cmd === 'find') {
      const [sub, ...args] = rest;
      if (sub === 'start') cmdFindStart(root, cfg, args, opts.mode, opts.session);
      else if (sub === 'skeleton') await cmdFindSkeleton(root, args, { ...opts, defaultMode: cfg.find.mode });
      else if (sub === 'body') await cmdFindBody(root, cfg, args, opts);
      else if (sub === 'limits') cmdFindLimits(root, cfg, opts);
      else {
        usage();
        process.exit(2);
      }
    } else if (cmd === 'peek') {
      await cmdPeek(root, cfg, rest, opts);
    } else if (cmd === 'refs') {
      const hasStructural = opts.defsOnly || opts.subclasses.length > 0 || opts.kinds.length > 0;
      if (!rest.length && !hasStructural) die('Pass at least one word or pattern to refs (or use --defs / --subclasses / --kind).');
      await cmdRefs(root, cfg, rest, opts);
    } else if (cmd === 'changed') {
      await cmdChanged(root, cfg, opts.baseRef, opts);
    } else {
      usage();
      process.exit(2);
    }
  } finally {
    disposeAst();
  }
}

process.stdout.on('error', err => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main().catch(err => {
  die(err?.message || String(err), 1);
});
