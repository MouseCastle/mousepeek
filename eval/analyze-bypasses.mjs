#!/usr/bin/env node
/**
 * Offline 4-Way BypassGuard Analyzer for mousepeek.
 *
 * Scans agent tool-call transcript JSONL logs, detects mousepeek bypasses, empty symbol lookups,
 * span leaks, truncations, and CLI errors, and routes every finding into 4 strict buckets so
 * only verified parser/query misses ever drive `queries/*.scm` updates (anti-overfit guard):
 *
 *   1. PARSER_QUERY_MISS      -> Action: add minimal synthetic fixture + refine `queries/*.scm`
 *   2. RANKING_BUDGET_CAP     -> Action: tune ranking/budget/hints (DO NOT edit `.scm`)
 *   3. MISSING_CLI_CAPABILITY -> Action: review CLI flags/hints (DO NOT bloat `AGENTS.md`)
 *   4. AGENT_HABIT            -> Action: IGNORE (discard noise; never overfit queries or prompts)
 *
 * Usage:
 *   node eval/analyze-bypasses.mjs [--json] <transcript.jsonl> ...
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const RULE_FILE_RE = /(?:mousepeek[\\/]+(?:AGENTS|CLAUDE|GEMINI|rules|templates|checklists))|(?:locate\.md|cli-accelerated\.md|00-core\.md)/i;
const SHELL_GREP_RE = /\b(?:Select-String|rg|ripgrep|grep|findstr|git\s+grep|Get-Content)\b/i;
const MOUSEPEEK_CMD_RE = /mousepeek\.mjs|\bmousepeek\b|\bmpeek\b/i;

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  const s = val.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  return s;
}

export function extractEventsFromJsonl(jsonlPath) {
  const lines = fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    try { rows.push(JSON.parse(line)); } catch { /* skip malformed line */ }
  }

  const events = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
      let j = i + 1;
      for (const tc of row.tool_calls) {
        let out = '';
        let exitCode = 0;
        while (j < rows.length && rows[j].type !== 'GENERIC' && rows[j].type !== 'PLANNER_RESPONSE') j++;
        if (j < rows.length && rows[j].type === 'GENERIC') {
          out = String(rows[j].content || '');
          const ecM = out.match(/Command exited with code (\d+)\./);
          if (ecM) exitCode = Number(ecM[1]);
          j++;
        }
        const name = tc.name || '';
        const args = tc.args || {};
        if (name === 'run_command' || name === 'bash' || name === 'shell') {
          events.push({
            idx: row.step_index ?? i,
            kind: 'run_command',
            cmd: unquoteArg(args.CommandLine || args.command || ''),
            out,
            exitCode
          });
        } else if (name === 'read_file' || name === 'view_file' || name === 'Read') {
          events.push({
            idx: row.step_index ?? i,
            kind: 'read_file',
            path: unquoteArg(args.Path || args.path || args.file_path || ''),
            start: Number(args.StartLine || args.startLine || 1),
            end: Number(args.EndLine || args.endLine || 0),
            out
          });
        }
      }
    } else if (row.kind === 'run_command' || row.kind === 'read_file') {
      events.push({ idx: row.idx ?? i + 1, ...row });
    }
  }
  return events;
}

function parseMousepeekSubcmd(cmd) {
  const m = cmd.match(/mousepeek(?:\.mjs)?\s+(find\s+(?:start|skeleton|body|limits)|peek|refs|changed)\b/i);
  return m ? m[1].toLowerCase().replace(/\s+/g, ' ') : 'other';
}

function detectSkeletonOverlapBug(out) {
  const hits = [];
  const lineRe = /^\s+(\d+)-(\d+)\s+(func|class|struct|method)\s+(\S+)/gm;
  const rows = [];
  let m;
  while ((m = lineRe.exec(out)) !== null) {
    rows.push({ start: +m[1], end: +m[2], kind: m[3], name: m[4] });
  }
  for (let i = 0; i + 1 < rows.length; i++) {
    const a = rows[i];
    const b = rows[i + 1];
    if (a.name === b.name && a.end === b.end) {
      hits.push(`overlapping overload span: ${a.name} (${a.start}-${a.end} & ${b.start}-${b.end})`);
    } else if (a.kind === 'func' && b.kind === 'func' && !b.name.includes('::') && a.end >= b.end && b.start > a.start) {
      hits.push(`1-line func span leak: ${a.name}(${a.start}-${a.end}) swallowed ${b.name}(${b.start}-${b.end})`);
    }
  }
  return hits;
}

export function analyzeEvents(events, label = 'session') {
  const findings = [];
  let mousepeekCalls = 0;
  let lastMp = null;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.kind === 'run_command') {
      const cmd = String(ev.cmd || '');
      const out = String(ev.out || '');
      const exitCode = Number(ev.exitCode || 0);

      if (MOUSEPEEK_CMD_RE.test(cmd)) {
        mousepeekCalls++;
        const sub = parseMousepeekSubcmd(cmd);

        if (exitCode !== 0) {
          const isBudget = /limit reached|accepts at most|output budget|상한|예산|라운드|소진|한도|번까지입니다/i.test(out);
          const isBadUserArg = /Invalid regex pattern|Unknown option|잘못된 정규식|알 수 없는 옵션/i.test(out);
          findings.push({
            idx: ev.idx,
            bucket: isBudget ? 'RANKING_BUDGET_CAP' : (isBadUserArg ? 'AGENT_HABIT' : 'MISSING_CLI_CAPABILITY'),
            signal: `mousepeek ${sub} exited ${exitCode}`,
            detail: out.replace(/[\r\n]+/g, ' ').slice(0, 180)
          });
        } else {
          const missMatches = out.match(/## peek [^\n]+\n\s*\((?:symbol not found|심볼을 찾지 못했습니다)[^\n]*/g);
          if (missMatches) {
            for (const mm of missMatches) {
              findings.push({
                idx: ev.idx,
                bucket: 'PARSER_QUERY_MISS',
                signal: 'peek symbol not found',
                detail: mm.replace(/\s+/g, ' ').slice(0, 180)
              });
            }
          }
          if (sub === 'find skeleton') {
            for (const ov of detectSkeletonOverlapBug(out)) {
              findings.push({
                idx: ev.idx,
                bucket: 'PARSER_QUERY_MISS',
                signal: 'skeleton span leak',
                detail: ov
              });
            }
          }
          if (/showing top \d+ lines|truncated for output budget|top matching file:|출력 예산\([^)]+\)으로 상위|출력 예산으로 본문 축약|최다 매칭 파일:/.test(out)) {
            const hint = (out.match(/(?:# refs[^\n]+|top matching file:[^\n]+|truncated for output budget[^\n]+|최다 매칭 파일:[^\n]+|출력 예산으로[^\n]+)/) || ['truncated'])[0];
            findings.push({
              idx: ev.idx,
              bucket: 'RANKING_BUDGET_CAP',
              signal: `${sub} hit budget/truncation cap`,
              detail: hint.slice(0, 180)
            });
          }
          if (sub === 'refs' && /:\s*0\s*(?:lines\s*\(0 files\)|줄\s*\(0개 파일\))/.test(out) && /-E|--regex/.test(cmd)) {
            findings.push({
              idx: ev.idx,
              bucket: 'AGENT_HABIT',
              signal: 'refs -E regex returned 0 hits',
              detail: cmd.slice(-140)
            });
          }
        }
        lastMp = { idx: ev.idx, sub, cmd, out, exitCode, pos: i };
      } else if (SHELL_GREP_RE.test(cmd)) {
        let bucket = 'AGENT_HABIT';
        let reason = 'shell search without prior mousepeek failure';
        if (lastMp && i - lastMp.pos <= 3) {
          if (/symbol not found|0 lines|찾지 못했|0줄/.test(lastMp.out)) {
            bucket = 'PARSER_QUERY_MISS';
            reason = `shell search fallback after empty ${lastMp.sub}`;
          } else if (/output budget|showing top|truncated|출력 예산|상한|축약/.test(lastMp.out)) {
            bucket = 'RANKING_BUDGET_CAP';
            reason = `shell search fallback after truncated ${lastMp.sub}`;
          } else if (lastMp.exitCode !== 0) {
            bucket = 'MISSING_CLI_CAPABILITY';
            reason = `shell search fallback after ${lastMp.sub} error`;
          }
        }
        findings.push({
          idx: ev.idx,
          bucket,
          signal: 'shell grep/read bypass',
          detail: `${reason} | ${cmd.slice(0, 140)}`
        });
      }
    } else if (ev.kind === 'read_file') {
      const p = String(ev.path || '');
      if (RULE_FILE_RE.test(p)) continue;
      let bucket = 'AGENT_HABIT';
      let reason = `raw read_file (${ev.end ? (ev.end - ev.start + 1) + ' lines' : 'full'})`;
      if (lastMp && i - lastMp.pos <= 3) {
        const base = path.basename(p);
        if (lastMp.out.includes(base) && /output budget|truncated|showing top|출력 예산|축약|상한/.test(lastMp.out)) {
          bucket = 'RANKING_BUDGET_CAP';
          reason = `read_file after ${lastMp.sub} truncated ${base}`;
        } else if (/symbol not found|찾지 못했/.test(lastMp.out)) {
          bucket = 'PARSER_QUERY_MISS';
          reason = `read_file after ${lastMp.sub} missed symbol`;
        }
      }
      findings.push({
        idx: ev.idx,
        bucket,
        signal: 'raw read_file bypass',
        detail: `${reason} -> ${p}`
      });
    }
  }

  const counts = {
    PARSER_QUERY_MISS: 0,
    RANKING_BUDGET_CAP: 0,
    MISSING_CLI_CAPABILITY: 0,
    AGENT_HABIT: 0
  };
  for (const f of findings) counts[f.bucket]++;
  return { label, totalEvents: events.length, mousepeekCalls, counts, findings };
}

function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const files = argv.filter(a => a !== '--json');
  if (!files.length) {
    console.error('Usage: node eval/analyze-bypasses.mjs [--json] <transcript.jsonl> ...');
    process.exit(2);
  }

  const sessions = [];
  const totals = { PARSER_QUERY_MISS: 0, RANKING_BUDGET_CAP: 0, MISSING_CLI_CAPABILITY: 0, AGENT_HABIT: 0 };
  for (const f of files) {
    const label = path.basename(f) === 'transcript.jsonl'
      ? path.basename(path.dirname(path.dirname(path.dirname(f))))
      : path.basename(f);
    const res = analyzeEvents(extractEventsFromJsonl(f), label);
    sessions.push(res);
    for (const k of Object.keys(totals)) totals[k] += res.counts[k];
  }

  if (asJson) {
    console.log(JSON.stringify({ totals, sessions }, null, 2));
    return;
  }

  for (const res of sessions) {
    console.log(`\n=== ${res.label} (events=${res.totalEvents}, mousepeek=${res.mousepeekCalls}) ===`);
    console.log('Counts:', res.counts);
    for (const item of res.findings) {
      console.log(`  [step ${item.idx}] [${item.bucket}] ${item.signal}: ${item.detail}`);
    }
  }
  console.log('\n=== ANTI-OVERFIT GUARD SUMMARY ===');
  console.log('Totals:', totals);
  console.log('  -> Eligible for queries/*.scm + fixtures (PARSER_QUERY_MISS):', totals.PARSER_QUERY_MISS);
  console.log('  -> Route to ranking/budget tuning (NO .scm edits):', totals.RANKING_BUDGET_CAP);
  console.log('  -> Route to CLI flag/hint review (NO AGENTS.md bloat):', totals.MISSING_CLI_CAPABILITY);
  console.log('  -> Discarded noise (AGENT_HABIT):', totals.AGENT_HABIT);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) main();
