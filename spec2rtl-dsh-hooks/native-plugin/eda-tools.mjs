/**
 * Deterministic Hardware, Simulation, VCD & RAG Tools for DeepSeek Harness (dsh >= 0.2.2-rc.5).
 * Registers schema-validated tools via `defineTool` so they work in normal agent chat,
 * subagents, `workflow-ptc`, and `tool-ralph` loops.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

import { inspectVcdDelta } from '../lib/vcd-inspector.mjs';
import { retrieveHardwarePatterns, formatRagContextBlock } from '../lib/rag-bridge.mjs';
import {
  loadState,
  loadLessons,
  getReadySubfunctions,
  resolveTargetFlow,
  isSubfunctionVerified,
} from '../lib/spec2rtl-engine.mjs';

const execFileAsync = promisify(execFile);

function resolveDefineTool() {
  const candidates = [
    import.meta.url,
    new URL('../../node_modules/@deepseek-ai/dsh-base/package.json', import.meta.url).href,
    process.env.DSH_ROOT ? path.join(process.env.DSH_ROOT, 'node_modules/@deepseek-ai/dsh-base/package.json') : '',
    'D:/deepseek-harness/node_modules/@deepseek-ai/dsh-base/package.json',
  ].filter(Boolean);
  for (const base of candidates) {
    try {
      const req = createRequire(base);
      const mod = req('@deepseek-ai/dsh-tools');
      if (typeof mod?.defineTool === 'function') return mod.defineTool;
    } catch {
      // Try next resolution root
    }
  }
  return null;
}

async function runExec(cmd, args, cwd, timeoutMs = 30000, signal = undefined) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      timeout: timeoutMs,
      signal,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 4,
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: stdout || '',
      stderr: stderr || '',
    };
  } catch (err) {
    const notFound = err?.code === 'ENOENT';
    return {
      ok: false,
      notFound,
      exitCode: typeof err?.code === 'number' ? err.code : 1,
      stdout: err?.stdout ? String(err.stdout) : '',
      stderr: err?.stderr ? String(err.stderr) : err?.message || String(err),
    };
  }
}

async function findExecutable(candidates) {
  const probeCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of candidates) {
    const res = await runExec(probeCmd, [name], process.cwd(), 3000);
    if (res.ok && res.stdout.trim()) return name;
  }
  return null;
}

/**
 * Register Spec2RTL workflow, RAG, VCD, and EDA verification tools onto `ctx.tools`.
 */
export function registerEdaTools(ctx, resolveCwdFn) {
  const tools = ctx.get?.('tools');
  const defineTool = resolveDefineTool();
  if (!tools || typeof tools.register !== 'function' || !defineTool) return;

  const getCwd = async (exec) => (resolveCwdFn ? await resolveCwdFn(ctx, exec?.agent, exec?.signal) : process.cwd());

  tools.register(
    defineTool({
      name: 'spec2rtl_status',
      description:
        'Inspect current Spec2RTL-Agent workflow phase, target flow (hls_cpp/native_sv/dual), contract lock state, DAG Wave ready sub-functions, and learned Prompt Optimizer lessons.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
        },
        render: (_args, val) => [{ type: 'text', text: JSON.stringify(val, null, 2) }],
      },
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const cwd = await getCwd(exec);
        const state = loadState(cwd);
        const lessons = loadLessons(cwd);
        const flow = resolveTargetFlow(state.target_flow);
        const ready = getReadySubfunctions(state).map((s) => ({
          name: s.name,
          wave: s.wave ?? 0,
          complexity: s.complexity || 'simple',
          calls: s.calls || [],
        }));
        return {
          phase: state.phase,
          target_flow: flow,
          contract_locked: Boolean(state.contract_locked),
          active_subfunction: state.active_subfunction,
          ready_wave_subfunctions: ready,
          subfunctions: state.subfunctions.map((s) => ({
            name: s.name,
            wave: s.wave ?? 0,
            calls: s.calls || [],
            pseudocode_verified: Boolean(s.pseudocode_verified),
            python_verified: Boolean(s.python_verified),
            cpp_verified: Boolean(s.cpp_verified),
            sv_verified: Boolean(s.sv_verified),
            verified_for_flow: isSubfunctionVerified(s, flow),
          })),
          recent_lessons: lessons.slice(-5),
        };
      },
    })
  );

  tools.register(
    defineTool({
      name: 'spec2rtl_rag_query',
      description:
        'Retrieve up to 2 concise synthesizable SystemVerilog or C++ HLS reference patterns from the Spec2RTL RAG bridge/corpus.',
      parameters: {
        query: { type: 'string', required: true, description: 'Module role, algorithm, or hardware pattern keywords' },
        limit: { type: 'number', description: 'Maximum patterns to return (capped at 2)' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, val) => [{ type: 'text', text: val.formatted || JSON.stringify(val) }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const cwd = await getCwd(exec);
        const state = loadState(cwd);
        const res = await retrieveHardwarePatterns(args.query, {
          cwd,
          targetFlow: resolveTargetFlow(state.target_flow),
          limit: args.limit ?? 2,
          timeoutMs: 1500,
        });
        return {
          ok: true,
          source: res.source,
          count: res.patterns.length,
          patterns: res.patterns,
          formatted: formatRagContextBlock(res.patterns) || 'No matching hardware reference patterns found.',
        };
      },
    })
  );

  tools.register(
    defineTool({
      name: 'python_golden_test',
      description:
        'Run Python golden model tests for a sub-function using pytest (if installed) or python -m unittest / direct execution fallback.',
      parameters: {
        test_path: { type: 'string', required: true, description: 'Relative path to Python test file or directory' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, val) => [{ type: 'text', text: val.summary || JSON.stringify(val) }],
      },
      async execute(args, exec) {
        const cwd = await getCwd(exec);
        const target = path.resolve(cwd, args.test_path);
        const py = (await findExecutable(['python', 'python3', 'py'])) || 'python';

        // Prefer pytest if available; fall back cleanly to unittest or direct script execution
        const hasPytest = await runExec(py, ['-m', 'pytest', '--version'], cwd, 3000, exec.signal);
        let run;
        let runner = 'pytest';
        if (hasPytest.ok) {
          run = await runExec(py, ['-m', 'pytest', '-q', args.test_path], cwd, 30000, exec.signal);
        } else if (fs.existsSync(target) && fs.readFileSync(target, 'utf8').includes('unittest')) {
          runner = 'unittest';
          run = await runExec(py, ['-m', 'unittest', args.test_path], cwd, 30000, exec.signal);
        } else {
          runner = 'python';
          run = await runExec(py, [args.test_path], cwd, 30000, exec.signal);
        }

        const combined = [run.stdout, run.stderr, `[exit code: ${run.exitCode}]`].filter(Boolean).join('\n');
        return {
          ok: run.ok,
          runner,
          exitCode: run.exitCode,
          summary: combined.slice(0, 4000),
        };
      },
    })
  );

  tools.register(
    defineTool({
      name: 'cpp_diff_test',
      description:
        'Compile C++ implementation and differential testbench with g++/clang++ and execute the binary with a 30s timeout.',
      parameters: {
        sources: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: 'Relative C++ source and testbench file paths',
        },
        std: { type: 'string', description: 'C++ standard (default: c++17)' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, val) => [{ type: 'text', text: val.summary || JSON.stringify(val) }],
      },
      async execute(args, exec) {
        const cwd = await getCwd(exec);
        const compiler = await findExecutable(['g++', 'clang++']);
        if (!compiler) {
          return {
            ok: false,
            available: false,
            summary: 'Error: Neither g++ nor clang++ was found on PATH.',
          };
        }
        const stdFlag = `-std=${args.std || 'c++17'}`;
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec2rtl-cpp-'));
        const exePath = path.join(tmpDir, process.platform === 'win32' ? 'tb.exe' : 'tb');
        try {
          const compileRes = await runExec(
            compiler,
            [stdFlag, '-O2', '-Wall', ...args.sources, '-o', exePath],
            cwd,
            30000,
            exec.signal
          );
          if (!compileRes.ok) {
            return {
              ok: false,
              available: true,
              stage: 'compile',
              exitCode: compileRes.exitCode,
              summary: [compileRes.stdout, compileRes.stderr, `[exit code: ${compileRes.exitCode}]`]
                .filter(Boolean)
                .join('\n')
                .slice(0, 4000),
            };
          }
          const simRes = await runExec(exePath, [], cwd, 30000, exec.signal);
          return {
            ok: simRes.ok,
            available: true,
            stage: 'run',
            exitCode: simRes.exitCode,
            summary: [simRes.stdout, simRes.stderr, `[exit code: ${simRes.exitCode}]`]
              .filter(Boolean)
              .join('\n')
              .slice(0, 4000),
          };
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    })
  );

  tools.register(
    defineTool({
      name: 'vcd_inspect',
      description:
        'Extract a compact Markdown cycle table around the first failing timestamp or cycle from a VCD waveform file without loading raw VCD dumps into context.',
      parameters: {
        vcd_path: { type: 'string', required: true, description: 'Relative path to the .vcd waveform file' },
        fail_cycle: { type: 'number', description: 'Optional explicit failure clock cycle index' },
        fail_time: { type: 'number', description: 'Optional explicit failure timestamp' },
        before_cycles: { type: 'number', description: 'Cycles before failure to include (default: 5)' },
        after_cycles: { type: 'number', description: 'Cycles after failure to include (default: 2)' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, val) => [{ type: 'text', text: val.markdown || JSON.stringify(val) }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const cwd = await getCwd(exec);
        const full = path.resolve(cwd, args.vcd_path);
        if (!fs.existsSync(full)) {
          return { ok: false, markdown: `Error: VCD file not found: ${args.vcd_path}` };
        }
        const vcdText = fs.readFileSync(full, 'utf8');
        return inspectVcdDelta(vcdText, {
          failCycle: args.fail_cycle ?? null,
          failTime: args.fail_time ?? null,
          beforeCycles: args.before_cycles ?? 5,
          afterCycles: args.after_cycles ?? 2,
        });
      },
    })
  );

  tools.register(
    defineTool({
      name: 'rtl_lint',
      description: 'Run Verilator (--lint-only -Wall) on Verilog/SystemVerilog files.',
      parameters: {
        files: { type: 'array', items: { type: 'string' }, required: true, description: 'RTL .v/.sv files to lint' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, val) => [{ type: 'text', text: val.summary || JSON.stringify(val) }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const cwd = await getCwd(exec);
        const verilator = await findExecutable(['verilator']);
        if (!verilator) {
          return {
            ok: false,
            available: false,
            tool: 'verilator',
            summary: 'verilator is not installed on this host PATH. Install Verilator or OSS CAD Suite to enable rtl_lint.',
          };
        }
        const res = await runExec(verilator, ['--lint-only', '-Wall', ...args.files], cwd, 30000, exec.signal);
        return {
          ok: res.ok,
          available: true,
          exitCode: res.exitCode,
          summary: [res.stdout, res.stderr, `[exit code: ${res.exitCode}]`].filter(Boolean).join('\n').slice(0, 4000),
        };
      },
    })
  );

  tools.register(
    defineTool({
      name: 'rtl_sim',
      description: 'Compile and simulate Verilog/SystemVerilog files with Icarus Verilog (iverilog + vvp) with a 30s timeout.',
      parameters: {
        files: { type: 'array', items: { type: 'string' }, required: true, description: 'RTL + testbench .v/.sv files' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, val) => [{ type: 'text', text: val.summary || JSON.stringify(val) }],
      },
      async execute(args, exec) {
        const cwd = await getCwd(exec);
        const iverilog = await findExecutable(['iverilog']);
        const vvp = await findExecutable(['vvp']);
        if (!iverilog || !vvp) {
          return {
            ok: false,
            available: false,
            tool: 'iverilog/vvp',
            summary: 'iverilog/vvp is not installed on this host PATH. Install Icarus Verilog or OSS CAD Suite to enable rtl_sim.',
          };
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec2rtl-sim-'));
        const outVvp = path.join(tmpDir, 'sim.vvp');
        try {
          const cRes = await runExec(iverilog, ['-g2012', '-o', outVvp, ...args.files], cwd, 30000, exec.signal);
          if (!cRes.ok) {
            return {
              ok: false,
              available: true,
              stage: 'compile',
              exitCode: cRes.exitCode,
              summary: [cRes.stdout, cRes.stderr, `[exit code: ${cRes.exitCode}]`].filter(Boolean).join('\n').slice(0, 4000),
            };
          }
          const sRes = await runExec(vvp, [outVvp], cwd, 30000, exec.signal);
          return {
            ok: sRes.ok,
            available: true,
            stage: 'simulate',
            exitCode: sRes.exitCode,
            summary: [sRes.stdout, sRes.stderr, `[exit code: ${sRes.exitCode}]`].filter(Boolean).join('\n').slice(0, 4000),
          };
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    })
  );

  tools.register(
    defineTool({
      name: 'yosys_synth',
      description: 'Run Yosys synthesizability & latch check on Verilog/SystemVerilog modules.',
      parameters: {
        files: { type: 'array', items: { type: 'string' }, required: true, description: 'RTL .v/.sv files' },
        top: { type: 'string', required: true, description: 'Top module name for synth -top' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, val) => [{ type: 'text', text: val.summary || JSON.stringify(val) }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const cwd = await getCwd(exec);
        const yosys = await findExecutable(['yosys']);
        if (!yosys) {
          return {
            ok: false,
            available: false,
            tool: 'yosys',
            summary: 'yosys is not installed on this host PATH. Install Yosys / OSS CAD Suite to enable yosys_synth.',
          };
        }
        const script = `read_verilog -sv ${args.files.join(' ')}; hierarchy -check -top ${args.top}; proc; opt; stat`;
        const res = await runExec(yosys, ['-q', '-p', script], cwd, 30000, exec.signal);
        return {
          ok: res.ok,
          available: true,
          exitCode: res.exitCode,
          summary: [res.stdout, res.stderr, `[exit code: ${res.exitCode}]`].filter(Boolean).join('\n').slice(0, 4000),
        };
      },
    })
  );
}
