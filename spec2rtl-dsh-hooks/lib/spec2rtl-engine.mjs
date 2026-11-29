/**
 * Spec2RTL-Agent Workflow Engine for DeepSeek Harness (dsh)
 *
 * Implements the 4-stage hardware code generation pipeline from
 * "Spec2RTL-Agent: Automated Hardware Code Generation from Complex
 * Specifications Using LLM Agent Systems" (arXiv:2506.13905v2):
 *   1. Iterative Understanding & Reasoning (Summarization -> Decomposition -> Info Dictionary)
 *   2. Progressive Coding & Prompt Optimization (Pseudocode -> Python -> C++)
 *   3. Adaptive Reflection (4-choice root-cause routing + self-limiting human escalation)
 *   4. Code Optimization & HLS Conversion (HLS-compatible C++ -> RTL)
 *
 * Designed for @deepseek-ai/dsh-hooks-claude-code (>=0.2.2-rc.5) and native Cordis plugins.
 */

import fs from 'node:fs';
import path from 'node:path';

export const STATE_DIR_NAME = '.spec2rtl';
export const STATE_FILE_NAME = 'state.json';
export const LESSONS_FILE_NAME = 'prompt_lessons.json';
export const TRACE_FILE_NAME = 'trace.jsonl';

export const PHASES = {
  UNDERSTANDING: 'understanding',
  CODING: 'coding',
  REFLECTION: 'reflection',
  HLS_CONVERSION: 'hls_conversion',
  COMPLETED: 'completed',
};

export const TARGET_FLOWS = {
  HLS_CPP: 'hls_cpp',
  NATIVE_SV: 'native_sv',
  DUAL: 'dual',
};

export function resolveTargetFlow(raw) {
  const v = String(raw || process.env.SPEC2RTL_TARGET_FLOW || '').trim().toLowerCase();
  if (v === TARGET_FLOWS.NATIVE_SV || v === 'sv' || v === 'verilog') return TARGET_FLOWS.NATIVE_SV;
  if (v === TARGET_FLOWS.DUAL) return TARGET_FLOWS.DUAL;
  return TARGET_FLOWS.HLS_CPP;
}

const FILE_MUTATION_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
const SHELL_TOOLS = new Set(['bash', 'pwsh']);
const EDA_TOOL_NAMES = new Set(['python_golden_test', 'cpp_diff_test', 'rtl_lint', 'rtl_sim', 'yosys_synth']);

export function createDefaultState(cwd = process.cwd(), specPath = '', targetFlow = undefined) {
  return {
    version: 2,
    workspace: cwd,
    spec_path: specPath,
    target_flow: resolveTargetFlow(targetFlow),
    contract_locked: false,
    phase: PHASES.UNDERSTANDING,
    artifacts: {
      summaries_path: '.spec2rtl/summaries.md',
      summaries_ready: false,
      plan_path: '.spec2rtl/plan.json',
      plan_ready: false,
      dictionary_path: '.spec2rtl/info_dictionary.json',
      dictionary_ready: false,
    },
    active_subfunction: null,
    subfunctions: [],
    hls: {
      optimized_cpp_path: null,
      code_optimized: false,
      hls_verified: false,
      rtl_output_dir: 'rtl_out',
    },
    reflection: {
      consecutive_failures: 0,
      stop_block_count: 0,
      max_auto_retries: 4,
      max_stop_blocks: 3,
      last_choice: null,
      awaiting_human: false,
      escalation_count: 0,
      last_error_summary: null,
      cross_audit_recommended: false,
    },
    metrics: {
      total_coding_attempts: 0,
      human_interventions: 0,
    },
    updated_at: new Date().toISOString(),
  };
}

export function getSpec2RtlPaths(cwd) {
  const dir = path.join(cwd, STATE_DIR_NAME);
  return {
    dir,
    statePath: path.join(dir, STATE_FILE_NAME),
    lessonsPath: path.join(dir, LESSONS_FILE_NAME),
    tracePath: path.join(dir, TRACE_FILE_NAME),
    summariesPath: path.join(dir, 'summaries.md'),
    planPath: path.join(dir, 'plan.json'),
    dictionaryPath: path.join(dir, 'info_dictionary.json'),
  };
}

export function ensureSpec2RtlDir(cwd) {
  const paths = getSpec2RtlPaths(cwd);
  if (!fs.existsSync(paths.dir)) {
    fs.mkdirSync(paths.dir, { recursive: true });
  }
  return paths;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function loadState(cwd) {
  const paths = getSpec2RtlPaths(cwd);
  if (!fs.existsSync(paths.statePath)) {
    return createDefaultState(cwd);
  }
  try {
    const raw = fs.readFileSync(paths.statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return createDefaultState(cwd);
    }
    const defaults = createDefaultState(cwd);
    const validPhases = new Set(Object.values(PHASES));
    return {
      ...defaults,
      ...parsed,
      phase: validPhases.has(parsed.phase) ? parsed.phase : defaults.phase,
      artifacts: { ...defaults.artifacts, ...(isPlainObject(parsed.artifacts) ? parsed.artifacts : {}) },
      hls: { ...defaults.hls, ...(isPlainObject(parsed.hls) ? parsed.hls : {}) },
      reflection: { ...defaults.reflection, ...(isPlainObject(parsed.reflection) ? parsed.reflection : {}) },
      metrics: { ...defaults.metrics, ...(isPlainObject(parsed.metrics) ? parsed.metrics : {}) },
      subfunctions: Array.isArray(parsed.subfunctions)
        ? parsed.subfunctions.filter((sf) => isPlainObject(sf) && typeof sf.name === 'string' && sf.name.trim())
        : [],
    };
  } catch {
    return createDefaultState(cwd);
  }
}

export function saveState(cwd, state) {
  const paths = ensureSpec2RtlDir(cwd);
  state.updated_at = new Date().toISOString();
  fs.writeFileSync(paths.statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state;
}

export function loadLessons(cwd) {
  const paths = getSpec2RtlPaths(cwd);
  if (!fs.existsSync(paths.lessonsPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.lessonsPath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => isPlainObject(item) && typeof item.hint === 'string');
  } catch {
    return [];
  }
}

export function saveLessons(cwd, lessons) {
  const paths = ensureSpec2RtlDir(cwd);
  fs.writeFileSync(paths.lessonsPath, JSON.stringify(lessons.slice(-30), null, 2) + '\n', 'utf8');
}

export function appendTrace(cwd, event, detail) {
  try {
    const paths = ensureSpec2RtlDir(cwd);
    const entry = {
      ts: new Date().toISOString(),
      event,
      ...detail,
    };
    fs.appendFileSync(paths.tracePath, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // Trace logging must never break hook execution
  }
}

/** Normalize paths to forward-slash relative path against workspace cwd */
export function normalizeRelPath(cwd, rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const resolved = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd, trimmed);
  const resolvedCwd = path.resolve(cwd);
  const rel = path.relative(resolvedCwd, resolved);
  return rel.split(path.sep).join('/');
}

function isExternalPath(relPath) {
  return relPath === '..' || relPath.startsWith('../') || path.isAbsolute(relPath) || /^[a-z]:/i.test(relPath);
}

/**
 * Extract mutation target descriptors `{ path, op }` from DSH tool_input across
 * write, edit, apply_patch, and str_replace_editor.
 * Read-only `str_replace_editor` (`command === 'view'`) returns `[]`.
 */
export function extractMutationTargets(toolName, toolInput) {
  if (!isPlainObject(toolInput)) return [];

  if (toolName === 'str_replace_editor') {
    const cmd = typeof toolInput.command === 'string' ? toolInput.command.trim() : '';
    if (!cmd || cmd === 'view') return [];
    const targetPath = typeof toolInput.path === 'string'
      ? toolInput.path
      : typeof toolInput.file_path === 'string'
        ? toolInput.file_path
        : '';
    if (!targetPath) return [];
    return [{ path: targetPath, op: cmd === 'create' ? 'add' : 'edit' }];
  }

  if (toolName === 'apply_patch' && typeof toolInput.input === 'string') {
    const ops = [];
    const lines = toolInput.input.split(/\r?\n/);
    for (const line of lines) {
      const mOp = line.match(/^\*\*\*\s+(Add|Update|Delete)\s+File:\s*(.+)$/);
      if (mOp) {
        const op = mOp[1].toLowerCase();
        const filePath = mOp[2].trim();
        if (filePath) ops.push({ path: filePath, op });
        continue;
      }
      const mMove = line.match(/^\*\*\*\s+Move to:\s*(.+)$/);
      if (mMove) {
        const destPath = mMove[1].trim();
        if (destPath) ops.push({ path: destPath, op: 'move' });
      }
    }
    const seen = new Set();
    return ops.filter((entry) => {
      const key = `${entry.op}:${entry.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  const candidates = [];
  if (typeof toolInput.file_path === 'string') candidates.push(toolInput.file_path);
  if (typeof toolInput.path === 'string') candidates.push(toolInput.path);
  if (typeof toolInput.target_file === 'string') candidates.push(toolInput.target_file);
  const op = toolName === 'edit' ? 'edit' : 'write';
  return [...new Set(candidates)].filter(Boolean).map((p) => ({ path: p, op }));
}

/** Extract unique file paths targeted by mutation tools. */
export function extractFilePaths(toolName, toolInput) {
  return [...new Set(extractMutationTargets(toolName, toolInput).map((t) => t.path))];
}

export function classifyFileRole(relPath) {
  const norm = relPath.toLowerCase();
  if (!norm || isExternalPath(norm)) return 'other';
  if (norm === '.spec2rtl/state.json' || norm === '.spec2rtl/prompt_lessons.json' || norm === '.spec2rtl/trace.jsonl') {
    return 'spec2rtl_meta';
  }
  if (norm === '.spec2rtl/summaries.md' || norm.endsWith('/summaries.md')) return 'summaries';
  if (norm === '.spec2rtl/plan.json' || norm.endsWith('/plan.json')) return 'plan';
  if (norm === '.spec2rtl/info_dictionary.json' || norm.endsWith('/info_dictionary.json')) return 'info_dictionary';
  if (norm.startsWith('.spec2rtl/pseudocode/') || norm.endsWith('.pseudo') || norm.endsWith('.pseudo.md') || norm.includes('pseudocode')) {
    return 'pseudocode';
  }
  if (norm.startsWith('.spec2rtl/')) return 'spec2rtl_artifact';

  // Testbench & unit test files are allowed during Python/C++ verification without being gated as primary RTL/impl
  const base = path.posix.basename(norm);
  const isTestName =
    base.startsWith('test_') ||
    base.startsWith('tb_') ||
    base === 'conftest.py' ||
    base.endsWith('_test.py') ||
    base.endsWith('_test.cpp') ||
    base.endsWith('_test.cc') ||
    base.endsWith('_tb.cpp') ||
    base.endsWith('_tb.cc') ||
    base.endsWith('_tb.v') ||
    base.endsWith('_tb.sv') ||
    norm.includes('/tests/') ||
    norm.includes('/test/') ||
    norm.startsWith('tests/') ||
    norm.startsWith('test/');

  if (isTestName) {
    if (norm.endsWith('.py')) return 'python_test';
    if (norm.endsWith('.cpp') || norm.endsWith('.cc') || norm.endsWith('.cxx')) return 'cpp_test';
    return 'test_file';
  }

  if (norm.endsWith('.py')) return 'python_impl';
  if (norm.endsWith('.cpp') || norm.endsWith('.cc') || norm.endsWith('.cxx') || norm.endsWith('.hpp') || norm.endsWith('.h')) {
    if (base.includes('hls') || base.includes('_opt') || base.startsWith('opt_') || base === 'opt.cpp' || norm.startsWith('hls_opt/')) {
      return 'cpp_hls';
    }
    return 'cpp_impl';
  }
  if (norm.endsWith('.v') || norm.endsWith('.sv') || norm.endsWith('.vhd') || norm.endsWith('.vhdl')) {
    return 'rtl_code';
  }
  return 'other';
}

export function createSubfunctionEntry(name, meta = {}) {
  const calls = Array.isArray(meta.calls)
    ? [...new Set(meta.calls.map((c) => String(c || '').trim()).filter(Boolean))]
    : [];
  const complexity = ['simple', 'complex', 'parameterized'].includes(meta.complexity)
    ? meta.complexity
    : 'simple';
  return {
    name,
    calls,
    complexity,
    wave: Number.isInteger(meta.wave) ? meta.wave : 0,
    pseudocode_path: null,
    pseudocode_verified: false,
    python_path: null,
    python_verified: false,
    cpp_path: null,
    cpp_verified: false,
    sv_path: null,
    sv_verified: false,
    lint_clean: false,
    synth_clean: false,
    coding_attempts: 0,
    failure_history: [],
  };
}

export function isSubfunctionVerified(sf, targetFlow = TARGET_FLOWS.HLS_CPP) {
  if (!sf) return false;
  if (targetFlow === TARGET_FLOWS.NATIVE_SV) return Boolean(sf.sv_verified);
  if (targetFlow === TARGET_FLOWS.DUAL) return Boolean(sf.cpp_verified || sf.sv_verified);
  return Boolean(sf.cpp_verified);
}

/**
 * Assign topological wave numbers (0, 1, 2, ...) based on each sub-function's `calls` list.
 * Detects cycles safely and breaks back-edges cleanly so scheduling never hangs.
 */
export function computeExecutionWaves(subfunctions) {
  if (!Array.isArray(subfunctions) || subfunctions.length === 0) return [];
  const byName = new Map(subfunctions.map((s) => [s.name, s]));
  const waveMemo = new Map();
  const visiting = new Set();

  function calcWave(name) {
    if (waveMemo.has(name)) return waveMemo.get(name);
    if (visiting.has(name)) return 0; // cycle guard
    visiting.add(name);
    const sf = byName.get(name);
    let maxDep = -1;
    for (const dep of sf?.calls || []) {
      if (byName.has(dep) && dep !== name) {
        maxDep = Math.max(maxDep, calcWave(dep));
      }
    }
    visiting.delete(name);
    const w = maxDep + 1;
    waveMemo.set(name, w);
    return w;
  }

  for (const sf of subfunctions) {
    sf.wave = calcWave(sf.name);
  }
  return subfunctions;
}

export function getReadySubfunctions(state) {
  const flow = resolveTargetFlow(state?.target_flow);
  const byName = new Map((state?.subfunctions || []).map((s) => [s.name, s]));
  return (state?.subfunctions || []).filter((sf) => {
    if (isSubfunctionVerified(sf, flow)) return false;
    return (sf.calls || []).every((dep) => {
      const target = byName.get(dep);
      return !target || isSubfunctionVerified(target, flow);
    });
  });
}

export function getActiveSubfunction(state) {
  if (!state.subfunctions.length) return null;
  if (state.active_subfunction) {
    const found = state.subfunctions.find((s) => s.name === state.active_subfunction);
    if (found) return found;
  }
  const flow = resolveTargetFlow(state?.target_flow);
  const ready = getReadySubfunctions(state);
  if (ready.length > 0) return ready[0];
  const nextPending = state.subfunctions.find((s) => !isSubfunctionVerified(s, flow));
  return nextPending || state.subfunctions[state.subfunctions.length - 1];
}

function normalizeIdentifierSlug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function stripTestAffixes(stem) {
  return stem
    .replace(/^test_/, '')
    .replace(/^tb_/, '')
    .replace(/_test$/, '')
    .replace(/_tb$/, '')
    .replace(/\.pseudo$/, '');
}

/**
 * Match a file path to a decomposed sub-function.
 * Prefers exact stem/slug match, then longest sub-function name match so "Sub" never
 * shadows "SubBytes", and handles snake_case vs camelCase (e.g. "sub_bytes.py" -> "SubBytes").
 */
export function matchSubfunctionForPath(state, relPath) {
  if (!state.subfunctions.length) return null;
  const base = path.posix.basename(String(relPath || '').toLowerCase());
  const stemRaw = base.replace(/\.[^.]+$/, '');
  const stemClean = stripTestAffixes(stemRaw);
  const stemSlug = normalizeIdentifierSlug(stemClean);

  // 1. Exact stem match (raw or slug)
  for (const sf of state.subfunctions) {
    const sfLower = sf.name.toLowerCase();
    const sfSlug = normalizeIdentifierSlug(sf.name);
    if (stemClean === sfLower || (sfSlug && stemSlug === sfSlug)) {
      return sf;
    }
  }

  // 2. Longest substring match (case-insensitive & slug-normalized)
  const ordered = [...state.subfunctions].sort((a, b) => b.name.length - a.name.length);
  for (const sf of ordered) {
    const sfLower = sf.name.toLowerCase();
    const sfSlug = normalizeIdentifierSlug(sf.name);
    if (stemRaw.includes(sfLower) || (sfSlug.length >= 2 && stemSlug.includes(sfSlug))) {
      return sf;
    }
  }

  return getActiveSubfunction(state);
}

/**
 * Match a test/build shell command to a specific sub-function if uniquely referenced;
 * otherwise fall back to the currently active sub-function.
 */
export function matchSubfunctionForCommand(state, command) {
  if (!state.subfunctions.length) return null;
  const cmd = String(command || '');
  // Extract file-like tokens or path basenames from the command
  const tokens = cmd.match(/[A-Za-z0-9_./\\-]+/g) || [];
  const matches = [];
  const ordered = [...state.subfunctions].sort((a, b) => b.name.length - a.name.length);
  for (const tok of tokens) {
    const base = path.basename(tok).toLowerCase();
    const stem = stripTestAffixes(base.replace(/\.[^.]+$/, ''));
    const stemSlug = normalizeIdentifierSlug(stem);
    if (!stemSlug) continue;
    for (const sf of ordered) {
      const sfLower = sf.name.toLowerCase();
      const sfSlug = normalizeIdentifierSlug(sf.name);
      if (stem === sfLower || (sfSlug && stemSlug === sfSlug) || base.includes(sfLower) || (sfSlug.length >= 3 && stemSlug.includes(sfSlug))) {
        matches.push(sf);
        break;
      }
    }
  }
  const unique = [...new Set(matches)];
  if (unique.length === 1) return unique[0];
  return getActiveSubfunction(state);
}

/** Validate .spec2rtl/plan.json against Paper Sec. IV-B Decomposition */
export function validatePlanFile(absPath) {
  if (!fs.existsSync(absPath)) return { ok: false, error: 'plan.json does not exist' };
  try {
    const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: 'plan.json must contain a non-empty JSON array or object with "subfunctions".' };
    }
    const list = Array.isArray(parsed) ? parsed : parsed.subfunctions;
    if (!Array.isArray(list) || list.length === 0) {
      return { ok: false, error: 'plan.json must contain a non-empty array (or { "subfunctions": [...] }) of sub-function names/objects.' };
    }
    const names = [];
    const entries = [];
    const seen = new Set();
    for (const item of list) {
      const rawName = typeof item === 'string' ? item : isPlainObject(item) ? item.name : null;
      if (typeof rawName !== 'string' || !rawName.trim()) {
        return { ok: false, error: 'Every entry in plan.json must be a non-empty string name or object with a non-empty "name" field.' };
      }
      const trimmed = rawName.trim();
      if (seen.has(trimmed)) {
        return { ok: false, error: `Duplicate sub-function "${trimmed}" in plan.json.` };
      }
      seen.add(trimmed);
      names.push(trimmed);
      const callsRaw = isPlainObject(item) ? (item.calls ?? item.dependencies) : undefined;
      const calls = Array.isArray(callsRaw) ? callsRaw.map((c) => String(c || '').trim()).filter(Boolean) : [];
      const complexity = isPlainObject(item) && typeof item.complexity === 'string' ? item.complexity.trim().toLowerCase() : 'simple';
      entries.push({ name: trimmed, calls, complexity });
    }
    const targetFlow = !Array.isArray(parsed) && typeof parsed.target_flow === 'string'
      ? resolveTargetFlow(parsed.target_flow)
      : undefined;
    return { ok: true, names, entries, targetFlow };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in plan.json: ${err.message}` };
  }
}

/** Validate .spec2rtl/info_dictionary.json against Paper Fig. 4 schema */
export function validateInfoDictionaryFile(absPath, expectedSubfunctions = []) {
  if (!fs.existsSync(absPath)) return { ok: false, error: 'info_dictionary.json does not exist' };
  try {
    const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: 'info_dictionary.json must be a JSON array or object defining sub-functions.' };
    }
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed.subfunctions !== undefined
        ? parsed.subfunctions
        : Object.entries(parsed).map(([name, v]) => ({ name, ...(isPlainObject(v) ? v : {}) }));

    if (!Array.isArray(entries) || entries.length === 0) {
      return { ok: false, error: 'info_dictionary.json must define at least one sub-function entry.' };
    }
    const requiredFields = ['inputs', 'outputs', 'functionality', 'steps', 'reference'];
    const issues = [];
    const names = [];
    const seen = new Set();
    for (const entry of entries) {
      if (!isPlainObject(entry) || typeof entry.name !== 'string' || !entry.name.trim()) {
        issues.push('An entry is missing non-empty string field "name".');
        continue;
      }
      const name = entry.name.trim();
      if (seen.has(name)) {
        issues.push(`Duplicate Information Dictionary entry "${name}".`);
        continue;
      }
      seen.add(name);
      names.push(name);
      for (const field of requiredFields) {
        const val = entry[field];
        const missing =
          val === undefined ||
          val === null ||
          (typeof val === 'string' && !val.trim()) ||
          (Array.isArray(val) && val.length === 0);
        if (missing) {
          issues.push(`Sub-function "${name}" is missing required Information Dictionary field "${field}" (Paper Fig. 4).`);
        }
      }
    }
    if (Array.isArray(expectedSubfunctions) && expectedSubfunctions.length > 0) {
      const missingPlanned = expectedSubfunctions.filter((n) => !seen.has(n));
      if (missingPlanned.length > 0) {
        issues.push(`Missing Information Dictionary entries for planned sub-function(s): ${missingPlanned.join(', ')}.`);
      }
    }
    if (issues.length > 0) {
      return { ok: false, error: issues.join(' ') };
    }
    return { ok: true, names };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in info_dictionary.json: ${err.message}` };
  }
}

function buildErrorExcerpt(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  let errIdx = lines.findIndex((l) =>
    /(traceback|assertionerror|syntaxerror|nameerror|typeerror|valueerror|indexerror|error:|fatal error:|segmentation fault|undefined reference|exit code:\s*[1-9])/i.test(l)
  );
  if (errIdx < 0) {
    errIdx = lines.findIndex((l) => /\b(FAILED|\d+\s+failed)\b/.test(l) && !/\bPASSED\b/.test(l));
  }
  if (errIdx >= 0) {
    return lines.slice(errIdx, errIdx + 4).join(' ').slice(0, 240).trim();
  }
  return lines.slice(-3).join(' ').slice(0, 240).trim();
}

/** Prompt Optimizer (Paper Sec. IV-C & Fig. 5): extract structured hint from test/build failure */
export function extractPromptOptimizerLesson(errorText, subfunctionName) {
  const text = String(errorText || '');
  const excerpt = buildErrorExcerpt(text);

  const rules = [
    {
      pattern: /\b(shape|dimension|dimensions|mismatch|size\s+mismatch|length\s+mismatch|broadcast|array\s+bounds|out\s+of\s+bounds)\b|expected\s+\d+.*got\s+\d+/i,
      category: 'interface_dimension_mismatch',
      hint: 'Check input/output data format and dimensions carefully; verify if parameters were sliced or pre-defined in an earlier sub-function so input/output shapes align (cf. AddRoundKey case in Paper Fig. 5).',
    },
    {
      pattern: /\b(malloc|calloc|realloc|free|std::vector|std::map|std::unordered_map|std::string|dynamic\s+memory|dynamic\s+allocation|recursion|recursive)\b|\b(new|delete)\b\s+[\w:<*]/i,
      category: 'hls_non_synthesizable',
      hint: 'Avoid dynamic memory allocation (malloc/new/std::vector) and recursion. Use static fixed-size arrays, ap_uint/sc_uint bit-accurate types, and #pragma HLS directives compatible with Stratus/Vitis HLS.',
    },
    {
      pattern: /\b(undefined\s+reference|was\s+not\s+declared|not\s+defined|nameerror|referenceerror|undeclared\s+identifier|implicit\s+declaration)\b/i,
      category: 'missing_symbol_or_scope',
      hint: 'Verify whether the parameter, constant, or helper sub-function was defined in a previous stage/header before referencing it.',
    },
    {
      pattern: /\b(overflow|underflow|bitwidth|bit-width|truncat\w*|signed\s+vs\s+unsigned|unsigned\s+overflow|narrowing\s+conversion)\b/i,
      category: 'bitwidth_arithmetic',
      hint: 'Explicitly mask bit-widths and check unsigned vs. signed arithmetic (e.g., GF(2^8) modular reduction or carry propagation) against the specification equations.',
    },
    {
      pattern: /\b(assertionerror|assertion\s+failed|golden\s+mismatch)\b|expected.*actual|\bassert\b.*failed/i,
      category: 'functional_golden_mismatch',
      hint: 'Compare intermediate state arrays step-by-step against the verified Python golden model and specification test vectors; check byte/endianness ordering.',
    },
  ];

  for (const rule of rules) {
    if (rule.pattern.test(text)) {
      return {
        category: rule.category,
        subfunction: subfunctionName || 'global',
        hint: rule.hint,
        excerpt,
        ts: new Date().toISOString(),
      };
    }
  }

  return {
    category: 'general_verification_failure',
    subfunction: subfunctionName || 'global',
    hint: 'Review the exact failing assertion/compiler message against .spec2rtl/info_dictionary.json before revising code.',
    excerpt,
    ts: new Date().toISOString(),
  };
}

/**
 * Inspect a shell command and return ordered classification kinds:
 * `'python_test' | 'cpp_compile' | 'cpp_build_test' | 'rtl_sim' | 'hls_tool'`
 */
export function classifyCommandKinds(command) {
  if (!command || typeof command !== 'string') return [];
  const cmd = command.trim();
  if (!cmd) return [];

  // Ignore pure inspection/version/environment setup commands
  if (/^(which|command\s+-v|where\.exe|where|get-command)\b/i.test(cmd)) return [];
  if (/^(?:(?:python3?|py)(?:\.exe)?\s+(?:-m\s+)?)?pip(?:3)?\b/i.test(cmd) && !/(?:&&|;)\s*(?:pytest|python|py)/i.test(cmd)) return [];
  if (/^(?:python3?|py|g\+\+|clang\+\+|gcc|cmake|pytest|stratus_hls|vitis_hls|catapult|bambu)\s+(?:--version|-V|--help|-h)\s*$/i.test(cmd)) {
    return [];
  }

  const kinds = [];
  if (/\b(stratus_hls|vitis_hls|catapult|bambu|hls_run)\b/i.test(cmd)) {
    kinds.push('hls_tool');
  }
  if (/\b(iverilog|verilator|vvp|yosys|quartus|vivado)\b/i.test(cmd)) {
    kinds.push('rtl_sim');
  }
  if (/\b(pytest|unittest)\b/i.test(cmd) || /\b(python3?|py)(\.exe)?\b/i.test(cmd)) {
    kinds.push('python_test');
  }

  const hasCompiler = /(?:^|[\s;&|/\\])(?:g\+\+|clang\+\+|gcc|clang|cmake|make)(?:\.exe)?(?=\s|$)/i.test(cmd);
  const runsExecutable =
    /(?:^|[;&|]\s*)(?:\.[\\/]|&?\s*\.?[\\/]?)(?:build[\\/])?[\w.-]*(?:test|tb|sim|a\.out|check)[\w.-]*(?:\.exe)?\b/i.test(cmd) ||
    /\b(?:ctest|make\s+(?:test|check))\b/i.test(cmd) ||
    /(?:&&|;)\s*(?:\.[\\/]|&\s*["']?\.[\\/]?)\S+/i.test(cmd);

  if (runsExecutable) {
    kinds.push('cpp_build_test');
  } else if (hasCompiler && !/\bclean\b/i.test(cmd)) {
    kinds.push('cpp_compile');
  }

  return [...new Set(kinds)];
}

export function isTestOrBuildCommand(command) {
  const kinds = classifyCommandKinds(command);
  if (kinds.includes('hls_tool')) return 'hls_tool';
  if (kinds.includes('rtl_sim')) return 'rtl_sim';
  if (kinds.includes('cpp_build_test')) return 'cpp_build_test';
  if (kinds.includes('cpp_compile')) return 'cpp_compile';
  if (kinds.includes('python_test')) return 'python_test';
  return null;
}

export function detectCommandFailure(toolResponseText, isError = false) {
  if (isError === true) return true;
  const text = String(toolResponseText || '');
  if (!text.trim()) return false;

  // Authoritative DSH tool-bash / tool-pwsh markers take precedence
  if (/\[(exit\s*code:\s*[1-9]\d*|killed\s+by\s+signal:|timed\s+out\s+after|sandbox:.*denied)/i.test(text)) {
    return true;
  }

  // Common failure patterns (line-anchored or summary counts) avoiding false positives on passing test names
  if (/(^|\n)\s*(Traceback|AssertionError\b|SyntaxError\b|NameError\b|TypeError\b|ValueError\b|IndexError\b|RuntimeError\b|ModuleNotFoundError\b|ImportError\b|Error:|error:|fatal error:|FAILED\b|\*\*\*Failed|Segmentation fault|Abort trap)/i.test(text)) {
    return true;
  }

  return /(exit\s*code[:\s]+[1-9]\d*|\b[1-9]\d*\s+failed\b|\bcommand failed\b|\bfailed\s*\(|\bassertion\b.*\bfailed\b|\bundefined reference to\b)/i.test(text);
}

/**
 * Evaluate current workflow state and generate concise guidance text for agent injection.
 */
export function formatWorkflowBanner(state, lessons = []) {
  const flow = resolveTargetFlow(state?.target_flow);
  const active = getActiveSubfunction(state);
  const doneCount = state.subfunctions.filter((s) => isSubfunctionVerified(s, flow)).length;
  const totalCount = state.subfunctions.length;
  const readyNames = getReadySubfunctions(state).map((s) => `${s.name}(W${s.wave ?? 0})`);
  const recentHints = lessons
    .slice(-3)
    .map((l) => `- [${l.subfunction}/${l.category}] ${l.hint}`)
    .join('\n');

  const lines = [
    `[Spec2RTL-Agent Workflow Hook | Phase: ${state.phase.toUpperCase()} | Flow: ${flow}]`,
    `Progress: ${doneCount}/${totalCount} sub-functions verified | Contract Locked: ${Boolean(state.contract_locked)} | Coding Attempts: ${state.metrics.total_coding_attempts} | Interventions: ${state.metrics.human_interventions}`,
  ];

  if (state.phase === PHASES.UNDERSTANDING) {
    lines.push(
      `Stage 1 (Iterative Understanding & Reasoning):`,
      `  1. Summarize spec sections -> .spec2rtl/summaries.md (ready: ${state.artifacts.summaries_ready})`,
      `  2. Decompose into ordered/DAG sub-functions -> .spec2rtl/plan.json (ready: ${state.artifacts.plan_ready})`,
      `  3. Build & verify Information Dictionary (fields: name, inputs, outputs, functionality, steps, reference) -> .spec2rtl/info_dictionary.json (ready: ${state.artifacts.dictionary_ready})`
    );
  } else if ((state.phase === PHASES.CODING || state.phase === PHASES.REFLECTION) && active) {
    const implStep =
      flow === TARGET_FLOWS.NATIVE_SV
        ? `  3. Synthesizable SystemVerilog (*${active.name}*.sv + lint/sim): ${active.sv_verified ? 'VERIFIED' : active.sv_path ? 'DRAFTED' : 'PENDING'}`
        : flow === TARGET_FLOWS.DUAL
          ? `  3. Synthesizable C++ / SystemVerilog (*.cpp/*.sv + diff/rtl sim): ${isSubfunctionVerified(active, flow) ? 'VERIFIED' : active.cpp_path || active.sv_path ? 'DRAFTED' : 'PENDING'}`
          : `  3. Synthesizable C++ (*${active.name}*.cpp + diff test vs Python): ${active.cpp_verified ? 'VERIFIED' : active.cpp_path ? 'DRAFTED' : 'PENDING'}`;
    lines.push(
      `Stage 2 (Progressive Coding) - Active Sub-function: "${active.name}" (Wave ${active.wave ?? 0}, ${active.complexity || 'simple'})`,
      readyNames.length > 1 ? `  Parallel-Ready Wave Targets: ${readyNames.join(', ')}` : '',
      `  1. Pseudocode (.spec2rtl/pseudocode/${active.name}.md): ${active.pseudocode_verified ? 'VERIFIED' : active.pseudocode_path ? 'DRAFTED' : 'PENDING'}`,
      `  2. Python Golden Model (*${active.name}*.py + test): ${active.python_verified ? 'VERIFIED' : active.python_path ? 'DRAFTED' : 'PENDING'}`,
      implStep
    );
  } else if (state.phase === PHASES.HLS_CONVERSION) {
    lines.push(
      `Stage 4 (Code Optimization & HLS Conversion):`,
      `  1. Run Code Optimizer pass (static memory, fixed bitwidth types, HLS pragmas): ${state.hls.code_optimized ? 'DONE' : 'PENDING'}`,
      `  2. Synthesize & verify RTL via HLS tool: ${state.hls.hls_verified ? 'VERIFIED' : 'PENDING'}`
    );
  } else if (state.phase === PHASES.COMPLETED) {
    lines.push(`Pipeline Completed: All sub-functions verified and HLS/RTL checks passed.`);
  }

  if (recentHints) {
    lines.push(`Prompt Optimizer Learned Hints:\n${recentHints}`);
  }
  return lines.filter(Boolean).join('\n');
}

function parseCompletedPatchPaths(toolResponse) {
  const completed = new Set();
  const lines = String(toolResponse || '').split(/\r?\n/);
  let inCompleted = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === 'Completed:') {
      inCompleted = true;
      continue;
    }
    if (/^(Failed:|Outcome unknown:|Not executed:)/.test(line)) {
      inCompleted = false;
      continue;
    }
    if (inCompleted) {
      const m = line.match(/^[AMD]\s+(.+)$/);
      if (m) completed.add(m[1].trim());
    }
  }
  return completed;
}

function checkRoleAccess(agentRole, fileRole) {
  if (!agentRole) return null;
  const r = String(agentRole).toLowerCase();
  if (r === 'spec-architect') {
    if (!['spec2rtl_meta', 'summaries', 'plan', 'info_dictionary', 'spec2rtl_artifact', 'other'].includes(fileRole)) {
      return `Role "spec-architect" may only edit Stage 1 understanding artifacts, not "${fileRole}".`;
    }
  } else if (r === 'pseudo-coder') {
    if (!['spec2rtl_meta', 'pseudocode', 'spec2rtl_artifact', 'other'].includes(fileRole)) {
      return `Role "pseudo-coder" may only author pseudocode artifacts, not "${fileRole}".`;
    }
  } else if (r === 'python-coder') {
    if (!['spec2rtl_meta', 'python_impl', 'python_test', 'test_file', 'spec2rtl_artifact', 'other'].includes(fileRole)) {
      return `Role "python-coder" may only edit Python golden models and tests, not "${fileRole}".`;
    }
  } else if (r === 'cpp-hls-coder') {
    if (!['spec2rtl_meta', 'cpp_impl', 'cpp_hls', 'cpp_test', 'test_file', 'other'].includes(fileRole)) {
      return `Role "cpp-hls-coder" may only edit C++/HLS implementations and testbenches, not "${fileRole}".`;
    }
  } else if (r === 'verilog-coder') {
    if (!['spec2rtl_meta', 'rtl_code', 'cpp_test', 'test_file', 'other'].includes(fileRole)) {
      return `Role "verilog-coder" may only edit SystemVerilog/Verilog RTL and testbenches, not "${fileRole}".`;
    }
  } else if (r === 'coder-workhorse') {
    if (!['spec2rtl_meta', 'cpp_impl', 'cpp_hls', 'rtl_code', 'cpp_test', 'test_file', 'other'].includes(fileRole)) {
      return `Role "coder-workhorse" may only edit C++/HLS/SystemVerilog implementations and testbenches, not "${fileRole}".`;
    }
  }
  return null;
}

function classifyToolOrShellKinds(toolName, toolInput) {
  if (toolName === 'python_golden_test') return ['python_test'];
  if (toolName === 'cpp_diff_test') return ['cpp_build_test'];
  if (toolName === 'rtl_lint') return ['rtl_lint'];
  if (toolName === 'rtl_sim') return ['rtl_sim'];
  if (toolName === 'yosys_synth') return ['rtl_synth'];
  const cmd = String(toolInput?.command || '');
  const kinds = classifyCommandKinds(cmd);
  if (/\bverilator\b.*--lint-only/i.test(cmd)) {
    return [...new Set([...kinds.filter((k) => k !== 'rtl_sim'), 'rtl_lint'])];
  }
  return kinds;
}

/**
 * Main dispatcher for all 7 DSH Claude-Code-bridge / Native hook events.
 * Pure function over (eventName, payload, cwdOverride) -> { exitCode, stdoutJson?, stderr? }.
 */
export function handleHookEvent(eventName, payload, cwdOverride) {
  const cwd = cwdOverride || payload?.cwd || process.cwd();
  const state = loadState(cwd);
  if (payload?.target_flow && state.phase === PHASES.UNDERSTANDING && !state.artifacts.plan_ready) {
    state.target_flow = resolveTargetFlow(payload.target_flow);
  }
  const lessons = loadLessons(cwd);
  const flow = resolveTargetFlow(state.target_flow);
  const agentRole = payload?.agent_role ? String(payload.agent_role) : null;

  switch (eventName) {
    case 'SessionStart': {
      ensureSpec2RtlDir(cwd);
      saveState(cwd, state);
      appendTrace(cwd, 'SessionStart', { source: payload?.source, phase: state.phase });
      return {
        exitCode: 0,
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: formatWorkflowBanner(state, lessons),
          },
        },
      };
    }

    case 'UserPromptSubmit': {
      const prompt = String(payload?.prompt || '');
      const pdfMatch = prompt.match(/"([^"\r\n]+\.pdf)"|'([^'\r\n]+\.pdf)'|([^\s"']+\.pdf)/i);
      const matchedPdf = pdfMatch ? (pdfMatch[1] || pdfMatch[2] || pdfMatch[3]) : '';
      if (matchedPdf && !state.spec_path) {
        state.spec_path = matchedPdf;
      }
      if (state.reflection.awaiting_human && prompt.trim().length > 0) {
        state.reflection.awaiting_human = false;
        state.reflection.consecutive_failures = 0;
        state.reflection.stop_block_count = 0;
        state.metrics.human_interventions += 1;
      }
      saveState(cwd, state);
      appendTrace(cwd, 'UserPromptSubmit', { phase: state.phase, active: state.active_subfunction });

      return {
        exitCode: 0,
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: formatWorkflowBanner(state, lessons),
          },
        },
      };
    }

    case 'PreToolUse': {
      const toolName = String(payload?.tool_name || '');
      const toolInput = payload?.tool_input || {};

      // 1. Check bash / pwsh / EDA tools for HLS invocation before verification
      if (SHELL_TOOLS.has(toolName) || EDA_TOOL_NAMES.has(toolName)) {
        const cmd = String(toolInput.command || '');
        const kinds = classifyToolOrShellKinds(toolName, toolInput);
        if (kinds.includes('hls_tool')) {
          const allDone = state.subfunctions.length > 0 && state.subfunctions.every((s) => isSubfunctionVerified(s, flow));
          if (!allDone) {
            const reason = 'Blocked by Spec2RTL HLS Gate: All sub-functions must be C++-implemented and verified against their Python golden models before invoking HLS synthesis.';
            appendTrace(cwd, 'PreToolUse_Deny', { toolName, reason });
            return {
              exitCode: 0,
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: reason,
                },
              },
            };
          }
          if (!state.hls.code_optimized) {
            const reason = 'Blocked by Spec2RTL Code Optimizer Gate: Optimize C++ for HLS constraints (static memory, fixed-width types, HLS pragmas) and mark code_optimized before running HLS synthesis.';
            appendTrace(cwd, 'PreToolUse_Ask', { toolName, reason });
            return {
              exitCode: 0,
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'ask',
                  permissionDecisionReason: reason,
                },
              },
            };
          }
        }
        return { exitCode: 0 };
      }

      // 2. Check filesystem mutation tools (read-only str_replace_editor view returns [])
      if (FILE_MUTATION_TOOLS.has(toolName)) {
        const targets = extractMutationTargets(toolName, toolInput);
        for (const target of targets) {
          if (target.op === 'delete') continue;
          const rawP = target.path;
          const relPath = normalizeRelPath(cwd, rawP);
          const role = classifyFileRole(relPath);

          // Role-based subagent file scoping
          const roleErr = checkRoleAccess(agentRole, role);
          if (roleErr) {
            const reason = `Blocked by Spec2RTL Role Guard: ${roleErr}`;
            appendTrace(cwd, 'PreToolUse_Deny', { toolName, relPath, agentRole, reason });
            return {
              exitCode: 0,
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: reason,
                },
              },
            };
          }

          // Pinned Contract Lock on info_dictionary after Stage 1 (only editable in UNDERSTANDING or REFLECTION by non-coder)
          if (role === 'info_dictionary' && state.contract_locked && state.phase !== PHASES.UNDERSTANDING && state.phase !== PHASES.REFLECTION) {
            const reason = `Blocked by Spec2RTL Contract Lock: ".spec2rtl/info_dictionary.json" is frozen after Stage 1. Enter Adaptive Reflection Choice 1 to amend the interface contract.`;
            appendTrace(cwd, 'PreToolUse_Deny', { toolName, relPath, reason });
            return {
              exitCode: 0,
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: reason,
                },
              },
            };
          }

          if (['spec2rtl_meta', 'summaries', 'plan', 'info_dictionary', 'spec2rtl_artifact', 'other'].includes(role)) {
            continue;
          }

          // Gate A: Understanding must finish before ANY pseudocode/python/cpp/rtl code
          if (!state.artifacts.plan_ready || !state.artifacts.dictionary_ready) {
            const reason = `Blocked by Spec2RTL Stage 1 Gate (Understanding & Reasoning): Cannot write "${relPath}" before .spec2rtl/plan.json and verified .spec2rtl/info_dictionary.json are completed.`;
            appendTrace(cwd, 'PreToolUse_Deny', { toolName, relPath, reason });
            return {
              exitCode: 0,
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: reason,
                },
              },
            };
          }

          const sf = matchSubfunctionForPath(state, relPath);

          // DAG Wave Scheduler Gate: wait until callee dependencies in `calls` are verified
          if (sf && Array.isArray(sf.calls) && sf.calls.length > 0 && ['python_impl', 'cpp_impl', 'rtl_code'].includes(role)) {
            const byName = new Map(state.subfunctions.map((s) => [s.name, s]));
            const pendingDeps = sf.calls.filter((dep) => {
              const targetSf = byName.get(dep);
              return targetSf && !isSubfunctionVerified(targetSf, flow);
            });
            if (pendingDeps.length > 0) {
              const reason = `Blocked by Spec2RTL DAG Wave Gate: Sub-function "${sf.name}" (Wave ${sf.wave ?? 0}) depends on unverified sub-function(s): ${pendingDeps.join(', ')}.`;
              appendTrace(cwd, 'PreToolUse_Deny', { toolName, relPath, pendingDeps, reason });
              return {
                exitCode: 0,
                stdoutJson: {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: reason,
                  },
                },
              };
            }
          }

          // Gate B: Direct RTL (.v/.sv/.vhd) handling depends on target_flow
          if (role === 'rtl_code') {
            if (flow === TARGET_FLOWS.HLS_CPP) {
              const rtlPrefix = (state.hls.rtl_output_dir || 'rtl_out').replace(/\/+$/, '') + '/';
              if (!relPath.startsWith(rtlPrefix)) {
                const strict = process.env.SPEC2RTL_STRICT_HLS === '1';
                const decision = strict ? 'deny' : 'ask';
                const reason = `Spec2RTL-Agent generates RTL via synthesizable C++ + HLS rather than direct manual Verilog/SystemVerilog ("${relPath}"). Confirm if this is intentional.`;
                appendTrace(cwd, `PreToolUse_${decision}`, { toolName, relPath, reason });
                return {
                  exitCode: 0,
                  stdoutJson: {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: decision,
                      permissionDecisionReason: reason,
                    },
                  },
                };
              }
            } else if (sf && !sf.python_verified) {
              const reason = `Blocked by Spec2RTL Progressive Coding Gate (${flow}): Verify the Python golden model for "${sf.name}" before writing RTL "${relPath}".`;
              appendTrace(cwd, 'PreToolUse_Deny', { toolName, relPath, reason });
              return {
                exitCode: 0,
                stdoutJson: {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: reason,
                  },
                },
              };
            }
          }

          // Gate C: Progressive Coding - Python requires Pseudocode first
          if (role === 'python_impl' && sf && !sf.pseudocode_verified && !sf.pseudocode_path) {
            const reason = `Blocked by Spec2RTL Progressive Coding Gate: Draft pseudocode (.spec2rtl/pseudocode/${sf.name}.md) for sub-function "${sf.name}" before writing Python implementation "${relPath}".`;
            appendTrace(cwd, 'PreToolUse_Deny', { toolName, relPath, reason });
            return {
              exitCode: 0,
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: reason,
                },
              },
            };
          }

          // Gate D: Progressive Coding - C++ requires verified Python golden model first
          if ((role === 'cpp_impl' || role === 'cpp_hls') && sf && !sf.python_verified) {
            const reason = `Blocked by Spec2RTL Progressive Coding Gate: Verify the Python golden implementation for sub-function "${sf.name}" (run pytest/python tests) before writing C++ "${relPath}".`;
            appendTrace(cwd, 'PreToolUse_Deny', { toolName, relPath, reason });
            return {
              exitCode: 0,
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: reason,
                },
              },
            };
          }

          // Gate E: Modular update check (Paper Sec. V-A: avoid blind full-file overwrite of large C++ files)
          if (toolName === 'write' && (role === 'cpp_impl' || role === 'cpp_hls')) {
            const absTarget = path.isAbsolute(rawP) ? rawP : path.resolve(cwd, rawP);
            if (fs.existsSync(absTarget)) {
              const lineCount = fs.readFileSync(absTarget, 'utf8').split('\n').length;
              if (lineCount > 150 && state.subfunctions.length > 1) {
                const reason = `Spec2RTL Modularity Guard: "${relPath}" already has ${lineCount} lines across multiple sub-functions. Use 'edit' or 'apply_patch' to update only the target sub-function instead of regenerating the entire file.`;
                appendTrace(cwd, 'PreToolUse_Ask', { toolName, relPath, reason });
                return {
                  exitCode: 0,
                  stdoutJson: {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'ask',
                      permissionDecisionReason: reason,
                    },
                  },
                };
              }
            }
          }
        }
      }

      return { exitCode: 0 };
    }

    case 'PostToolUse': {
      const toolName = String(payload?.tool_name || '');
      const toolInput = payload?.tool_input || {};
      const toolResponse = String(payload?.tool_response || '');
      const isError = payload?.is_error === true;
      const contexts = [];

      // 1. Track file edits/writes and validate Stage 1 schemas
      if (FILE_MUTATION_TOOLS.has(toolName)) {
        const trimmedResp = toolResponse.trim();
        const mutationFailed =
          isError || /^(Error:|Patch rejected before any change)/i.test(trimmedResp);

        if (mutationFailed) {
          appendTrace(cwd, 'PostToolUse_MutationError', { toolName, phase: state.phase });
          return { exitCode: 0 };
        }

        const partialCompleted = toolName === 'apply_patch' && /^Patch stopped after/i.test(trimmedResp)
          ? parseCompletedPatchPaths(trimmedResp)
          : null;

        const targets = extractMutationTargets(toolName, toolInput);
        for (const target of targets) {
          if (target.op === 'delete') continue;
          const rawP = target.path;
          const relPath = normalizeRelPath(cwd, rawP);
          if (partialCompleted && !partialCompleted.has(rawP) && !partialCompleted.has(relPath)) {
            continue;
          }
          const absPath = path.isAbsolute(rawP) ? rawP : path.resolve(cwd, rawP);
          const role = classifyFileRole(relPath);

          if (role === 'summaries') {
            state.artifacts.summaries_ready = fs.existsSync(absPath) && fs.readFileSync(absPath, 'utf8').trim().length > 20;
            if (state.artifacts.summaries_ready) {
              contexts.push('Stage 1.1 Summaries recorded. Proceed to Decomposition (.spec2rtl/plan.json).');
            }
          } else if (role === 'plan') {
            const v = validatePlanFile(absPath);
            if (!v.ok) {
              saveState(cwd, state);
              return {
                exitCode: 0,
                stdoutJson: {
                  decision: 'block',
                  reason: `Spec2RTL Plan Validation Failed: ${v.error}`,
                },
              };
            }
            state.artifacts.plan_ready = true;
            if (v.targetFlow) state.target_flow = v.targetFlow;
            const existingMap = new Map(state.subfunctions.map((s) => [s.name, s]));
            state.subfunctions = v.entries.map((entry) => {
              const prev = existingMap.get(entry.name);
              if (prev) {
                return {
                  ...prev,
                  calls: entry.calls,
                  complexity: entry.complexity,
                };
              }
              return createSubfunctionEntry(entry.name, entry);
            });
            computeExecutionWaves(state.subfunctions);
            if (!state.active_subfunction || !existingMap.has(state.active_subfunction)) {
              state.active_subfunction = state.subfunctions[0]?.name || null;
            }
            contexts.push(`Stage 1.2 Plan validated (${v.names.length} sub-functions, flow: ${state.target_flow}: ${v.names.join(', ')}). Next: create .spec2rtl/info_dictionary.json.`);
          } else if (role === 'info_dictionary') {
            const expectedNames = state.artifacts.plan_ready ? state.subfunctions.map((s) => s.name) : [];
            const v = validateInfoDictionaryFile(absPath, expectedNames);
            if (!v.ok) {
              saveState(cwd, state);
              return {
                exitCode: 0,
                stdoutJson: {
                  decision: 'block',
                  reason: `Spec2RTL Information Dictionary Validation Failed: ${v.error}`,
                },
              };
            }
            state.artifacts.dictionary_ready = true;
            state.contract_locked = true;
            if (state.subfunctions.length === 0) {
              state.subfunctions = v.names.map((name) => createSubfunctionEntry(name));
              computeExecutionWaves(state.subfunctions);
              state.active_subfunction = state.subfunctions[0]?.name || null;
            }
            if (state.phase === PHASES.UNDERSTANDING) {
              state.phase = PHASES.CODING;
              const active = getActiveSubfunction(state);
              contexts.push(`Stage 1.3 Information Dictionary verified! Transitioning to Stage 2 (Progressive Coding) starting with sub-function "${active?.name}". Draft pseudocode in .spec2rtl/pseudocode/${active?.name}.md first.`);
            } else if (state.phase === PHASES.REFLECTION) {
              state.reflection.last_choice = 'choice_1_wrong_instruction';
              const active = getActiveSubfunction(state);
              contexts.push(`Adaptive Reflection Choice 1 applied: .spec2rtl/info_dictionary.json updated. Re-implement and verify sub-function "${active?.name}".`);
            } else {
              contexts.push('Information Dictionary updated and verified.');
            }
          } else if (role === 'pseudocode') {
            const sf = matchSubfunctionForPath(state, relPath);
            if (sf) {
              sf.pseudocode_path = relPath;
              sf.pseudocode_verified = true;
              sf.coding_attempts += 1;
              state.metrics.total_coding_attempts += 1;
              state.active_subfunction = sf.name;
              contexts.push(`Pseudocode recorded for "${sf.name}". Next progressive step: implement Python golden model & unit tests for "${sf.name}".`);
            }
          } else if (role === 'python_impl') {
            const sf = matchSubfunctionForPath(state, relPath);
            if (sf) {
              const wasActive = state.active_subfunction;
              if (state.phase === PHASES.REFLECTION) {
                state.reflection.last_choice = wasActive && sf.name !== wasActive
                  ? 'choice_2_previous_subfunction'
                  : 'choice_3_current_subfunction';
              }
              sf.python_path = relPath;
              sf.python_verified = false;
              sf.cpp_verified = false;
              sf.sv_verified = false;
              sf.lint_clean = false;
              sf.synth_clean = false;
              state.hls.code_optimized = false;
              state.hls.hls_verified = false;
              if (state.phase === PHASES.HLS_CONVERSION || state.phase === PHASES.COMPLETED) {
                state.phase = PHASES.CODING;
              }
              sf.coding_attempts += 1;
              state.metrics.total_coding_attempts += 1;
              state.active_subfunction = sf.name;
              contexts.push(`Python implementation updated for "${sf.name}" (attempt #${sf.coding_attempts}). Run Python tests via bash/pwsh/python_golden_test to verify before moving to C++/RTL.`);
            }
          } else if (role === 'rtl_code' && flow !== TARGET_FLOWS.HLS_CPP) {
            const sf = matchSubfunctionForPath(state, relPath);
            if (sf) {
              if (state.phase === PHASES.REFLECTION) {
                const wasActive = state.active_subfunction;
                state.reflection.last_choice = wasActive && sf.name !== wasActive
                  ? 'choice_2_previous_subfunction'
                  : 'choice_3_current_subfunction';
              }
              sf.sv_path = relPath;
              sf.sv_verified = false;
              sf.lint_clean = false;
              sf.synth_clean = false;
              state.hls.hls_verified = false;
              if (state.phase === PHASES.COMPLETED) {
                state.phase = PHASES.CODING;
              }
              sf.coding_attempts += 1;
              state.metrics.total_coding_attempts += 1;
              state.active_subfunction = sf.name;
              contexts.push(`SystemVerilog/Verilog RTL updated for "${sf.name}" (${relPath}, attempt #${sf.coding_attempts}). Run rtl_lint and rtl_sim against the Python golden vectors.`);
            }
          } else if (role === 'cpp_impl' || (role === 'cpp_hls' && !(state.subfunctions.length > 0 && state.subfunctions.every((s) => s.cpp_verified)))) {
            const sf = matchSubfunctionForPath(state, relPath);
            if (sf) {
              if (state.phase === PHASES.REFLECTION) {
                const wasActive = state.active_subfunction;
                state.reflection.last_choice = wasActive && sf.name !== wasActive
                  ? 'choice_2_previous_subfunction'
                  : 'choice_3_current_subfunction';
              }
              sf.cpp_path = relPath;
              sf.cpp_verified = false;
              state.hls.code_optimized = false;
              state.hls.hls_verified = false;
              if (state.phase === PHASES.HLS_CONVERSION || state.phase === PHASES.COMPLETED) {
                state.phase = PHASES.CODING;
              }
              sf.coding_attempts += 1;
              state.metrics.total_coding_attempts += 1;
              state.active_subfunction = sf.name;
              contexts.push(`C++ implementation updated for "${sf.name}" (attempt #${sf.coding_attempts}). Compile and run differential test against the Python golden model.`);
            }
          } else if (role === 'cpp_hls') {
            state.hls.optimized_cpp_path = relPath;
            state.hls.code_optimized = true;
            if (state.subfunctions.every((s) => s.cpp_verified)) {
              state.phase = PHASES.HLS_CONVERSION;
            }
            contexts.push(`HLS-optimized C++ updated ("${relPath}"). Verify static memory & bit-width compliance, then run HLS synthesis.`);
          }
        }
      }

      // 2. Track test/build results from bash / pwsh / EDA tools & run Prompt Optimizer + Adaptive Reflection
      if (SHELL_TOOLS.has(toolName) || EDA_TOOL_NAMES.has(toolName)) {
        const cmd = String(toolInput.command || toolInput.script || toolInput.files?.[0] || toolInput.file || '');
        const kinds = classifyToolOrShellKinds(toolName, toolInput);
        if (kinds.length > 0) {
          const failed = detectCommandFailure(toolResponse, isError);
          const targetSf = matchSubfunctionForCommand(state, cmd) || matchSubfunctionForPath(state, cmd);

          if (failed) {
            state.reflection.consecutive_failures += 1;
            const lesson = extractPromptOptimizerLesson(toolResponse, targetSf?.name);
            const lastLesson = lessons[lessons.length - 1];
            const isDuplicate =
              lastLesson &&
              lastLesson.subfunction === lesson.subfunction &&
              lastLesson.category === lesson.category &&
              lastLesson.excerpt === lesson.excerpt;
            if (!isDuplicate) {
              lessons.push(lesson);
              saveLessons(cwd, lessons);
            }
            if (targetSf) {
              targetSf.local_retries = (targetSf.local_retries || 0) + 1;
              targetSf.failure_history = [...(targetSf.failure_history || []).slice(-4), lesson.category];
            }
            state.reflection.last_error_summary = lesson.excerpt;

            contexts.push(`[Prompt Optimizer Hint] ${lesson.hint}`);

            if (state.reflection.consecutive_failures >= 2) {
              state.phase = PHASES.REFLECTION;
              state.reflection.cross_audit_recommended = true;
              contexts.push(
                `[Adaptive Reflection Triggered (${state.reflection.consecutive_failures}/${state.reflection.max_auto_retries} failures) | Cross-Auditor M4 Recommended] ` +
                `Do not blindly retry. Analyze the full generation trajectory (or delegate to preset "cross-auditor" / inspect VCD delta) and select one of the 4 Adaptive Reflection actions:\n` +
                `  - Choice 1 (Wrong Instruction): Update .spec2rtl/info_dictionary.json for "${targetSf?.name}".\n` +
                `  - Choice 2 (Error in Previous Sub-function): Backtrack to an earlier verified sub-function if upstream output is faulty.\n` +
                `  - Choice 3 (Error in Current Sub-function): Fix "${targetSf?.name}" using the Prompt Optimizer hint above (or escalate to cross-auditor M4).\n` +
                `  - Choice 4 (Unclear / Exhausted retries): Escalate to user with Observation, Attempts, and Question.`
              );
            }
          } else {
            // Test / Build passed!
            state.reflection.consecutive_failures = 0;
            state.reflection.stop_block_count = 0;
            state.reflection.cross_audit_recommended = false;
            if (state.phase === PHASES.REFLECTION) {
              state.phase = PHASES.CODING;
            }

            if (kinds.includes('python_test') && targetSf) {
              targetSf.python_verified = true;
              const nextTargetDesc = flow === TARGET_FLOWS.NATIVE_SV
                ? `write synthesizable SystemVerilog for "${targetSf.name}"`
                : flow === TARGET_FLOWS.DUAL
                  ? `write synthesizable C++ or SystemVerilog for "${targetSf.name}"`
                  : `write synthesizable C++ for "${targetSf.name}"`;
              contexts.push(`Python golden verification PASSED for "${targetSf.name}". Advance to Stage 2.3: ${nextTargetDesc}.`);
            }

            if (kinds.includes('rtl_lint') && targetSf) {
              targetSf.lint_clean = true;
              contexts.push(`RTL Lint PASSED for "${targetSf.name}".`);
            }

            if (kinds.includes('rtl_synth') && targetSf) {
              targetSf.synth_clean = true;
              contexts.push(`Yosys Synthesis Check PASSED for "${targetSf.name}".`);
            }

            if (kinds.includes('cpp_build_test') && targetSf) {
              targetSf.cpp_verified = true;
              const ready = getReadySubfunctions(state);
              if (ready.length > 0) {
                state.active_subfunction = ready[0].name;
                contexts.push(`C++ verification PASSED for "${targetSf.name}". Ready Wave sub-functions: ${ready.map((r) => r.name).join(', ')}.`);
              } else if (state.subfunctions.length > 0 && state.subfunctions.every((s) => isSubfunctionVerified(s, flow))) {
                state.phase = PHASES.HLS_CONVERSION;
                contexts.push(`All ${state.subfunctions.length} sub-functions verified! Advancing to Stage 4 (Code Optimization & HLS Conversion).`);
              }
            } else if (kinds.includes('cpp_compile')) {
              contexts.push(`C++ compilation succeeded for "${targetSf?.name || 'target'}". Execute the compiled testbench binary to verify output against Python.`);
            }

            if (kinds.includes('rtl_sim') && flow !== TARGET_FLOWS.HLS_CPP && targetSf && targetSf.sv_path) {
              targetSf.sv_verified = true;
              const ready = getReadySubfunctions(state);
              if (ready.length > 0) {
                state.active_subfunction = ready[0].name;
                contexts.push(`RTL simulation PASSED for "${targetSf.name}". Ready Wave sub-functions: ${ready.map((r) => r.name).join(', ')}.`);
              } else if (state.subfunctions.length > 0 && state.subfunctions.every((s) => isSubfunctionVerified(s, flow))) {
                state.hls.hls_verified = true;
                state.phase = PHASES.COMPLETED;
                contexts.push(`All ${state.subfunctions.length} RTL sub-functions simulated & verified! Spec2RTL Native SV pipeline completed.`);
              }
            } else if (kinds.includes('hls_tool') || kinds.includes('rtl_sim')) {
              const allDone = state.subfunctions.length > 0 && state.subfunctions.every((s) => isSubfunctionVerified(s, flow));
              if (allDone && (state.hls.code_optimized || kinds.includes('hls_tool'))) {
                state.hls.hls_verified = true;
                state.phase = PHASES.COMPLETED;
                contexts.push(`HLS/RTL verification PASSED! Spec2RTL-Agent pipeline completed.`);
              } else {
                contexts.push(`Simulation/tool ran, but C++ verification or HLS Code Optimization is still pending for all sub-functions.`);
              }
            }
          }
        }
      }

      saveState(cwd, state);
      appendTrace(cwd, 'PostToolUse', { toolName, phase: state.phase, active: state.active_subfunction });

      if (contexts.length > 0) {
        return {
          exitCode: 0,
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: 'PostToolUse',
              additionalContext: contexts.join('\n'),
            },
          },
        };
      }
      return { exitCode: 0 };
    }

    case 'Stop': {
      if (state.phase === PHASES.COMPLETED || state.reflection.awaiting_human) {
        appendTrace(cwd, 'Stop_Allow', { reason: state.phase === PHASES.COMPLETED ? 'completed' : 'awaiting_human' });
        return { exitCode: 0 };
      }

      const hasStarted =
        Boolean(state.spec_path) ||
        state.artifacts.summaries_ready ||
        state.artifacts.plan_ready ||
        state.artifacts.dictionary_ready ||
        state.subfunctions.length > 0;
      if (!hasStarted) {
        return { exitCode: 0 };
      }

      const exceededAutoRetries = state.reflection.consecutive_failures >= state.reflection.max_auto_retries;
      const exceededStopBlocks = state.reflection.stop_block_count >= state.reflection.max_stop_blocks;

      if (exceededAutoRetries || exceededStopBlocks) {
        state.reflection.awaiting_human = true;
        state.reflection.last_choice = 'choice_4_human_escalation';
        state.reflection.escalation_count += 1;
        state.reflection.stop_block_count = 0;
        saveState(cwd, state);
        appendTrace(cwd, 'Stop_Escalate_Human', {
          consecutive_failures: state.reflection.consecutive_failures,
          escalation_count: state.reflection.escalation_count,
        });
        return { exitCode: 0 };
      }

      let steerReason = null;
      if (!state.artifacts.dictionary_ready) {
        steerReason = 'Spec2RTL Stop Guard: Complete Stage 1 (.spec2rtl/summaries.md, .spec2rtl/plan.json, and .spec2rtl/info_dictionary.json) before ending turn.';
      } else {
        const pending = state.subfunctions.find((s) => !isSubfunctionVerified(s, flow));
        if (pending) {
          if (state.reflection.consecutive_failures > 0) {
            steerReason = `Spec2RTL Adaptive Reflection (Failure #${state.reflection.consecutive_failures}): "${pending.name}" has unverified/failing tests. Diagnose root cause (Choice 1: Instruction, Choice 2: Previous sub-function, Choice 3: Current sub-function) and verify before stopping.`;
          } else {
            const targetDesc = flow === TARGET_FLOWS.NATIVE_SV ? 'SystemVerilog' : flow === TARGET_FLOWS.DUAL ? 'C++/SystemVerilog' : 'C++';
            steerReason = `Spec2RTL Stop Guard: Sub-function "${pending.name}" is not yet verified (${pending.python_verified ? `Python verified, ${targetDesc} pending` : 'Python verification pending'}). Continue progressive coding & verification.`;
          }
        } else if (!state.hls.hls_verified) {
          steerReason = 'Spec2RTL Stop Guard: All sub-functions are verified. Complete Stage 4 (HLS/RTL optimization & verification) or report final artifacts.';
        }
      }

      if (steerReason) {
        state.reflection.stop_block_count += 1;
        saveState(cwd, state);
        appendTrace(cwd, 'Stop_Block', { stop_block_count: state.reflection.stop_block_count, steerReason });
        return {
          exitCode: 0,
          stdoutJson: {
            decision: 'block',
            reason: steerReason,
          },
        };
      }

      return { exitCode: 0 };
    }

    case 'SubagentStart': {
      appendTrace(cwd, 'SubagentStart', { agent_id: payload?.agent_id, phase: state.phase });
      return {
        exitCode: 0,
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'SubagentStart',
            additionalContext: formatWorkflowBanner(state, lessons),
          },
        },
      };
    }

    case 'SubagentStop': {
      appendTrace(cwd, 'SubagentStop', { agent_id: payload?.agent_id, phase: state.phase });
      return { exitCode: 0 };
    }

    default:
      return { exitCode: 0 };
  }
}
