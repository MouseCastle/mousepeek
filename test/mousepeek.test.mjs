import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeFile, disposeAst, ensureLanguage, enclosingSymbol } from '../tools/_ast.mjs';
import { LazyAstCache } from '../tools/lib/cache-state.mjs';
import { callMcpTool } from '../tools/mcp-server.mjs';
import { analyzeEvents } from '../eval/analyze-bypasses.mjs';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const FIX_DIR = path.join(__dirname, 'fixtures', 'edge-cases');
const CLI_PATH = path.join(REPO_ROOT, 'tools', 'mousepeek.mjs');

function readFix(name) {
  return fs.readFileSync(path.join(FIX_DIR, name), 'utf8');
}

function runCli(args, env = {}) {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env }
  });
}

after(() => {
  disposeAst();
});

describe('Tree-sitter declarative .scm queries', () => {
  it('compiles all 11 supported language queries without errors', async () => {
    const langs = ['c', 'cpp', 'python', 'javascript', 'typescript', 'tsx', 'go', 'rust', 'java', 'c_sharp', 'kotlin'];
    for (const lang of langs) {
      const entry = await ensureLanguage(lang);
      assert.ok(entry.lang && entry.query, `failed to load ${lang}`);
    }
  });
});

describe('Edge-case regression fixtures (AST + .scm + macro masker)', () => {
  it('C++: extracts single-line template static method, macro-exported final class, and blocks Doxygen phantom methods', async () => {
    const res = await analyzeFile('cpp_template_and_macros.hpp', readFix('cpp_template_and_macros.hpp'));
    assert.ok(res.symbols.some(s => s.qualname === 'demo::BaseAlgo::load'), 'missing demo::BaseAlgo::load');
    const fd = res.symbols.find(s => s.qualname === 'demo::FastDetector');
    const impl = res.symbols.find(s => s.qualname === 'demo::ImplDetector');
    assert.ok(fd && fd.bases?.includes('BaseAlgo'), 'missing FastDetector : BaseAlgo inheritance');
    assert.ok(impl && impl.bases?.includes('FastDetector'), 'missing ImplDetector : FastDetector inheritance');
    assert.ok(res.symbols.some(s => s.qualname === 'demo::FastDetector::read'), 'missing demo::FastDetector::read');
    assert.ok(res.symbols.some(s => s.qualname === 'demo::ImplDetector::write'), 'missing demo::ImplDetector::write');
    assert.ok(!res.symbols.some(s => s.name === 'fsRead'), 'Doxygen @code leaked phantom fsRead');
    assert.equal(res.uncertainty.errors, 0, 'macro-masked header should parse with 0 ERROR nodes');
  });

  it('C++: resolves macro-prefixed free function declarations inside namespace (not top-level)', async () => {
    const res = await analyzeFile('cpp_macro_free_funcs.hpp', readFix('cpp_macro_free_funcs.hpp'));
    assert.equal(enclosingSymbol(res.symbols, 3), 'demo::write');
    assert.equal(enclosingSymbol(res.symbols, 4), 'demo::getConfigParam');
    assert.equal(enclosingSymbol(res.symbols, 7), 'demo::read');
  });

  it('C++: extracts out-of-line template method and flags unknown statement macro as uncertainty', async () => {
    const res = await analyzeFile('cpp_template_out_of_line.cpp', readFix('cpp_template_out_of_line.cpp'));
    assert.ok(res.symbols.some(s => s.qualname.includes('Cache') && s.name === 'evict'));
    assert.ok(res.imports.some(i => i.text === 'cpp_template_and_macros.hpp'));
    assert.ok(res.uncertainty.hasError || res.uncertainty.errors > 0, 'expected honest uncertainty on MY_DECLARE_PLUGIN');
  });

  it('Python: 1-line def closes on its own line, docstring/comment stripped accurately, class span exact', async () => {
    const res = await analyzeFile('py_oneline_span.py', readFix('py_oneline_span.py'), { includeCodeLines: true });
    const h = res.symbols.find(s => s.name === 'helper_one');
    const m = res.symbols.find(s => s.name === 'main_runner');
    const c = res.symbols.find(s => s.name === 'SmallCtx');
    const a = res.symbols.find(s => s.name === 'after_class');
    assert.ok(h && m && c && a);
    assert.equal(h.end_line, h.line, '1-line def must not swallow next function');
    assert.ok(c.end_line < a.line, 'attribute-only class must close before next function');
    assert.deepEqual(c.bases, ['BaseCtx', 'TrackMixin']);
    assert.equal(m.doc, 'Runs helper_one safely.');
    // Docstring (line 1, 6) and comment (line 7) must not contain helper_one in codeLines, call line (8) must
    assert.ok(!res.codeLines[0].includes('helper_one'), 'module docstring leaked');
    assert.ok(!res.codeLines[5].includes('helper_one'), 'function docstring leaked');
    assert.ok(!res.codeLines[6].includes('helper_one'), 'comment leaked');
    assert.ok(res.codeLines[7].includes('helper_one'), 'actual call stripped incorrectly');
  });

  it('Python: @overload definitions have disjoint non-overlapping spans', async () => {
    const res = await analyzeFile('py_overload_spans.py', readFix('py_overload_spans.py'));
    const rs = res.symbols.filter(s => s.name === 'Runner').sort((a, b) => a.line - b.line);
    assert.equal(rs.length, 3);
    assert.ok(rs[0].end_line < rs[1].line && rs[1].end_line < rs[2].line);
  });

  it('TypeScript: extracts exported async generic arrow function, class inheritance, method, calls, and imports', async () => {
    const res = await analyzeFile('ts_arrow_generics.ts', readFix('ts_arrow_generics.ts'));
    assert.ok(res.symbols.some(s => s.name === 'fetchRecord'));
    const cls = res.symbols.find(s => s.qualname === 'AuthService');
    assert.ok(cls && cls.bases?.includes('BaseService') && cls.bases?.includes('IRefreshable'));
    assert.ok(res.symbols.some(s => s.qualname === 'AuthService::refresh'));
    assert.ok(res.imports.some(i => i.text === './client'));
    assert.ok(res.calls.some(c => c.name === 'fetchRecord'));
  });

  it('Rust: resolves impl<T> Trait for Type where method qualname and flags macro_invocation uncertainty', async () => {
    const res = await analyzeFile('rust_impl_where_macro.rs', readFix('rust_impl_where_macro.rs'));
    assert.ok(res.symbols.some(s => s.qualname === 'Engine::run'));
    const implSym = res.symbols.find(s => s.kind === 'impl' && s.name === 'Engine');
    assert.ok(implSym && implSym.bases?.some(b => b.includes('Handler')));
    assert.ok(res.imports.some(i => i.text.includes('std::fmt::Debug')));
    assert.ok(res.uncertainty.macros >= 1, 'expected macro_invocation uncertainty for println!');
  });

  it('Go: resolves receiver method qualname (Server::Handle)', async () => {
    const res = await analyzeFile('go_receiver_method.go', readFix('go_receiver_method.go'));
    assert.ok(res.symbols.some(s => s.qualname === 'Server::Handle'));
    assert.ok(res.imports.some(i => i.text === 'fmt'));
  });

  it('Markdown: extracts headings without loading WASM', async () => {
    const res = await analyzeFile('doc_sections.md', readFix('doc_sections.md'));
    assert.equal(res.symbols.length, 3);
    assert.equal(res.symbols[2].name, 'Storage Layer');
  });
});

describe('CLI end-to-end smoke tests on edge-case fixtures', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-test-'));

  after(() => {
    fs.rmSync(tmpState, { recursive: true, force: true });
  });

  it('runs find start -> skeleton -> body, peek (with AST callees/imports/uncertainty), and refs --code-only', () => {
    const env = { MOUSEPEEK_STATE_DIR: tmpState };

    const startOut = runCli(['find', 'start', '--root', FIX_DIR, '--session', 't1', 'BaseAlgo', 'helper_one'], env);
    assert.match(startOut, /cpp_template_and_macros\.hpp/);
    assert.match(startOut, /py_oneline_span\.py/);

    const skelOut = runCli(['find', 'skeleton', '--root', FIX_DIR, '--session', 't1', '--no-inline', 'py_oneline_span.py', 'cpp_template_and_macros.hpp', 'cpp_template_out_of_line.cpp'], env);
    assert.match(skelOut, /helper_one/);
    assert.match(skelOut, /demo::FastDetector : BaseAlgo/);
    assert.match(skelOut, /SmallCtx : BaseCtx, TrackMixin/);
    assert.match(skelOut, /# uncertainty:/);

    const bodyOut = runCli(['find', 'body', '--root', FIX_DIR, '--session', 't1', 'doc_sections.md#Storage Layer'], env);
    assert.match(bodyOut, /Details about storage layout/);

    const peekOut = runCli(['peek', '--root', FIX_DIR, 'AuthService', 'AuthService::refresh'], env);
    assert.match(peekOut, /\[class : BaseService, IRefreshable\]/);
    assert.match(peekOut, /AuthService::refresh/);
    assert.match(peekOut, /fetchRecord/);
    assert.match(peekOut, /# imports/);

    const refsOut = runCli(['refs', '--root', FIX_DIR, '--code-only', 'helper_one'], env);
    assert.match(refsOut, /py_oneline_span\.py:3/);
    assert.match(refsOut, /py_oneline_span\.py:8/);
    assert.doesNotMatch(refsOut, /py_oneline_span\.py:1\b/);
    assert.doesNotMatch(refsOut, /py_oneline_span\.py:6\b/);
    assert.doesNotMatch(refsOut, /py_oneline_span\.py:7\b/);
  });

  it('handles 6 concurrent multi-agent processes safely without locks or daemons', async () => {
    const env = { ...process.env, MOUSEPEEK_STATE_DIR: tmpState };
    const tasks = [
      ['peek', '--root', FIX_DIR, 'BaseAlgo::load'],
      ['peek', '--root', FIX_DIR, 'AuthService::refresh'],
      ['peek', '--root', FIX_DIR, 'Engine::run'],
      ['peek', '--root', FIX_DIR, 'Server::Handle'],
      ['refs', '--root', FIX_DIR, '--code-only', 'write'],
      ['find', 'start', '--root', FIX_DIR, '--session', 'parallel-agent', 'BaseAlgo']
    ];
    const results = await Promise.all(
      tasks.map(args => execFileAsync(process.execPath, [CLI_PATH, ...args], { env, encoding: 'utf8' }))
    );
    assert.equal(results.length, 6);
    assert.match(results[0].stdout, /demo::BaseAlgo::load/);
    assert.match(results[1].stdout, /AuthService::refresh/);
    assert.match(results[2].stdout, /Engine::run/);
    assert.match(results[3].stdout, /Server::Handle/);
    // Verify shared ast-cache.json is valid JSON after concurrent writes
    const dirs = fs.readdirSync(tmpState);
    const cacheFile = path.join(tmpState, dirs[0], 'ast-cache.json');
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.ok(parsed.files && Object.keys(parsed.files).length >= 3);
  });

  it('changed reports leaf edited symbols (drops unchanged outer class), recursive calls, and multi-call impact', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-changed-'));
    try {
      const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test User');
      fs.writeFileSync(path.join(repoDir, 'graph.ts'), [
        'export class Graph {',
        '  invalidate(node: string) {',
        '    if (node) this.invalidate("");',
        '  }',
        '}',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(repoDir, 'caller.ts'), [
        'import { Graph } from "./graph";',
        'export function run(g: Graph) {',
        '  g.invalidate("a");',
        '  g.invalidate("b");',
        '}',
        ''
      ].join('\n'));
      git('add', '.');
      git('commit', '-m', 'init');

      // Signature edit inside Graph::invalidate only
      fs.writeFileSync(path.join(repoDir, 'graph.ts'), [
        'export class Graph {',
        '  invalidate(node: string, reason: string) {',
        '    if (node) this.invalidate("");',
        '  }',
        '}',
        ''
      ].join('\n'));

      const env = { MOUSEPEEK_STATE_DIR: tmpState };
      const out = runCli(['changed', '--root', repoDir, '--product-only'], env);
      assert.match(out, /~1 edited/);
      assert.match(out, /Graph::invalidate/);
      assert.doesNotMatch(out, /class\s+Graph\b/);
      assert.match(out, /diff\s+\+.*reason: string/);
      assert.match(out, /graph\.ts:3\s+\[Graph::invalidate\]/);
      assert.match(out, /caller\.ts:3\s+\[run\]/);
      assert.match(out, /caller\.ts:4\s+\[run\]/);

      const noImp = runCli(['changed', '--root', repoDir, '--no-impact'], env);
      assert.match(noImp, /Graph::invalidate/);
      assert.doesNotMatch(noImp, /## Impact/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('P0: --code-only hits disk AST cache via packed skipSpans without re-parsing', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-p0-cache-'));
    const prevEnv = process.env.MOUSEPEEK_STATE_DIR;
    process.env.MOUSEPEEK_STATE_DIR = cacheDir;
    try {
      const c1 = new LazyAstCache(FIX_DIR);
      const first = await c1.get('py_oneline_span.py', { includeCodeLines: true });
      assert.ok(Array.isArray(first.skipSpans) && first.skipSpans.length >= 4);
      assert.equal(typeof first.skipSpans[0], 'number', 'skipSpans should be flat numeric tuples');
      c1.flush();

      const c2 = new LazyAstCache(FIX_DIR);
      const second = await c2.get('py_oneline_span.py', { includeCodeLines: true });
      assert.equal(c2.dirty, false, 'warm --code-only read must hit disk cache without re-parsing');
      assert.deepEqual(second.codeLines, first.codeLines);
      assert.ok(!second.codeLines[0].includes('helper_one'), 'cached skipSpans must mask module docstring');
      assert.ok(!second.codeLines[6].includes('helper_one'), 'cached skipSpans must mask comment');
      assert.ok(second.codeLines[7].includes('helper_one'), 'cached skipSpans must preserve real call');
    } finally {
      if (prevEnv === undefined) delete process.env.MOUSEPEEK_STATE_DIR;
      else process.env.MOUSEPEEK_STATE_DIR = prevEnv;
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('P0: refs and find start cover non-whitelist text files, skip binaries, and handle -E lookahead fallback', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-p0-files-'));
    try {
      fs.writeFileSync(path.join(dir, 'deploy.sh'), '#!/bin/sh\necho UNIQUE_TOKEN_P0\n');
      fs.writeFileSync(path.join(dir, 'kernel.ptx'), '.entry my_kern() { /* UNIQUE_TOKEN_P0 */ }\n');
      fs.writeFileSync(path.join(dir, 'App.vue'), '<template>UNIQUE_TOKEN_P0</template>\n');
      fs.writeFileSync(path.join(dir, 'style.css'), '.banner { content: "UNIQUE_TOKEN_P0"; }\n');
      fs.writeFileSync(path.join(dir, 'README.md'), 'Docs mention UNIQUE_TOKEN_P0\n');
      fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"name":"UNIQUE_TOKEN_P0"}\n');
      fs.writeFileSync(path.join(dir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, ...Buffer.from('UNIQUE_TOKEN_P0')]));

      const env = { MOUSEPEEK_STATE_DIR: tmpState };
      const refsOut = runCli(['refs', '--root', dir, 'UNIQUE_TOKEN_P0'], env);
      assert.match(refsOut, /deploy\.sh:2/);
      assert.match(refsOut, /kernel\.ptx:1/);
      assert.match(refsOut, /App\.vue:1/);
      assert.match(refsOut, /style\.css:1/);
      assert.match(refsOut, /package-lock\.json:1/);
      assert.doesNotMatch(refsOut, /icon\.png/);
      // Lockfile should appear after product files
      assert.ok(refsOut.indexOf('deploy.sh:2') < refsOut.indexOf('package-lock.json:1'));

      const codeOnlyOut = runCli(['refs', '--root', dir, '--code-only', 'UNIQUE_TOKEN_P0'], env);
      assert.match(codeOnlyOut, /deploy\.sh:2/);
      assert.match(codeOnlyOut, /kernel\.ptx:1/);
      assert.doesNotMatch(codeOnlyOut, /README\.md:1/);

      const startOut = runCli(['find', 'start', '--root', dir, '--session', 'p0-text', 'UNIQUE_TOKEN_P0'], env);
      assert.match(startOut, /deploy\.sh/);
      assert.match(startOut, /kernel\.ptx/);
      assert.doesNotMatch(startOut, /icon\.png/);

      // JS-only lookahead regex must work transparently (falling back cleanly if rg rejects it)
      const lookaheadOut = runCli(['refs', '--root', FIX_DIR, '-E', 'helper_(?=one)'], env);
      assert.match(lookaheadOut, /py_oneline_span\.py:3/);
      assert.match(lookaheadOut, /py_oneline_span\.py:8/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1: refs supports -C/-A/-B context hunks, -l/--files, and -c/--count summaries', () => {
    const env = { MOUSEPEEK_STATE_DIR: tmpState };

    const ctxOut = runCli(['refs', '--root', FIX_DIR, '-C2', 'fetchRecord'], env);
    assert.match(ctxOut, /ts_arrow_generics\.ts-1-/);
    assert.match(ctxOut, /ts_arrow_generics\.ts:3\s+\[fetchRecord\]/);
    assert.match(ctxOut, /ts_arrow_generics\.ts-4-/);
    assert.match(ctxOut, /\n--\n/);
    assert.match(ctxOut, /ts_arrow_generics\.ts:10\s+\[AuthService::refresh\]/);
    assert.match(ctxOut, /\[C=2\]/);

    const filesOut = runCli(['refs', '--root', FIX_DIR, '-l', 'helper_one'], env);
    assert.match(filesOut, /^py_oneline_span\.py$/m);
    assert.match(filesOut, /\[files\]/);

    const countOut = runCli(['refs', '--root', FIX_DIR, '-c', '--code-only', 'helper_one'], env);
    assert.match(countOut, /py_oneline_span\.py:2\s+\[product\]/);
    assert.match(countOut, /\[code-only, count\]/);
  });

  it('P1: refs --defs, --kind, and transitive + import-alias --subclasses resolve AST hierarchy', () => {
    const env = { MOUSEPEEK_STATE_DIR: tmpState };

    const defsOut = runCli(['refs', '--root', FIX_DIR, '--defs', '--kind', 'class', 'AuthService'], env);
    assert.match(defsOut, /ts_arrow_generics\.ts:\d+-\d+\s+\[class\]\s+AuthService : BaseService, IRefreshable/);
    assert.doesNotMatch(defsOut, /AuthService::refresh/);

    // Same-file 2-hop C++ hierarchy: BaseAlgo -> FastDetector -> ImplDetector
    const cppSub = runCli(['refs', '--root', FIX_DIR, '--subclasses', 'BaseAlgo'], env);
    assert.match(cppSub, /demo::FastDetector : BaseAlgo/);
    assert.match(cppSub, /demo::ImplDetector : FastDetector\s+\(via FastDetector\)/);

    // Rust trait impl discovery via --subclasses
    const rustSub = runCli(['refs', '--root', FIX_DIR, '--subclasses', 'Handler'], env);
    assert.match(rustSub, /rust_impl_where_macro\.rs:\d+-\d+\s+\[impl\]\s+Engine/);

    // Cross-file Python transitive + import-alias inheritance (`import Child as BaseChild`)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-p1-sub-'));
    try {
      fs.writeFileSync(path.join(dir, 'base.py'), [
        'class Compiler:',
        '    pass',
        'class InsertCompiler(Compiler):',
        '    pass',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'backend.py'), [
        'from base import InsertCompiler as BaseInsertCompiler',
        'class InsertCompiler(BaseInsertCompiler):',
        '    def run(self):',
        '        return 1',
        ''
      ].join('\n'));

      const subOut = runCli(['refs', '--root', dir, '--subclasses', 'Compiler'], env);
      assert.match(subOut, /base\.py:3-4\s+\[class\]\s+InsertCompiler : Compiler/);
      assert.match(subOut, /backend\.py:2-4\s+\[class\]\s+InsertCompiler : BaseInsertCompiler\s+\(via InsertCompiler\)/);

      // Scoped --path must still discover transitive subclasses whose intermediate ancestor lives outside --path
      fs.mkdirSync(path.join(dir, 'backends'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'backends', 'pg.py'), [
        'from base import InsertCompiler as BaseInsertCompiler',
        'class PgInsertCompiler(BaseInsertCompiler):',
        '    pass',
        ''
      ].join('\n'));
      const scopedSub = runCli(['refs', '--root', dir, '--subclasses', 'Compiler', '--path', 'backends'], env);
      assert.match(scopedSub, /backends\/pg\.py:2-3\s+\[class\]\s+PgInsertCompiler : BaseInsertCompiler\s+\(via InsertCompiler\)/);
      assert.doesNotMatch(scopedSub, /base\.py:/);

      // Scoped `as` alias extraction must NOT mistake TS type casts (`expr as FakeAlias`) for import aliases,
      // while cross-file C++ `using MyBase = Compiler;` MUST propagate to subclasses in other files.
      fs.writeFileSync(path.join(dir, 'ts_cast.ts'), [
        'class FakeAlias {}',
        'export function castOnly(v: unknown) { return v as FakeAlias; }',
        'export function misleadingCast(Compiler: any) { return Compiler as FakeAlias; }',
        'export class UnrelatedChild extends FakeAlias {}',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'cpp_alias.hpp'), [
        'class Compiler {};',
        'using MyBase = Compiler;',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'cpp_sub.hpp'), [
        '#include "cpp_alias.hpp"',
        'class CppSubCompiler : public MyBase {};',
        ''
      ].join('\n'));

      const crossAliasOut = runCli(['refs', '--root', dir, '--subclasses', 'Compiler'], env);
      assert.match(crossAliasOut, /cpp_sub\.hpp:2\s+\[class\]\s+CppSubCompiler : MyBase\s+\(via MyBase\)/);
      assert.doesNotMatch(crossAliasOut, /UnrelatedChild/, 'TS `as` type cast must not produce a fake import alias');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1: find skeleton and find body lazy-init a base session without prior find start', () => {
    const freshState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-p1-lazy-'));
    const env = { MOUSEPEEK_STATE_DIR: freshState };
    try {
      const skelOut = runCli(['find', 'skeleton', '--root', FIX_DIR, '--session', 'direct', '--no-inline', 'ts_arrow_generics.ts'], env);
      assert.match(skelOut, /AuthService::refresh/);

      const bodyOut = runCli(['find', 'body', '--root', FIX_DIR, '--session', 'direct', 'ts_arrow_generics.ts::AuthService::refresh'], env);
      assert.match(bodyOut, /fetchRecord<string>\(token\)/);

      const limOut = runCli(['find', 'limits', '--root', FIX_DIR, '--session', 'direct'], env);
      assert.match(limOut, /skeleton 1\/2, body 1\/3/);
    } finally {
      fs.rmSync(freshState, { recursive: true, force: true });
    }
  });
});

describe('P2: Persistent stdio MCP server mode', () => {
  const tmpMcpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-mcp-test-'));

  after(() => {
    fs.rmSync(tmpMcpState, { recursive: true, force: true });
  });

  it('serves initialize, tools/list, tools/call (NDJSON), and survives tool errors without exiting', async () => {
    const child = spawn(process.execPath, [CLI_PATH, 'mcp', '--root', FIX_DIR], {
      env: { ...process.env, MOUSEPEEK_STATE_DIR: tmpMcpState },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mousepeek_peek', arguments: { targets: ['AuthService::refresh'] } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mousepeek_refs', arguments: { subclasses: ['BaseAlgo'] } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'mousepeek_refs', arguments: {} } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'mousepeek_skeleton', arguments: { files: ['go_receiver_method.go'], noInline: true, session: 'mcp1' } } }
    ];

    const stdout = await new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d.toString('utf8'); });
      child.stderr.on('data', d => { err += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) reject(new Error(`MCP exited ${code}: ${err}`));
        else resolve(out);
      });
      child.stdin.write(requests.map(r => JSON.stringify(r)).join('\n') + '\n');
      child.stdin.end();
    });

    const responses = stdout.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    const byId = new Map(responses.map(r => [r.id, r]));

    assert.equal(byId.get(1)?.result?.serverInfo?.name, 'mousepeek');
    assert.deepEqual(byId.get(2)?.result, {});
    const toolNames = byId.get(3)?.result?.tools?.map(t => t.name) || [];
    assert.deepEqual(toolNames, [
      'mousepeek_start',
      'mousepeek_skeleton',
      'mousepeek_peek',
      'mousepeek_body',
      'mousepeek_refs',
      'mousepeek_changed'
    ]);
    assert.match(byId.get(4)?.result?.content?.[0]?.text || '', /AuthService::refresh/);
    assert.match(byId.get(5)?.result?.content?.[0]?.text || '', /demo::ImplDetector : FastDetector/);
    assert.equal(byId.get(6)?.result?.isError, true, 'invalid tool args must return isError without crashing server');
    assert.match(byId.get(7)?.result?.content?.[0]?.text || '', /Server::Handle/);
  });

  it('supports Content-Length framed JSON-RPC stdio transport', async () => {
    const mcpBin = path.join(REPO_ROOT, 'tools', 'mcp-server.mjs');
    const child = spawn(process.execPath, [mcpBin, '--root', FIX_DIR], {
      env: { ...process.env, MOUSEPEEK_STATE_DIR: tmpMcpState },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const frame = (obj) => {
      const s = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(s, 'utf8')}\r\n\r\n${s}`;
    };

    const rawOut = await new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d.toString('utf8'); });
      child.stderr.on('data', d => { err += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) reject(new Error(`MCP exited ${code}: ${err}`));
        else resolve(out);
      });
      child.stdin.write(
        frame({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }) +
        frame({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'mousepeek_refs', arguments: { words: ['helper_one'], codeOnly: true, countOnly: true } } })
      );
      child.stdin.end();
    });

    assert.match(rawOut, /Content-Length:\s*\d+/i);
    assert.match(rawOut, /py_oneline_span\.py:2\s+\[product\]/);
  });

  it('accepts Content-Length framed messages when Content-Type header precedes Content-Length', async () => {
    const mcpBin = path.join(REPO_ROOT, 'tools', 'mcp-server.mjs');
    const child = spawn(process.execPath, [mcpBin, '--root', FIX_DIR], {
      env: { ...process.env, MOUSEPEEK_STATE_DIR: tmpMcpState },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const frameWithContentTypeFirst = (obj) => {
      const s = JSON.stringify(obj);
      return `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(s, 'utf8')}\r\n\r\n${s}`;
    };

    const rawOut = await new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d.toString('utf8'); });
      child.stderr.on('data', d => { err += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) reject(new Error(`MCP exited ${code}: ${err}`));
        else resolve(out);
      });
      child.stdin.write(
        frameWithContentTypeFirst({ jsonrpc: '2.0', id: 20, method: 'initialize', params: {} }) +
        frameWithContentTypeFirst({ jsonrpc: '2.0', id: 21, method: 'ping' })
      );
      child.stdin.end();
    });

    assert.match(rawOut, /Content-Length:\s*\d+/i);
    assert.match(rawOut, /"id":20.*"name":"mousepeek"/);
    assert.match(rawOut, /"id":21.*"result":\{\}/);
  });

  it('keeps AST cache warm in memory across calls and immediately reflects file edits on disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-mcp-live-'));
    const prevEnv = process.env.MOUSEPEEK_STATE_DIR;
    process.env.MOUSEPEEK_STATE_DIR = tmpMcpState;
    try {
      const f = path.join(dir, 'sample.py');
      fs.writeFileSync(f, 'def alpha():\n    return 1\n');
      const cacheByRoot = new Map();

      const r1 = await callMcpTool('mousepeek_skeleton', { files: ['sample.py'], noInline: true, session: 'edit-check' }, { defaultRoot: dir, cacheByRoot });
      assert.match(r1, /\balpha\b/);
      assert.doesNotMatch(r1, /\bbeta_added\b/);

      // Edit file on disk (size changes -> sig invalidates automatically in persistent cache)
      fs.writeFileSync(f, 'def alpha():\n    return 1\n\ndef beta_added(x):\n    return x + 1\n');
      const r2 = await callMcpTool('mousepeek_skeleton', { files: ['sample.py'], noInline: true, session: 'edit-check' }, { defaultRoot: dir, cacheByRoot });
      assert.match(r2, /\bbeta_added\b/);

      // MCP body calls must not trip CLI's 3/5-round refusal when an agent batches >5 parallel calls
      for (let i = 0; i < 6; i++) {
        const rb = await callMcpTool('mousepeek_body', { targets: ['sample.py::alpha'], session: 'edit-check' }, { defaultRoot: dir, cacheByRoot });
        assert.match(rb, /return 1/);
      }
    } finally {
      if (prevEnv === undefined) delete process.env.MOUSEPEEK_STATE_DIR;
      else process.env.MOUSEPEEK_STATE_DIR = prevEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Offline 4-way BypassGuard analyzer', () => {
  it('routes findings into PARSER_QUERY_MISS, RANKING_BUDGET_CAP, MISSING_CLI_CAPABILITY, and AGENT_HABIT', () => {
    const events = [
      { idx: 1, kind: 'read_file', path: 'mousepeek/rules/workflows/locate.md', start: 1, end: 56 },
      { idx: 2, kind: 'run_command', cmd: 'node mousepeek.mjs peek Foo::bar', out: '## peek Foo::bar\n  (symbol not found; cross-check with `mousepeek refs Foo::bar`)', exitCode: 0 },
      { idx: 3, kind: 'run_command', cmd: 'rg "Foo::bar" src/', out: 'src/foo.cpp:10', exitCode: 0 },
      { idx: 4, kind: 'run_command', cmd: 'node mousepeek.mjs refs write', out: '# refs write: 200 lines (12 files) | showing top 50 lines within 8500-char budget', exitCode: 0 },
      { idx: 5, kind: 'run_command', cmd: 'node mousepeek.mjs find body a b', out: 'body limit reached: max 3 rounds (base mode, already used 3).', exitCode: 2 },
      { idx: 6, kind: 'run_command', cmd: 'node mousepeek.mjs refs -E "bad["', out: 'Invalid regex pattern (bad[): Unterminated character class', exitCode: 2 },
      { idx: 7, kind: 'read_file', path: 'src/other.cpp', start: 1, end: 40 }
    ];
    const res = analyzeEvents(events, 'synthetic');
    assert.equal(res.counts.PARSER_QUERY_MISS, 2);
    assert.equal(res.counts.RANKING_BUDGET_CAP, 2);
    assert.equal(res.counts.MISSING_CLI_CAPABILITY, 0);
    assert.equal(res.counts.AGENT_HABIT, 2);
  });
});

describe('Indirect dispatch, FFI/macro registration & dynamic callees (v0.4.0)', () => {
  it('C/C++ function-pointer table & macro registration do not collapse under (top-level) and report indirect 2', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v04-cpp-'));
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v04-st-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'quants.cpp'), [
        'float vec_dot_q4_K(const float* a, const float* b, int n) {',
        '  float s = 0.0f;',
        '  for (int i = 0; i < n; ++i) s += a[i] * b[i];',
        '  return s;',
        '}',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'registry.cpp'), [
        'struct traits_t { float (*vec_dot)(const float*, const float*, int); };',
        'static const traits_t table[] = { { .vec_dot = vec_dot_q4_K } };',
        'REGISTER_DISPATCH(dot_stub, &vec_dot_q4_K);',
        ''
      ].join('\n'));

      const out = runCli(['peek', 'vec_dot_q4_K', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(out, /### Indirect registrations & bindings \(runtime-dispatched\)/);
      assert.match(out, /\[table-ref\]/);
      assert.match(out, /\[macro-reg\]/);
      assert.match(out, /callers product 2 \(direct 0, indirect 2\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('Python registry & Pybind11 FFI bindings surface as [table-ref] and [ffi-bind] in both peek and changed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v04-ffi-'));
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v04-st2-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      const pyOp = path.join(dir, 'src', 'rms.py');
      fs.writeFileSync(pyOp, [
        'def rms_forward(x, eps=1e-5):',
        '    return x * eps',
        '',
        'OPS = {}',
        'OPS["rms"] = rms_forward',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'bindings.cpp'), [
        'void bind_ops(py::module_& m) {',
        '  m.def("rms_forward", &rms_forward);',
        '}',
        ''
      ].join('\n'));

      // Initialize git repo and commit baseline, then edit rms_forward to test `changed`
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

      const peekOut = runCli(['peek', 'rms_forward', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(peekOut, /\[table-ref\]/);
      assert.match(peekOut, /\[ffi-bind\]/);
      assert.match(peekOut, /callers product 2 \(direct 0, indirect 2\)/);

      // Edit rms_forward body and run `mousepeek changed`
      fs.writeFileSync(pyOp, [
        'def rms_forward(x, eps=1e-6):',
        '    return (x + 1.0) * eps',
        '',
        'OPS = {}',
        'OPS["rms"] = rms_forward',
        ''
      ].join('\n'));
      const changedOut = runCli(['changed', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(changedOut, /\[table-ref\]/);
      assert.match(changedOut, /\[ffi-bind\]/);
      assert.match(changedOut, /indirect 2/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('emits outbound # dynamic-callees for traits->vec_dot / REGISTRY[op] and ## token-paste 0-caller uncertainty guard', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v04-dyn-'));
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v04-st3-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'dispatch.cpp'), [
        '#define CALL_OP(x) op_##x()',
        '',
        'float forward_mul_mat(const traits_t* traits, const float* a, const float* b, int n) {',
        '  return traits->vec_dot(a, b, n);',
        '}',
        '',
        'int op_add() {',
        '  return 42;',
        '}',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'py_dispatch.py'), [
        'def dispatch_op(REGISTRY, op, x):',
        '    return REGISTRY[op](x)',
        ''
      ].join('\n'));

      const cppDyn = runCli(['peek', 'forward_mul_mat', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(cppDyn, /# dynamic-callees:.*traits->vec_dot/);

      const pyDyn = runCli(['peek', 'dispatch_op', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(pyDyn, /# dynamic-callees:.*REGISTRY\[op\]/);

      const pasteWarn = runCli(['peek', 'op_add', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(pasteWarn, /# uncertainty: 0 static callers, but token-pasting\/X-macro patterns/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('v0.4.1 micro-fix: excludes header prototypes/sibling defs, tags C casts & m.impl, and detects chained dynamic-callees', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v041-'));
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v041-st-'));
    try {
      fs.mkdirSync(path.join(dir, 'src', 'arch', 'x86'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'quants.h'), [
        '#pragma once',
        'void quantize_row_q4_K(const float* x, void* y, int k);',
        'void dequantize_row_q4_K(const void* x, float* y, int k);',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'quants.c'), [
        '#include "quants.h"',
        'void quantize_row_q4_K(const float* x, void* y, int k) {',
        '  (void)x; (void)y; (void)k;',
        '}',
        'void dequantize_row_q4_K(const void* x, float* y, int k) {',
        '  (void)x; (void)y; (void)k;',
        '}',
        ''
      ].join('\n'));
      // Sibling arch-specific definition (must NOT be counted as a direct caller!)
      fs.writeFileSync(path.join(dir, 'src', 'arch', 'x86', 'quants.c'), [
        '#include "../../quants.h"',
        'void quantize_row_q4_K(const float* x, void* y, int k) {',
        '  (void)x; (void)y; (void)k;',
        '}',
        ''
      ].join('\n'));
      // C-cast table registration + multiline TORCH_LIBRARY_IMPL m.impl + chained dynamic callees
      fs.writeFileSync(path.join(dir, 'src', 'registry.cpp'), [
        '#include "quants.h"',
        'typedef void (*ggml_to_float_t)(const void*, float*, int);',
        'struct traits_entry { ggml_to_float_t to_float; void (*from_float_ref)(const float*, void*, int); };',
        'static const traits_entry TYPE_TABLE[] = {',
        '  {',
        '    .to_float = (ggml_to_float_t) dequantize_row_q4_K,',
        '    .from_float_ref = quantize_row_q4_K,',
        '  }',
        '};',
        'void register_torch(auto& m) {',
        '  m.impl("quantize_q4_K", TORCH_FN(quantize_row_q4_K));',
        '}',
        'size_t run_dispatch(const traits_entry* type_traits, const traits_entry* (*fn)(void), auto* buft, const void* x, float* y, int k) {',
        '  type_traits->to_float(x, y, k);',
        '  fn()->from_float_ref(y, (void*)x, k);',
        '  return buft->iface.get_alloc_size(buft, k);',
        '}',
        ''
      ].join('\n'));

      const qOut = runCli(['peek', 'src/quants.c::quantize_row_q4_K', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      // Must NOT count quants.h prototype or arch/x86/quants.c sibling definition as direct callers!
      assert.match(qOut, /callers product 2 \(direct 0, indirect 2\)/);
      assert.match(qOut, /\[table-ref\]/);
      assert.match(qOut, /\[ffi-bind\]/);
      assert.doesNotMatch(qOut, /quants\.h:2/);
      assert.doesNotMatch(qOut, /arch\/x86\/quants\.c/);

      const dqOut = runCli(['peek', 'src/quants.c::dequantize_row_q4_K', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(dqOut, /callers product 1 \(direct 0, indirect 1\)/);
      assert.match(dqOut, /\[table-ref\]/);

      const dynOut = runCli(['peek', 'run_dispatch', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(dynOut, /# dynamic-callees:.*type_traits->to_float/);
      assert.match(dynOut, /# dynamic-callees:.*fn\(\)->from_float_ref/);
      assert.match(dynOut, /# dynamic-callees:.*buft->iface\.get_alloc_size/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('v0.5.0 3-tier callees: protects 14-symbol cap from 12 obs sinks, lists compute spine in execution order, tags [state/cache], and restores [obs] with --all-callees', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v05-tier-'));
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v05-st-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      // Project observability helpers (so they resolve if NOT filtered!)
      fs.writeFileSync(path.join(dir, 'src', 'obs.cpp'), [
        'void TORCH_CHECK(bool ok) { (void)ok; }',
        'void LOG_DEBUG(const char* msg) { (void)msg; }',
        'void NVTX_RANGE(const char* name) { (void)name; }',
        ''
      ].join('\n'));
      // 4 compute kernels (deliberately reverse-alphabetical names to verify execution order, NOT alphabetical!)
      fs.writeFileSync(path.join(dir, 'src', 'kernels.cpp'), [
        'float zeta_embed(float x) { return x + 1.0f; }',
        'float mu_rmsnorm(float x) { return x * 0.5f; }',
        'float beta_matmul(float x) { return x * 2.0f; }',
        'float alpha_softmax(float x) { return x; }',
        ''
      ].join('\n'));
      // Frame retention helper
      fs.writeFileSync(path.join(dir, 'src', 'ring.cpp'), [
        'void save_frame_to_ring(float frame) { (void)frame; }',
        ''
      ].join('\n'));
      // Orchestrator starting with 12 obs calls, then retention call, then 4 compute kernels
      fs.writeFileSync(path.join(dir, 'src', 'step.cpp'), [
        'float run_inference_step(float input, bool ok) {',
        '  NVTX_RANGE("step");',
        '  TORCH_CHECK(ok);',
        '  TORCH_CHECK(ok);',
        '  TORCH_CHECK(ok);',
        '  TORCH_CHECK(ok);',
        '  LOG_DEBUG("s1");',
        '  LOG_DEBUG("s2");',
        '  LOG_DEBUG("s3");',
        '  LOG_DEBUG("s4");',
        '  NVTX_RANGE("inner1");',
        '  NVTX_RANGE("inner2");',
        '  LOG_DEBUG("s5");',
        '  float h1 = zeta_embed(input);',
        '  save_frame_to_ring(h1);',
        '  float h2 = mu_rmsnorm(h1);',
        '  float h3 = beta_matmul(h2);',
        '  return alpha_softmax(h3);',
        '}',
        ''
      ].join('\n'));

      const defOut = runCli(['peek', 'run_inference_step', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(defOut, /# filtered-sinks: 12 logging\/assert calls hidden \(pass --all-callees to include\)/);
      assert.doesNotMatch(defOut, /TORCH_CHECK\s+\(src\/obs\.cpp/);
      assert.doesNotMatch(defOut, /LOG_DEBUG\s+\(src\/obs\.cpp/);
      assert.doesNotMatch(defOut, /NVTX_RANGE\s+\(src\/obs\.cpp/);

      // All 4 compute kernels MUST appear in execution order (zeta -> mu -> beta -> alpha), followed by [state/cache]
      const calleeSection = defOut.split('### 1-hop callees')[1].split('# filtered-sinks:')[0];
      const idxZeta = calleeSection.indexOf('zeta_embed');
      const idxMu = calleeSection.indexOf('mu_rmsnorm');
      const idxBeta = calleeSection.indexOf('beta_matmul');
      const idxAlpha = calleeSection.indexOf('alpha_softmax');
      const idxRing = calleeSection.indexOf('save_frame_to_ring');
      assert.ok(idxZeta >= 0 && idxMu > idxZeta && idxBeta > idxMu && idxAlpha > idxBeta,
        `Compute callees must be listed in execution order (zeta -> mu -> beta -> alpha); got:\n${calleeSection}`);
      assert.ok(idxRing > idxAlpha, `Retention helper save_frame_to_ring must appear AFTER compute spine callees; got:\n${calleeSection}`);
      assert.match(calleeSection, /save_frame_to_ring[^\n]*\[state\/cache\]/);

      // --all-callees restores Tier-3 [obs] callees and omits # filtered-sinks footer
      const allOut = runCli(['peek', 'run_inference_step', '--all-callees', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.doesNotMatch(allOut, /# filtered-sinks:/);
      assert.match(allOut, /TORCH_CHECK[^\n]*\[obs\]/);
      assert.match(allOut, /LOG_DEBUG[^\n]*\[obs\]/);
      assert.match(allOut, /NVTX_RANGE[^\n]*\[obs\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('v0.5.1 micro-hardening: keeps math log_softmax, fixes single-line/Allman if guards, demotes GGML_ASSERT(fn()), recognizes int h=fn(), and filters forward prototypes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v051-'));
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v051-st-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      // Header forward prototypes (must NOT cause `(ambiguous 2)` against real definitions!)
      fs.writeFileSync(path.join(dir, 'src', 'ops.h'), [
        '#pragma once',
        'float log_softmax(float x);',
        'void apply_residual(float* buf);',
        'int compute_hash(float x);',
        'int compute_checksum(float x);',
        'void trace_stats(int step);',
        'void dump_allman(int step);',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'ops.cpp'), [
        '#include "ops.h"',
        'float log_softmax(float x) {',
        '  return x - 0.5f;',
        '}',
        'void apply_residual(float* buf) {',
        '  *buf += 1.0f;',
        '}',
        'int compute_hash(float x) {',
        '  return (int)x;',
        '}',
        'int compute_checksum(float x) {',
        '  return (int)(x * 10.0f);',
        '}',
        'void trace_stats(int step) {',
        '  (void)step;',
        '}',
        'void dump_allman(int step) {',
        '  (void)step;',
        '}',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'main.cpp'), [
        '#include "ops.h"',
        'float forward_v051(float* buf, int step, bool debug) {',
        '  if (step % 100 == 0) trace_stats(step);',
        '  apply_residual(buf);',
        '  if (debug)',
        '  {',
        '    dump_allman(step);',
        '  }',
        '  GGML_ASSERT(compute_checksum(*buf) > 0);',
        '  int h=compute_hash(*buf);',
        '  float y = log_softmax(*buf + (float)h);',
        '  return y;',
        '}',
        ''
      ].join('\n'));

      const out = runCli(['peek', 'forward_v051', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      const calleeSec = out.split('### 1-hop callees')[1].split('# filtered-sinks:')[0];
      // Must keep apply_residual, compute_hash (no-space `int h=`), and log_softmax as EXACT spine callees (not ambiguous!)
      assert.match(calleeSec, /apply_residual\s+\(src\/ops\.cpp:/);
      assert.match(calleeSec, /compute_hash\s+\(src\/ops\.cpp:/);
      assert.match(calleeSec, /log_softmax\s+\(src\/ops\.cpp:/);
      assert.doesNotMatch(calleeSec, /ambiguous/);
      // Must hide trace_stats (single-line if), dump_allman (Allman brace), and compute_checksum (inside GGML_ASSERT)
      assert.doesNotMatch(calleeSec, /trace_stats/);
      assert.doesNotMatch(calleeSec, /dump_allman/);
      assert.doesNotMatch(calleeSec, /compute_checksum/);
      assert.match(out, /# filtered-sinks:/);
      // Execution order: apply_residual -> compute_hash -> log_softmax
      assert.ok(
        calleeSec.indexOf('apply_residual') < calleeSec.indexOf('compute_hash') &&
        calleeSec.indexOf('compute_hash') < calleeSec.indexOf('log_softmax'),
        `Expected execution order apply_residual -> compute_hash -> log_softmax; got:\n${calleeSec}`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('v0.5.2 zero-hardcoding guard & custom [callees] sink_patterns in mousepeek.toml', () => {
    const symSrc = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'lib', 'symbols.mjs'), 'utf8');
    const forbiddenRe = /\b(?:GGML_|TORCH_|AT_|SPDLOG_|TRACY_|PYBIND11_|wandb|spdlog|summary_writer)\w*/i;
    const hit = symSrc.match(forbiddenRe);
    assert.equal(hit, null, `tools/lib/symbols.mjs must contain ZERO hardcoded third-party framework prefixes, found: ${hit?.[0]}`);

    // Verify optional [callees] sink_patterns in mousepeek.toml filters project-custom void sinks
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v052-toml-'));
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'mousepeek-v052-st-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'mousepeek.toml'), [
        '[callees]',
        'sink_patterns = ["^emit_custom_span$", "^telemetry_"]'
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'ops.cpp'), [
        'void emit_custom_span(const char* s) { (void)s; }',
        'void telemetry_counter(int n) { (void)n; }',
        'float compute_core(float x) { return x * 2.0f; }',
        'float run_work(float x) {',
        '  emit_custom_span("begin");',
        '  telemetry_counter(1);',
        '  return compute_core(x);',
        '}',
        ''
      ].join('\n'));

      const defOut = runCli(['peek', 'run_work', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(defOut, /# filtered-sinks: 2 logging\/assert calls hidden/);
      assert.match(defOut, /compute_core\s+\(src\/ops\.cpp:/);
      assert.doesNotMatch(defOut, /emit_custom_span\s+\(src\/ops\.cpp:/);
      assert.doesNotMatch(defOut, /telemetry_counter\s+\(src\/ops\.cpp:/);

      const allOut = runCli(['peek', 'run_work', '--all-callees', '--root', dir], { MOUSEPEEK_STATE_DIR: tmpState });
      assert.match(allOut, /emit_custom_span[^\n]*\[obs\]/);
      assert.match(allOut, /telemetry_counter[^\n]*\[obs\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });
});
