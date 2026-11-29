/**
 * Real end-to-end test spawning `dsh-spec2rtl.cmd headless` (Claude Code command hooks)
 * AND `dsh.cmd headless --patch cordis.native.patch.yml` (native Cordis plugin in default
 * `workspace-write` sandbox) against a local 127.0.0.1 Anthropic Messages SSE server.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadState, PHASES } from '../spec2rtl-dsh-hooks/lib/spec2rtl-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const dshBinRoot = fs.existsSync(path.join(repoRoot, 'node_modules/.bin/dsh.cmd'))
  ? repoRoot
  : (process.env.DSH_ROOT || 'D:/deepseek-harness');

function formatSse(events) {
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join('');
}

function makeTextSse(text, model = 'deepseek-flash') {
  return formatSse([
    {
      type: 'message_start',
      message: {
        id: 'msg_txt',
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        usage: { input_tokens: 12, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ]);
}

function makeToolUseSse(calls, model = 'deepseek-flash') {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_tools',
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        usage: { input_tokens: 20, output_tokens: 0 },
      },
    },
  ];
  calls.forEach((call, idx) => {
    events.push({
      type: 'content_block_start',
      index: idx,
      content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
    });
    events.push({
      type: 'content_block_delta',
      index: idx,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
    });
    events.push({ type: 'content_block_stop', index: idx });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } });
  events.push({ type: 'message_stop' });
  return formatSse(events);
}

function extractAllTextFromMessages(messages) {
  const chunks = [];
  for (const m of messages || []) {
    if (typeof m.content === 'string') chunks.push(m.content);
    else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === 'text' && b.text) chunks.push(b.text);
        if (b?.type === 'tool_result') {
          if (typeof b.content === 'string') chunks.push(b.content);
          else if (Array.isArray(b.content)) {
            for (const sub of b.content) if (sub?.text) chunks.push(sub.text);
          }
        }
      }
    }
  }
  return chunks.join('\n');
}

function startMockServer() {
  const recordedMainRequests = [];
  let mainStep = 0;

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => {
      raw += d.toString();
    });
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/messages')) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const body = JSON.parse(raw || '{}');
      const model = body.model || 'deepseek-flash';
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      if (!hasTools) {
        // Background helper calls (e.g. session title generation)
        res.end(makeTextSse('AES Spec2RTL', model));
        return;
      }

      const step = mainStep++;
      recordedMainRequests.push(body);

      if (step === 0) {
        // Attempt early C++ (must be blocked by PreToolUse!) + write Stage 1 summaries
        res.end(
          makeToolUseSse(
            [
              {
                id: 'call_early_cpp',
                name: 'write',
                input: { file_path: 'src/sub_bytes.cpp', content: 'void sub_bytes() {}' },
              },
              {
                id: 'call_summaries',
                name: 'write',
                input: {
                  file_path: '.spec2rtl/summaries.md',
                  content: '# AES Spec Summary\nFIPS-197 AES SubBytes byte substitution.',
                },
              },
            ],
            model
          )
        );
        return;
      }

      if (step === 1) {
        // Write invalid plan.json -> PostToolUse must block and report Validation Failed
        res.end(
          makeToolUseSse(
            [
              {
                id: 'call_bad_plan',
                name: 'write',
                input: { file_path: '.spec2rtl/plan.json', content: JSON.stringify({ subfunctions: [] }) },
              },
            ],
            model
          )
        );
        return;
      }

      if (step === 2) {
        // Write valid plan.json & info_dictionary.json -> transitions to CODING
        res.end(
          makeToolUseSse(
            [
              {
                id: 'call_good_plan',
                name: 'write',
                input: {
                  file_path: '.spec2rtl/plan.json',
                  content: JSON.stringify({ subfunctions: ['SubBytes'] }, null, 2),
                },
              },
              {
                id: 'call_good_info',
                name: 'write',
                input: {
                  file_path: '.spec2rtl/info_dictionary.json',
                  content: JSON.stringify(
                    [
                      {
                        name: 'SubBytes',
                        inputs: ['state: uint8[16]'],
                        outputs: ['out: uint8[16]'],
                        functionality: 'AES S-box byte substitution',
                        steps: ['Map each byte through affine S-Box table'],
                        reference: 'FIPS-197 Sec 5.1.1',
                      },
                    ],
                    null,
                    2
                  ),
                },
              },
            ],
            model
          )
        );
        return;
      }

      // Step 3+: return text so Stop hook steers up to max_stop_blocks then escalates
      res.end(makeTextSse(`Step ${step} text response`, model));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, recordedMainRequests });
    });
  });
}

function runCmd(cmdPath, args, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(cmdPath, args, {
      cwd,
      env,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function runScenario(label, cmdPath, args, envExtra) {
  console.log(`\n=== Running ${label} ===`);
  const tempWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-ws-'));
  const { server, port, recordedMainRequests } = await startMockServer();
  try {
    const env = { ...process.env };
    delete env.DSH_PERMISSION_MODE;
    delete env.DSH_HOME;
    Object.assign(env, {
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}`,
      DEEPSEEK_API_KEY: 'sk-test-spec2rtl-mock-key',
      ...envExtra,
    });

    const res = await runCmd(cmdPath, args, tempWs, env);
    console.log(`${label} exit code:`, res.code);
    if (res.code !== 0) {
      console.error('STDOUT:', res.stdout);
      console.error('STDERR:', res.stderr);
    }
    assert.equal(res.code, 0, `${label} must exit 0`);
    assert.equal(/did not activate|disabling profile plugin|failed to import/i.test(res.stderr + res.stdout), false, 'Must not disable or fail any plugin');

    if (recordedMainRequests.length < 6) {
      console.error('DEBUG SHORT RUN STDERR:', res.stderr);
      console.error('DEBUG SHORT RUN STDOUT:', res.stdout);
      const traceP = path.join(tempWs, '.spec2rtl', 'trace.jsonl');
      if (fs.existsSync(traceP)) console.error('DEBUG TRACE:', fs.readFileSync(traceP, 'utf8'));
    }
    // Should have: step 0, 1, 2, 3 (initial Stop steer), 4, 5, 6 (3 Stop blocks -> escalate!)
    assert.ok(recordedMainRequests.length >= 6, `Expected >=6 main LLM steps (with Stop steering), got ${recordedMainRequests.length}`);

    const req0Text = extractAllTextFromMessages(recordedMainRequests[0].messages);
    assert.match(req0Text, /Spec2RTL-Agent Workflow Hook \| Phase: UNDERSTANDING/, 'Initial prompt must contain Stage 1 banner');

    const req1Text = extractAllTextFromMessages(recordedMainRequests[1].messages);
    assert.match(req1Text, /Blocked by Spec2RTL Stage 1 Gate/i, 'Blocked early C++ must be reported to model');

    const req2Text = extractAllTextFromMessages(recordedMainRequests[2].messages);
    assert.match(req2Text, /Plan Validation Failed/i, 'Invalid plan.json block must be reported to model');

    const req4Text = extractAllTextFromMessages(recordedMainRequests[4].messages);
    assert.match(req4Text, /Spec2RTL Stop Guard/i, 'Stop hook must steer model before allowing exit');

    assert.equal(fs.existsSync(path.join(tempWs, 'src', 'sub_bytes.cpp')), false, 'Blocked C++ file must not exist on disk');
    assert.ok(fs.existsSync(path.join(tempWs, '.spec2rtl', 'summaries.md')));
    assert.ok(fs.existsSync(path.join(tempWs, '.spec2rtl', 'plan.json')));
    assert.ok(fs.existsSync(path.join(tempWs, '.spec2rtl', 'info_dictionary.json')));

    const st = loadState(tempWs);
    assert.equal(st.spec_path, 'aes_spec.pdf');
    assert.equal(st.phase, PHASES.CODING);
    assert.equal(st.reflection.awaiting_human, true);
    console.log(`[PASS] ${label}: ${recordedMainRequests.length} LLM steps, early C++ blocked, plan validated, Stage 2 reached, Stop steered -> escalated!`);
  } finally {
    server.close();
    fs.rmSync(tempWs, { recursive: true, force: true });
    const dshSessionsDir = path.join(repoRoot, '.dsh', 'sessions');
    const wsBase = path.basename(tempWs);
    if (fs.existsSync(dshSessionsDir)) {
      for (const entry of fs.readdirSync(dshSessionsDir)) {
        if (entry.includes(wsBase)) {
          fs.rmSync(path.join(dshSessionsDir, entry), { recursive: true, force: true });
        }
      }
    }
  }
}

async function runScenarioMultiagentNativeSv(tempHome) {
  console.log('\n=== Running Scenario C (cordis.multiagent.patch.yml: Presets + Ralph + Native SV + RAG + Tools) ===');
  const tempWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-ma-'));
  let mainStep = 0;
  const recorded = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d.toString(); });
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/messages')) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const body = JSON.parse(raw || '{}');
      const model = body.model || 'deepseek-flash';
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      if (!hasTools) {
        res.end(makeTextSse('Native SV Multiagent Test', model));
        return;
      }
      const step = mainStep++;
      recorded.push(body);
      if (step === 0) {
        // Confirm custom EDA/RAG/Ralph/Subagent tools are mounted!
        res.end(
          makeToolUseSse(
            [
              {
                id: 'ma_sum',
                name: 'write',
                input: { file_path: '.spec2rtl/summaries.md', content: '# AES Native SV Spec\nModule: SubBytes' },
              },
              {
                id: 'ma_plan',
                name: 'write',
                input: {
                  file_path: '.spec2rtl/plan.json',
                  content: JSON.stringify({ target_flow: 'native_sv', subfunctions: [{ name: 'SubBytes', calls: [], complexity: 'simple' }] }),
                },
              },
              {
                id: 'ma_info',
                name: 'write',
                input: {
                  file_path: '.spec2rtl/info_dictionary.json',
                  content: JSON.stringify([
                    {
                      name: 'SubBytes',
                      inputs: ['in_byte[7:0]'],
                      outputs: ['out_byte[7:0]'],
                      functionality: 'S-Box lookup',
                      steps: ['Return SBOX[in_byte]'],
                      reference: 'FIPS-197 Sec 5.1.1',
                    },
                  ]),
                },
              },
            ],
            model
          )
        );
        return;
      }
      if (step === 1) {
        res.end(
          makeToolUseSse(
            [
              { id: 'ma_rag', name: 'spec2rtl_rag_query', arguments: undefined, input: { query: 'aes sbox lut' } },
              { id: 'ma_pseudo', name: 'write', input: { file_path: '.spec2rtl/pseudocode/SubBytes.md', content: '# SubBytes pseudocode' } },
              { id: 'ma_py', name: 'write', input: { file_path: 'src/sub_bytes.py', content: 'def sub_bytes(x): return x ^ 0x63\n' } },
              {
                id: 'ma_py_test',
                name: 'write',
                input: { file_path: 'tests/test_sub_bytes.py', content: 'import unittest\nclass T(unittest.TestCase):\n  def test_ok(self): self.assertEqual(0 ^ 0x63, 0x63)\n' },
              },
            ],
            model
          )
        );
        return;
      }
      if (step === 2) {
        res.end(
          makeToolUseSse(
            [{ id: 'ma_run_py', name: 'python_golden_test', input: { test_path: 'tests/test_sub_bytes.py' } }],
            model
          )
        );
        return;
      }
      if (step === 3) {
        // Now write direct SystemVerilog (.sv) — must be ALLOWED in native_sv mode after Python verify!
        res.end(
          makeToolUseSse(
            [
              { id: 'ma_sv', name: 'write', input: { file_path: 'rtl/sub_bytes.sv', content: 'module sub_bytes(input logic [7:0] a, output logic [7:0] y); assign y = a ^ 8\'h63; endmodule\n' } },
              { id: 'ma_st', name: 'spec2rtl_status', input: {} },
            ],
            model
          )
        );
        return;
      }
      res.end(makeTextSse(`Multi-agent step ${step}`, model));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const env = { ...process.env };
    delete env.DSH_PERMISSION_MODE;
    env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${port}`;
    env.DEEPSEEK_API_KEY = 'sk-test-spec2rtl-mock-key';
    env.DSH_HOME = tempHome;

    const dshCmd = path.join(dshBinRoot, 'node_modules', '.bin', 'dsh.cmd');
    const multiPatch = path.join(repoRoot, 'spec2rtl-dsh-hooks', 'cordis.multiagent.patch.yml');
    const res = await runCmd(
      `"${dshCmd}"`,
      [
        '--profile',
        'headless',
        '--patch',
        `"${multiPatch}"`,
        '"Implement SubBytes in SystemVerilog from aes_spec.pdf"',
        '--json',
      ],
      tempWs,
      env
    );
    if (res.code !== 0) {
      console.error('Scenario C STDOUT:', res.stdout);
      console.error('Scenario C STDERR:', res.stderr);
    }
    assert.equal(res.code, 0, 'Scenario C must exit 0');
    assert.equal(/did not activate|disabling profile plugin|failed to import/i.test(res.stderr + res.stdout), false, `Scenario C must activate all presets/plugins without warnings:\n${res.stderr}`);
    assert.ok(recorded.length >= 4);

    // Check mounted tools visible to LLM include Ralph, Subagent presets, ApplyPatch & custom EDA tools
    const toolNames = new Set((recorded[0].tools || []).map((t) => t.name));
    for (const expected of ['spec2rtl_status', 'spec2rtl_rag_query', 'python_golden_test', 'cpp_diff_test', 'vcd_inspect', 'rtl_lint', 'rtl_sim', 'yosys_synth', 'apply_patch', 'subagent', 'ralph']) {
      assert.ok(toolNames.has(expected), `Expected mounted tool "${expected}" in Scenario C`);
    }
    const subagentTool = (recorded[0].tools || []).find((t) => t.name === 'subagent');
    const subagentJson = JSON.stringify(subagentTool || {});
    for (const presetId of ['spec2rtl-orchestrator', 'spec-architect', 'pseudo-coder', 'python-coder', 'coder-workhorse', 'cross-auditor']) {
      assert.ok(subagentJson.includes(presetId), `Expected active preset "${presetId}" in subagent schema`);
    }

    // Confirm runtime PromptContext contains Pinned Contract on step 1 while static system prefix stays KV-cache stable!
    assert.equal(recorded[1].system, recorded[0].system, 'System prompt prefix must stay static across steps for KV cache');
    const msgs1 = JSON.stringify(recorded[1].messages || '');
    assert.match(msgs1, /spec2rtl_pinned_contract/);

    assert.ok(fs.existsSync(path.join(tempWs, 'rtl', 'sub_bytes.sv')), 'rtl/sub_bytes.sv must exist on disk');
    const st = loadState(tempWs);
    assert.equal(st.target_flow, 'native_sv');
    assert.equal(st.subfunctions[0].python_verified, true);
    assert.equal(st.subfunctions[0].sv_path, 'rtl/sub_bytes.sv');
    console.log(`[PASS] Scenario C (cordis.multiagent.patch.yml): tools=${toolNames.size}, pinned contract verified, native_sv .sv written cleanly!`);
  } finally {
    server.close();
    fs.rmSync(tempWs, { recursive: true, force: true });
  }
}

async function main() {
  const tempNativeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-home-'));
  const repoDshHome = path.join(repoRoot, '.dsh');
  const dshSpec2rtlCmd = path.join(repoRoot, 'dsh-spec2rtl.cmd');
  const dshCmd = path.join(dshBinRoot, 'node_modules', '.bin', 'dsh.cmd');
  const nativePatch = path.join(repoRoot, 'spec2rtl-dsh-hooks', 'cordis.native.patch.yml');
  try {
    // Scenario A: Command hooks (dsh-spec2rtl.cmd -> DSH_PERMISSION_MODE=danger-full-access)
    await runScenario(
      'Scenario A (dsh-spec2rtl.cmd + hooks.json)',
      `"${dshSpec2rtlCmd}"`,
      ['headless', '"Implement AES specification from aes_spec.pdf"', '--json'],
      { DSH_HOME: repoDshHome }
    );

    // Scenario B: Native Cordis plugin in DEFAULT workspace-write mode (NO DSH_PERMISSION_MODE override!)
    await runScenario(
      'Scenario B (dsh.cmd + native cordis.native.patch.yml in default workspace-write)',
      `"${dshCmd}"`,
      [
        '--profile',
        'headless',
        '--patch',
        `"${nativePatch}"`,
        '"Implement AES specification from aes_spec.pdf"',
        '--json',
      ],
      { DSH_HOME: tempNativeHome }
    );

    // Scenario C: Full Multi-Agent + Ralph Loop + Presets + EDA/RAG tools bundle (cordis.multiagent.patch.yml)
    await runScenarioMultiagentNativeSv(tempNativeHome);

    console.log('\nALL REAL DSH HEADLESS E2E SCENARIOS PASSED!');
  } finally {
    fs.rmSync(tempNativeHome, { recursive: true, force: true });
    for (const runtimeEntry of ['.anonymous-user-id', 'profiles', 'storages', 'sessions']) {
      fs.rmSync(path.join(repoDshHome, runtimeEntry), { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('Headless E2E FAILED:', err);
  process.exitCode = 1;
});
