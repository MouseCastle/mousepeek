import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Single canonical anchor to `tools/` (or exported `scripts/`)
export const TOOLS_DIR = path.resolve(__dirname, '..');

export const MODES = {
  base: { skeleton: 10, body: 15, skeletonRounds: 2, bodyRounds: 3 },
  wide: { skeleton: 20, body: 30, skeletonRounds: 4, bodyRounds: 5 }
};

export const LISTED_DOCS = 30;
export const BODY_LINES = 160;
export const INLINE_SHORT_LINES = 80;
export const TREE_CHAR_BUDGET = 4800;
export const MAX_PEEK_TARGETS = 15;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const OUTPUT_MAX_CHARS = 8500;
export const PEEK_MAX_CHARS = OUTPUT_MAX_CHARS;
export const MAX_TARGETED_DEF_FILES = 90;
export const MAX_CALLER_AST_FILES = 60;

export const CLASS_OUTLINE_THRESHOLD = 60;
export const CLASS_OUTLINE_HEAD_LINES = 24;
export const CLASS_OUTLINE_MAX_MEMBERS = 30;

export const GENERATED_FILE_RE = /(?:^|\/)(?:.*\.(?:pb|generated|gen|g|min)\.[^/]+|.*(?:_generated|_pb2)\.[^/]+|(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|uv\.lock))$/i;

export const DEFAULT_EXCLUDE_DIRS = new Set([
  '.git', '.hg', '.svn', '.vs', '.idea', '.vscode', '.mousepeek',
  'node_modules', 'bower_components', 'dist', 'build', 'out', 'target',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv',
  'coverage', 'x64', 'Win32', 'Debug', 'Release', 'ipch'
]);

// Excluded only at repository root so test/external/ or src/vendor/ are never hidden
export const TOP_LEVEL_EXCLUDE_DIRS = new Set([
  'vendor', 'third_party', 'ThirdParty', 'external'
]);

export const DEFAULT_TEST_GLOBS = [
  'tests/**', 'test/**', '**/tests/**', '**/test/**', '**/__tests__/**',
  '**/*_test.*', '**/test_*.*', '**/*.test.*', '**/*.spec.*'
];

export const CALL_IGNORE = new Set([
  'if', 'else', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'alignof',
  'decltype', 'typeof', 'new', 'delete', 'throw', 'super', 'this', 'self', 'cls',
  'assert', 'static_assert', 'print', 'len', 'str', 'int', 'float', 'bool', 'list',
  'dict', 'set', 'tuple', 'range', 'enumerate', 'zip', 'map', 'filter', 'min', 'max',
  'sum', 'any', 'all', 'isinstance', 'hasattr', 'getattr', 'setattr', 'open', 'type',
  'require', 'import', 'console', 'log', 'error', 'warn', 'push', 'pop', 'join',
  'split', 'slice', 'trim', 'match', 'replace', 'test', 'get', 'has', 'add', 'size',
  'empty', 'begin', 'end', 'find', 'insert', 'erase', 'clear', 'resize', 'reserve',
  'move', 'forward', 'make_shared', 'make_unique', 'static_cast', 'reinterpret_cast',
  'const_cast', 'dynamic_cast', 'std'
]);

export const CODE_EXTENSIONS = new Set([
  '.py', '.pyi',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx', '.inl', '.cu', '.cuh',
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.go', '.rs', '.java', '.cs', '.kt', '.kts'
]);

export const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.proto', '.cmake',
  '.toml', '.yaml', '.yml', '.json', '.sql', '.graphql'
]);

export const DOC_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc', '.org'
]);

export const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff', '.avif', '.heic', '.psd', '.ai',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.zst', '.lz4',
  '.wasm', '.exe', '.dll', '.so', '.dylib', '.a', '.lib', '.o', '.obj', '.pdb', '.node',
  '.class', '.jar', '.war', '.pyc', '.pyo', '.beam', '.rlib', '.rmeta',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.avi', '.mov', '.mkv', '.flac', '.webm',
  '.bin', '.dat', '.db', '.sqlite', '.sqlite3', '.npy', '.npz', '.pt', '.pth', '.onnx', '.gguf', '.safetensors', '.parquet',
  '.dmg', '.iso', '.apk', '.ipa', '.icns', '.cur'
]);

export const SPECIAL_FILENAMES = new Set(['CMakeLists.txt', 'Makefile', 'Dockerfile']);

export const EXT_TO_LANG = new Map([
  ['.c', 'c'],
  ['.h', 'cpp'],
  ['.cc', 'cpp'], ['.cpp', 'cpp'], ['.cxx', 'cpp'],
  ['.hpp', 'cpp'], ['.hh', 'cpp'], ['.hxx', 'cpp'], ['.inl', 'cpp'], ['.cu', 'cpp'], ['.cuh', 'cpp'],
  ['.py', 'python'], ['.pyi', 'python'],
  ['.js', 'javascript'], ['.jsx', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'],
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'],
  ['.tsx', 'tsx'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.java', 'java'],
  ['.cs', 'c_sharp'],
  ['.kt', 'kotlin'], ['.kts', 'kotlin']
]);

export const MD_EXTS = new Set(['.md', '.markdown', '.mdx']);

export function isCodeFile(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  return CODE_EXTENSIONS.has(ext);
}

export function isDocFile(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  return DOC_EXTENSIONS.has(ext);
}

export function isLikelyBinaryFile(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

export function isSupportedFile(relPath) {
  const base = path.posix.basename(relPath);
  if (SPECIAL_FILENAMES.has(base)) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return CODE_EXTENSIONS.has(ext) || TEXT_EXTENSIONS.has(ext);
}

export function langKeyForFile(relPath) {
  const ext = path.posix.extname(relPath || '').toLowerCase();
  return EXT_TO_LANG.get(ext) || null;
}

let cachedQueriesDir = null;
export function resolveQueriesDir() {
  if (cachedQueriesDir) return cachedQueriesDir;
  const candidates = [
    path.resolve(TOOLS_DIR, '..', 'queries'),
    path.join(TOOLS_DIR, 'queries')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      cachedQueriesDir = dir;
      return dir;
    }
  }
  throw new Error(`mousepeek queries/ directory not found (checked: ${candidates.join(', ')})`);
}

/**
 * Compute cache schema fingerprint across AST facade, AST helper modules (`lib/ast-*.mjs`),
 * and all `queries/*.scm` so any extractor, macro-masker, or query change auto-invalidates caches.
 */
export function computeCacheSchemaVersion() {
  const h = crypto.createHash('sha1').update('v6');
  try {
    const astFacade = path.join(TOOLS_DIR, '_ast.mjs');
    if (fs.existsSync(astFacade)) h.update(fs.readFileSync(astFacade));

    const libDir = path.join(TOOLS_DIR, 'lib');
    if (fs.existsSync(libDir)) {
      for (const f of fs.readdirSync(libDir).filter(x => /^ast-.*\.mjs$/.test(x)).sort()) {
        h.update(f);
        h.update(fs.readFileSync(path.join(libDir, f)));
      }
    }

    for (const qDir of [path.resolve(TOOLS_DIR, '..', 'queries'), path.join(TOOLS_DIR, 'queries')]) {
      if (!fs.existsSync(qDir)) continue;
      for (const f of fs.readdirSync(qDir).filter(x => x.endsWith('.scm')).sort()) {
        h.update(f);
        h.update(fs.readFileSync(path.join(qDir, f)));
      }
      break;
    }
  } catch { /* fallback to base version */ }
  return `6-${h.digest('hex').slice(0, 10)}`;
}

export const CACHE_SCHEMA_VERSION = computeCacheSchemaVersion();
