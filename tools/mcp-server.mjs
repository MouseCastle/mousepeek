#!/usr/bin/env node
/**
 * mousepeek — Zero-Dependency Persistent Stdio MCP Server (JSON-RPC 2.0)
 *
 * Keeps `web-tree-sitter` WASM grammars and per-repo `LazyAstCache` warm in memory
 * across tool calls (eliminating per-call Node/WASM/JSON cold-start overhead and
 * replacing multi-KB rule docs with compact MCP tool schemas).
 *
 * Supports both MCP 2024-11-05 newline-delimited JSON-RPC and Content-Length framing.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { clearTextMemo, loadConfig } from './lib/config-fs.mjs';
import { LazyAstCache } from './lib/cache-state.mjs';
import { MousepeekCliError, setDieHandler } from './lib/format.mjs';
import { cmdFindBody, cmdFindSkeleton, cmdFindStart } from './lib/commands/find.mjs';
import { cmdPeek } from './lib/commands/peek.mjs';
import { cmdRefs } from './lib/commands/refs.mjs';
import { cmdChanged } from './lib/commands/changed.mjs';
import { disposeAst } from './_ast.mjs';

const SERVER_VERSION = '0.5.1';

export const MCP_TOOLS = [
  {
    name: 'mousepeek_start',
    description: 'Bounded repo overview (auto-compressed tree) + keyword candidate hits. Use only when repo layout is unfamiliar; skip when file paths or symbols are already known.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Target repository directory (defaults to server cwd/defaultRoot)' },
        words: { type: 'array', items: { type: 'string' }, description: 'Optional keywords to rank candidate product/test files' },
        mode: { type: 'string', enum: ['base', 'wide'], description: 'Budget mode (base or wide)' },
        session: { type: 'string', description: 'Optional session ID to isolate parallel workflows' }
      }
    }
  },
  {
    name: 'mousepeek_skeleton',
    description: 'Extract declarations with inheritance (Tree-sitter AST), Markdown headings, or Protobuf outlines for up to 20 files (<=80-line files auto-inlined). No prior mousepeek_start required.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Target repository directory' },
        files: { type: 'array', items: { type: 'string' }, description: 'Relative file paths to inspect' },
        noInline: { type: 'boolean', description: 'Always print declaration outlines even for short files' },
        session: { type: 'string', description: 'Optional session ID' }
      },
      required: ['files']
    }
  },
  {
    name: 'mousepeek_peek',
    description: '1-shot symbol context: definition body (or member outline for large classes) + 1-hop AST callees + imports + product-first callers + AST uncertainty.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Target repository directory' },
        targets: { type: 'array', items: { type: 'string' }, description: 'Symbols or `file::symbol` targets (e.g. `AuthService::refresh`)' },
        maxCallers: { type: 'number', description: 'Max 1-hop callers per target (0 to skip)' },
        maxCallees: { type: 'number', description: 'Max 1-hop callees per target (0 to skip)' },
        includeSinkCallees: { type: 'boolean', description: 'Include observability/logging/assert Tier-3 callees (default false)' },
        bodyLines: { type: 'number', description: 'Max body lines per target' }
      },
      required: ['targets']
    }
  },
  {
    name: 'mousepeek_body',
    description: 'Read bounded symbol bodies, Markdown sections (`file#Heading`), or line ranges (`file:start-end`). Batch related targets into one `targets` array when convenient (8.5KB char budget per call; no prior mousepeek_start or round-cap needed).',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Target repository directory' },
        targets: { type: 'array', items: { type: 'string' }, description: 'Targets (`symbol`, `file::symbol`, `file#Heading`, or `file:start-end`)' },
        session: { type: 'string', description: 'Optional session ID' }
      },
      required: ['targets']
    }
  },
  {
    name: 'mousepeek_refs',
    description: 'Fast rg/git-grep + AST-enriched search across all text files. Defaults to whole-word matching (set substring:true for partial symbol names like Compiler -> SQLInsertCompiler). Supports regex, AND, code-only comment/string stripping, context lines (-C/-A/-B), file/count summaries (-l/-c), and AST structural queries (defsOnly, subclasses with transitive + alias resolution, kinds).',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Target repository directory' },
        words: { type: 'array', items: { type: 'string' }, description: 'Words or regex patterns to search (optional when defsOnly/subclasses/kinds is set)' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Scope search to relative dirs or files' },
        excludes: { type: 'array', items: { type: 'string' }, description: 'Exclude paths matching these substrings' },
        codeOnly: { type: 'boolean', description: 'Exclude docs and mask AST comments/strings' },
        noTests: { type: 'boolean', description: 'Exclude test files (product-only)' },
        andMode: { type: 'boolean', description: 'Require all words on the same line' },
        regex: { type: 'boolean', description: 'Interpret words as regular expressions (-E)' },
        substring: { type: 'boolean', description: 'Disable word-boundary matching' },
        ignoreCase: { type: 'boolean', description: 'Case-insensitive matching (-i)' },
        context: { type: 'number', description: 'Lines of context before and after each match (-C, 0-10)' },
        beforeContext: { type: 'number', description: 'Lines of context before each match (-B, 0-10)' },
        afterContext: { type: 'number', description: 'Lines of context after each match (-A, 0-10)' },
        filesOnly: { type: 'boolean', description: 'Print matching file paths only (-l)' },
        countOnly: { type: 'boolean', description: 'Print per-file match counts product-first (-c)' },
        defsOnly: { type: 'boolean', description: 'Search AST symbol definitions only (--defs)' },
        subclasses: { type: 'array', items: { type: 'string' }, description: 'Find direct + transitive subclasses / trait impls of base name(s)' },
        kinds: { type: 'array', items: { type: 'string' }, description: 'Filter AST definitions by kind (class, struct, interface, trait, impl, enum, type, func, method)' },
        limit: { type: 'number', description: 'Max printed lines/files (default 80)' }
      }
    }
  },
  {
    name: 'mousepeek_changed',
    description: 'Symbol-level diff vs HEAD (or baseRef): added/edited/removed leaf symbols, compact diff previews, and bounded 1-hop callers impact.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Target git repository directory' },
        baseRef: { type: 'string', description: 'Git ref to diff against (default HEAD)' },
        maxCallers: { type: 'number', description: 'Max 1-hop callers per changed symbol (0 to skip)' },
        noImpact: { type: 'boolean', description: 'List changed symbols only without caller impact' },
        noTests: { type: 'boolean', description: 'Show product callers only' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Restrict caller impact to these dirs/files' },
        excludes: { type: 'array', items: { type: 'string' }, description: 'Exclude caller paths matching these substrings' }
      }
    }
  }
];

function toStringArray(val) {
  if (Array.isArray(val)) return val.map(v => String(v)).filter(Boolean);
  if (typeof val === 'string' && val.trim()) return [val.trim()];
  return [];
}

function clampCtx(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.min(10, Math.trunc(n)) : 0;
}

function resolveRoot(rawRoot, defaultRoot) {
  const target = path.resolve(rawRoot || defaultRoot || process.cwd());
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new MousepeekCliError(`Target path is not a directory: ${target}`);
  }
  return target;
}

export async function callMcpTool(name, rawArgs = {}, { defaultRoot = process.cwd(), cacheByRoot = new Map() } = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const root = resolveRoot(args.root, defaultRoot);
  const cfg = loadConfig(root);

  let sharedCache = cacheByRoot.get(root);
  if (!sharedCache) {
    sharedCache = new LazyAstCache(root);
    cacheByRoot.set(root, sharedCache);
  }

  // Ensure file edits since the previous MCP call are always visible while preserving warm AST cache.
  clearTextMemo();

  const lines = [];
  const origLog = console.log;
  setDieHandler((msg, code) => {
    throw new MousepeekCliError(msg, code);
  });
  console.log = (...parts) => {
    lines.push(parts.map(p => (typeof p === 'string' ? p : String(p))).join(' '));
  };

  try {
    if (name === 'mousepeek_start') {
      const words = toStringArray(args.words);
      cmdFindStart(root, cfg, words, args.mode || null, args.session || 'default');
    } else if (name === 'mousepeek_skeleton') {
      const files = toStringArray(args.files);
      if (!files.length) throw new MousepeekCliError('Pass at least one file in `files`.');
      await cmdFindSkeleton(root, files, {
        noInline: Boolean(args.noInline),
        session: args.session || 'default',
        defaultMode: cfg.find.mode,
        sharedCache,
        enforceRoundLimit: false
      });
    } else if (name === 'mousepeek_peek') {
      const targets = toStringArray(args.targets);
      if (!targets.length) throw new MousepeekCliError('Pass at least one symbol in `targets`.');
      await cmdPeek(root, cfg, targets, {
        maxCallers: args.maxCallers !== undefined && args.maxCallers !== null ? Math.max(0, Math.trunc(Number(args.maxCallers))) : null,
        maxCallees: args.maxCallees !== undefined && args.maxCallees !== null ? Math.max(0, Math.trunc(Number(args.maxCallees))) : null,
        includeSinkCallees: Boolean(args.includeSinkCallees),
        bodyLines: args.bodyLines !== undefined && args.bodyLines !== null ? Math.max(1, Math.trunc(Number(args.bodyLines))) : null,
        sharedCache
      });
    } else if (name === 'mousepeek_body') {
      const targets = toStringArray(args.targets);
      if (!targets.length) throw new MousepeekCliError('Pass at least one target in `targets`.');
      await cmdFindBody(root, cfg, targets, {
        session: args.session || 'default',
        sharedCache,
        enforceRoundLimit: false
      });
    } else if (name === 'mousepeek_refs') {
      const words = toStringArray(args.words);
      const subclasses = toStringArray(args.subclasses);
      const kinds = toStringArray(args.kinds);
      const defsOnly = Boolean(args.defsOnly);
      if (!words.length && !defsOnly && !subclasses.length && !kinds.length) {
        throw new MousepeekCliError('Pass `words` or at least one of `defsOnly`, `subclasses`, `kinds`.');
      }
      const ctx = clampCtx(args.context);
      const beforeContext = args.beforeContext !== undefined ? clampCtx(args.beforeContext) : ctx;
      const afterContext = args.afterContext !== undefined ? clampCtx(args.afterContext) : ctx;
      const limit = Number.isFinite(Number(args.limit)) && Number(args.limit) >= 1 ? Math.trunc(Number(args.limit)) : 80;
      await cmdRefs(root, cfg, words, {
        limit,
        substring: Boolean(args.substring),
        ignoreCase: Boolean(args.ignoreCase),
        paths: toStringArray(args.paths),
        excludes: toStringArray(args.excludes),
        codeOnly: Boolean(args.codeOnly),
        noTests: Boolean(args.noTests),
        andMode: Boolean(args.andMode),
        regex: Boolean(args.regex),
        beforeContext,
        afterContext,
        filesOnly: Boolean(args.filesOnly),
        countOnly: Boolean(args.countOnly),
        defsOnly,
        subclasses,
        kinds,
        sharedCache
      });
    } else if (name === 'mousepeek_changed') {
      await cmdChanged(root, cfg, args.baseRef || 'HEAD', {
        maxCallers: args.maxCallers !== undefined && args.maxCallers !== null ? Math.max(0, Math.trunc(Number(args.maxCallers))) : null,
        noImpact: Boolean(args.noImpact),
        noTests: Boolean(args.noTests),
        paths: toStringArray(args.paths),
        excludes: toStringArray(args.excludes),
        sharedCache
      });
    } else {
      throw new MousepeekCliError(`Unknown mousepeek MCP tool: ${name}`);
    }
    return lines.join('\n');
  } finally {
    console.log = origLog;
    setDieHandler(null);
  }
}

export function startMcpServer({ defaultRoot = process.cwd() } = {}) {
  const cacheByRoot = new Map();
  let useContentLength = false;
  let queue = Promise.resolve();
  let buffer = Buffer.alloc(0);

  function send(msg) {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  async function handleMessage(req) {
    if (!req || typeof req !== 'object') return;
    const { id, method, params } = req;

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mousepeek', version: SERVER_VERSION }
        }
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method === 'ping') {
      if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      try {
        const text = await callMcpTool(params?.name, params?.arguments || {}, { defaultRoot, cacheByRoot });
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] }
        });
      }
      return;
    }
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  function enqueue(rawJson) {
    let req;
    try {
      req = JSON.parse(rawJson);
    } catch {
      return;
    }
    queue = queue.then(() => handleMessage(req)).catch(err => {
      process.stderr.write(`[mousepeek-mcp] internal error: ${err?.stack || err}\n`);
    });
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // Skip leading UTF-8 BOM and blank CR/LF/whitespace between messages
      let start = 0;
      if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        start = 3;
      }
      while (
        start < buffer.length &&
        (buffer[start] === 0x0d || buffer[start] === 0x0a || buffer[start] === 0x20 || buffer[start] === 0x09)
      ) start++;
      if (start > 0) buffer = buffer.subarray(start);
      if (buffer.length === 0) return;

      const firstByte = buffer[0];
      if (firstByte === 0x7b /* '{' */ || firstByte === 0x5b /* '[' */) {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) return;
        const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (line) enqueue(line);
        continue;
      }

      // Header-framed LSP/MCP transport (accepts headers in any order, e.g. Content-Type before Content-Length)
      const sepIdx = buffer.indexOf('\r\n\r\n');
      const altSepIdx = sepIdx === -1 ? buffer.indexOf('\n\n') : -1;
      const headerEnd = sepIdx !== -1 ? sepIdx : altSepIdx;
      const sepLen = sepIdx !== -1 ? 4 : 2;
      if (headerEnd === -1) return;

      const headerStr = buffer.subarray(0, headerEnd).toString('ascii');
      const m = headerStr.match(/(?:^|\r?\n)Content-Length:\s*(\d+)/i);
      if (!m) {
        buffer = buffer.subarray(headerEnd + sepLen);
        continue;
      }
      useContentLength = true;
      const len = Number(m[1]);
      const totalNeeded = headerEnd + sepLen + len;
      if (buffer.length < totalNeeded) return;

      const body = buffer.subarray(headerEnd + sepLen, totalNeeded).toString('utf8');
      buffer = buffer.subarray(totalNeeded);
      enqueue(body);
    }
  }

  const cleanup = () => {
    for (const c of cacheByRoot.values()) {
      try { c.flush(); } catch { /* ignore */ }
    }
    disposeAst();
  };

  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    drainBuffer();
  });
  process.stdin.on('end', () => {
    queue.finally(() => {
      cleanup();
      process.exit(0);
    });
  });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
}

const isDirectEntry = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isDirectEntry) {
  let defaultRoot = process.cwd();
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && i + 1 < argv.length) defaultRoot = path.resolve(argv[++i]);
  }
  startMcpServer({ defaultRoot });
}
