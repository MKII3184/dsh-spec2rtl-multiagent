import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localBasePkg = path.resolve(__dirname, '../../node_modules/@deepseek-ai/dsh-base/package.json');
const dshRoot = fs.existsSync(localBasePkg)
  ? path.resolve(__dirname, '../..')
  : (process.env.DSH_ROOT || 'D:/deepseek-harness');
const baseReq = createRequire(path.join(dshRoot, 'node_modules/@deepseek-ai/dsh-base/package.json'));
const dshReq = createRequire(path.join(dshRoot, 'node_modules/@deepseek-ai/dsh/package.json'));

const { Context } = baseReq('@deepseek-ai/cordis');
const { SessionStore } = baseReq('@deepseek-ai/dsh-session');
const jsonlPersistence = baseReq('@deepseek-ai/dsh-session-persistence-jsonl');
const { SessionProjectionRegistry } = baseReq('@deepseek-ai/dsh-session-projection');
const { SystemPrompt } = baseReq('@deepseek-ai/dsh-system-prompt');
const { LocalFileSystem } = baseReq('@deepseek-ai/dsh-fs-local');
const { WorkingDirectoryService } = baseReq('@deepseek-ai/dsh-working-directory');
const { AgentRegistry, assembleContextFor } = baseReq('@deepseek-ai/dsh-agent');
const { LlmRuntime, LlmAdapter } = baseReq('@deepseek-ai/dsh-llm');
const { ToolsService } = baseReq('@deepseek-ai/dsh-tools');
const dshToolExecutorNative = baseReq('@deepseek-ai/dsh-tool-executor-native');
const { AgentLoop } = baseReq('@deepseek-ai/dsh-agent-loop');
const dshToolFs = baseReq('@deepseek-ai/dsh-tool-fs');

import * as nativePlugin from '../native-plugin/index.mjs';
import * as rolePresetPlugin from '../native-plugin/role-preset.mjs';
import { parseVcd, inspectVcdDelta } from '../lib/vcd-inspector.mjs';
import { retrieveHardwarePatterns, formatRagContextBlock } from '../lib/rag-bridge.mjs';
import {
  PHASES,
  TARGET_FLOWS,
  computeExecutionWaves,
  getReadySubfunctions,
  loadState,
  handleHookEvent,
} from '../lib/spec2rtl-engine.mjs';

function writeAbs(cwd, relPath, content) {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

class DummyLlm extends LlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: provider };
  }
  async *stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

test('VCD Delta Inspector parses IEEE 1364 waveform and extracts compact failure window', () => {
  const sampleVcd = [
    '$timescale 1ns $end',
    '$scope module tb $end',
    '$var wire 1 ! clk $end',
    '$var wire 1 " rst_n $end',
    '$var wire 5 # wr_ptr $end',
    '$var wire 1 $ err_flag $end',
    '$upscope $end',
    '$enddefinitions $end',
    '#0',
    '0!',
    '0"',
    'b00000 #',
    '0$',
    '#5',
    '1!',
    '#10',
    '0!',
    '1"',
    '#15',
    '1!',
    'b00001 #',
    '#20',
    '0!',
    '#25',
    '1!',
    'b10000 #',
    '1$',
    '#30',
    '0!',
    '#35',
    '1!',
    '1$',
    '#40',
    '0!',
  ].join('\n');

  const parsed = parseVcd(sampleVcd);
  assert.equal(parsed.signals.length, 4);
  assert.ok(parsed.snapshots.length >= 6);

  const delta = inspectVcdDelta(sampleVcd, { beforeCycles: 2, afterCycles: 1 });
  assert.equal(delta.ok, true);
  assert.equal(delta.failTime, 25);
  assert.equal(delta.failCycle, 3);
  assert.match(delta.markdown, /\*\*3 \(FAIL\)\*\*/);
  assert.ok(delta.markdown.split('\n').length < 15);
});

test('RAG Bridge retrieves K<=2 patterns by target_flow, loads workspace corpus, and times out safely', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spec2rtl-rag-'));
  try {
    writeAbs(
      cwd,
      '.spec2rtl/rag_corpus/custom_uart.sv',
      'module custom_uart(input logic clk, input logic rst_n); endmodule'
    );

    const svRes = await retrieveHardwarePatterns('uart fsm sync fifo', {
      cwd,
      targetFlow: 'native_sv',
      limit: 5, // caller asks 5 -> must cap at K<=2
    });
    assert.equal(svRes.ok, true);
    assert.ok(svRes.patterns.length >= 1 && svRes.patterns.length <= 2);

    const formatted = formatRagContextBlock(svRes.patterns);
    assert.match(formatted, /<reference_hardware_pattern/);
    assert.match(formatted, /info_dictionary\.json/);

    // External unreachable RAG endpoint falls back smoothly within timeout without throwing
    const fallbackRes = await retrieveHardwarePatterns('aes subbytes hls', {
      cwd,
      targetFlow: 'hls_cpp',
      url: 'http://127.0.0.1:59998/query',
      timeoutMs: 120,
    });
    assert.equal(fallbackRes.ok, true);
    assert.ok(fallbackRes.patterns.length >= 1);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('DAG Wave Scheduler, Role Guards, Contract Lock, and Native SV Dual-Mode workflow', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spec2rtl-dag-'));
  try {
    handleHookEvent('SessionStart', { cwd, source: 'startup' });
    writeAbs(cwd, '.spec2rtl/summaries.md', '# AES Dual-Mode Spec\nDecomposed into 4 DAG sub-functions.');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: '.spec2rtl/summaries.md' },
      tool_response: 'ok',
    });

    const plan = {
      target_flow: 'native_sv',
      subfunctions: [
        { name: 'SubBytes', calls: [], complexity: 'simple' },
        { name: 'ShiftRows', calls: [], complexity: 'simple' },
        { name: 'KeyExpansion', calls: ['SubBytes'], complexity: 'complex' },
        { name: 'Cipher', calls: ['SubBytes', 'ShiftRows', 'KeyExpansion'], complexity: 'complex' },
      ],
    };
    writeAbs(cwd, '.spec2rtl/plan.json', JSON.stringify(plan, null, 2));
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: '.spec2rtl/plan.json' },
      tool_response: 'ok',
    });

    const info = plan.subfunctions.map((s) => ({
      name: s.name,
      inputs: ['clk', 'rst_n', 'in'],
      outputs: ['out'],
      functionality: `${s.name} block`,
      steps: ['Step 1'],
      reference: 'FIPS-197',
    }));
    writeAbs(cwd, '.spec2rtl/info_dictionary.json', JSON.stringify(info, null, 2));
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: '.spec2rtl/info_dictionary.json' },
      tool_response: 'ok',
    });

    let st = loadState(cwd);
    assert.equal(st.target_flow, TARGET_FLOWS.NATIVE_SV);
    assert.equal(st.contract_locked, true);
    assert.equal(st.phase, PHASES.CODING);

    computeExecutionWaves(st.subfunctions);
    assert.deepEqual(
      st.subfunctions.map((s) => [s.name, s.wave]),
      [
        ['SubBytes', 0],
        ['ShiftRows', 0],
        ['KeyExpansion', 1],
        ['Cipher', 2],
      ]
    );
    assert.deepEqual(
      getReadySubfunctions(st).map((s) => s.name),
      ['SubBytes', 'ShiftRows']
    );

    // Contract Lock blocks coder from editing info_dictionary.json in CODING phase
    const lockRes = handleHookEvent('PreToolUse', {
      cwd,
      agent_role: 'verilog-coder',
      tool_name: 'write',
      tool_input: { file_path: '.spec2rtl/info_dictionary.json' },
    });
    assert.equal(lockRes.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    // Role Guard blocks python-coder from writing .sv and verilog-coder from writing .py
    assert.equal(
      handleHookEvent('PreToolUse', {
        cwd,
        agent_role: 'python-coder',
        tool_name: 'write',
        tool_input: { file_path: 'rtl/sub_bytes.sv' },
      }).stdoutJson?.hookSpecificOutput?.permissionDecision,
      'deny'
    );
    assert.equal(
      handleHookEvent('PreToolUse', {
        cwd,
        agent_role: 'verilog-coder',
        tool_name: 'write',
        tool_input: { file_path: 'src/sub_bytes.py' },
      }).stdoutJson?.hookSpecificOutput?.permissionDecision,
      'deny'
    );

    // DAG Wave Gate blocks Wave 2 Cipher.py before Wave 0 SubBytes finishes
    const waveBlock = handleHookEvent('PreToolUse', {
      cwd,
      agent_role: 'python-coder',
      tool_name: 'write',
      tool_input: { file_path: 'src/cipher.py' },
    });
    assert.equal(waveBlock.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(waveBlock.stdoutJson?.hookSpecificOutput?.permissionDecisionReason, /DAG Wave Gate/i);

    // Complete Wave 0 (SubBytes & ShiftRows) in Native SV flow
    for (const name of ['SubBytes', 'ShiftRows']) {
      const snake = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      writeAbs(cwd, `.spec2rtl/pseudocode/${snake}.md`, `# ${name}`);
      handleHookEvent('PostToolUse', { cwd, agent_role: 'pseudo-coder', tool_name: 'write', tool_input: { file_path: `.spec2rtl/pseudocode/${snake}.md` }, tool_response: 'ok' });

      // Native SV must block .sv BEFORE Python golden model is verified
      assert.equal(
        handleHookEvent('PreToolUse', {
          cwd,
          agent_role: 'verilog-coder',
          tool_name: 'write',
          tool_input: { file_path: `rtl/${snake}.sv` },
        }).stdoutJson?.hookSpecificOutput?.permissionDecision,
        'deny'
      );

      writeAbs(cwd, `src/${snake}.py`, `def ${snake}(): return 1`);
      handleHookEvent('PostToolUse', { cwd, agent_role: 'python-coder', tool_name: 'write', tool_input: { file_path: `src/${snake}.py` }, tool_response: 'ok' });
      handleHookEvent('PostToolUse', { cwd, tool_name: 'python_golden_test', tool_input: { test_path: `tests/test_${snake}.py` }, tool_response: 'OK [exit code: 0]' });

      // After Python verification, Native SV allows direct .sv writes!
      const svPre = handleHookEvent('PreToolUse', {
        cwd,
        agent_role: 'verilog-coder',
        tool_name: 'write',
        tool_input: { file_path: `rtl/${snake}.sv` },
      });
      assert.notEqual(svPre.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.notEqual(svPre.stdoutJson?.hookSpecificOutput?.permissionDecision, 'ask');

      // Preset role `coder-workhorse` is scoped: allowed .sv/.cpp, blocked from editing .py or plan.json
      const whSv = handleHookEvent('PreToolUse', { cwd, agent_role: 'coder-workhorse', tool_name: 'write', tool_input: { file_path: `rtl/${snake}.sv` } });
      assert.notEqual(whSv.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
      const whPy = handleHookEvent('PreToolUse', { cwd, agent_role: 'coder-workhorse', tool_name: 'write', tool_input: { file_path: `src/${snake}.py` } });
      assert.equal(whPy.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(whPy.stdoutJson?.hookSpecificOutput?.permissionDecisionReason, /Role Guard.*coder-workhorse/i);

      writeAbs(cwd, `rtl/${snake}.sv`, `module ${snake}(); endmodule`);
      handleHookEvent('PostToolUse', { cwd, agent_role: 'verilog-coder', tool_name: 'write', tool_input: { file_path: `rtl/${snake}.sv` }, tool_response: 'ok' });
      handleHookEvent('PostToolUse', { cwd, tool_name: 'rtl_sim', tool_input: { files: [`rtl/${snake}.sv`] }, tool_response: 'ALL TESTS PASSED\n[exit code: 0]' });
    }

    // Now Wave 1 (KeyExpansion) is ready!
    st = loadState(cwd);
    assert.deepEqual(
      getReadySubfunctions(st).map((s) => s.name),
      ['KeyExpansion']
    );

    // Finish KeyExpansion & Cipher -> Native SV completes pipeline cleanly
    for (const name of ['KeyExpansion', 'Cipher']) {
      const snake = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      writeAbs(cwd, `.spec2rtl/pseudocode/${snake}.md`, `# ${name}`);
      handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: `.spec2rtl/pseudocode/${snake}.md` }, tool_response: 'ok' });
      writeAbs(cwd, `src/${snake}.py`, `def ${snake}(): return 1`);
      handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: `src/${snake}.py` }, tool_response: 'ok' });
      handleHookEvent('PostToolUse', { cwd, tool_name: 'python_golden_test', tool_input: { test_path: `tests/test_${snake}.py` }, tool_response: 'OK [exit code: 0]' });
      writeAbs(cwd, `rtl/${snake}.sv`, `module ${snake}(); endmodule`);
      handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: `rtl/${snake}.sv` }, tool_response: 'ok' });
      handleHookEvent('PostToolUse', { cwd, tool_name: 'rtl_sim', tool_input: { files: [`rtl/${snake}.sv`] }, tool_response: 'ALL TESTS PASSED\n[exit code: 0]' });
    }

    assert.equal(loadState(cwd).phase, PHASES.COMPLETED);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Live Cordis Native Plugin runs real python_golden_test, cpp_diff_test (g++), vcd_inspect, Pinned Contract, and Monotonic Guard', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec2rtl-live-tools-'));
  const workspaceDir = path.join(rootTmp, 'workspace');
  const sessionsDir = path.join(rootTmp, 'sessions');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  const ctx = new Context();
  try {
    const forks = [
      ctx.plugin(SessionProjectionRegistry),
      ctx.plugin(SessionStore),
      ctx.plugin(jsonlPersistence, { root: sessionsDir }),
      ctx.plugin(LocalFileSystem),
      ctx.plugin(SystemPrompt),
      ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspaceDir }),
      ctx.plugin(AgentRegistry),
      ctx.plugin(ToolsService),
      ctx.plugin(dshToolExecutorNative),
      ctx.plugin(LlmRuntime),
      ctx.plugin(AgentLoop, { agents: [] }),
      ctx.plugin(dshToolFs, { applyPatch: true }),
      ctx.plugin(rolePresetPlugin, { role: 'coder-workhorse', instructions: 'Follow contract.' }),
      ctx.plugin(nativePlugin),
    ];
    await Promise.all(forks);
    ctx.llm.registerAdapter(['mock'], new DummyLlm());

    const agent = await ctx.agentLoop.create(
      'live-tools-session',
      { provider: 'mock', model: 'mock-model' },
      { cwd: workspaceDir }
    );

    // Prepare Stage 1 artifacts
    writeAbs(workspaceDir, '.spec2rtl/summaries.md', '# AES SubBytes spec summary.');
    handleHookEvent('PostToolUse', { cwd: workspaceDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/summaries.md' }, tool_response: 'ok' });
    writeAbs(workspaceDir, '.spec2rtl/plan.json', JSON.stringify({ subfunctions: ['SubBytes'] }));
    handleHookEvent('PostToolUse', { cwd: workspaceDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/plan.json' }, tool_response: 'ok' });
    writeAbs(
      workspaceDir,
      '.spec2rtl/info_dictionary.json',
      JSON.stringify([
        {
          name: 'SubBytes',
          inputs: ['x: uint8'],
          outputs: ['y: uint8'],
          functionality: 'S-Box byte map',
          steps: ['XOR +1'],
          reference: 'Spec Sec 1',
        },
      ])
    );
    handleHookEvent('PostToolUse', { cwd: workspaceDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/info_dictionary.json' }, tool_response: 'ok' });

    // 1. Pinned Contract Runtime Context + Static Role Preset in real SystemPrompt.assemble()
    const assembleCtx = assembleContextFor(agent, new AbortController().signal);
    const assembly = await ctx.systemPrompt.assemble(assembleCtx);
    const sysText = assembly.sections.map((s) => s.text).join('\n');
    const ctxText = assembly.contexts.map((c) => c.text).join('\n');
    const refreshed = ctx.systemPrompt.refreshContext(assembly, assembleCtx);
    const refreshedText = refreshed.contexts.map((c) => c.text).join('\n');
    assert.match(ctxText, /<spec2rtl_pinned_contract/);
    assert.match(refreshedText, /<spec2rtl_pinned_contract/);
    assert.match(sysText, /Follow contract\./);
    assert.ok(assembly.sections.some((s) => s.name === 'spec2rtl:role:coder-workhorse'));

    // 2. Monotonic Guard blocks overwriting frozen info_dictionary.json during CODING phase
    const toolResLock = await ctx.tools.execute({
      agent,
      signal: new AbortController().signal,
      calls: [
        {
          id: 'guard_lock_1',
          name: 'write',
          arguments: JSON.stringify({ file_path: '.spec2rtl/info_dictionary.json', content: '[]' }),
        },
      ],
    });
    assert.equal(toolResLock.results[0].result.isError, true);
    assert.match(toolResLock.results[0].result.content[0].text, /Contract Lock|Monotonic/i);

    // 3. Real Pseudocode -> Python unittest (via python_golden_test) -> C++ g++ diff test (via cpp_diff_test)
    writeAbs(workspaceDir, '.spec2rtl/pseudocode/SubBytes.md', '# SubBytes');
    handleHookEvent('PostToolUse', { cwd: workspaceDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/pseudocode/SubBytes.md' }, tool_response: 'ok' });
    writeAbs(workspaceDir, 'src/sub_bytes.py', 'def sub_bytes(x):\n    return (x ^ 0x63) & 0xFF\n');
    handleHookEvent('PostToolUse', { cwd: workspaceDir, tool_name: 'write', tool_input: { file_path: 'src/sub_bytes.py' }, tool_response: 'ok' });
    writeAbs(
      workspaceDir,
      'tests/test_sub_bytes.py',
      [
        'import unittest',
        'from src.sub_bytes import sub_bytes',
        'class T(unittest.TestCase):',
        '    def test_val(self):',
        '        self.assertEqual(sub_bytes(0), 0x63)',
        'if __name__ == "__main__":',
        '    unittest.main()',
      ].join('\n')
    );

    const pyRun = await ctx.tools.execute({
      agent,
      signal: new AbortController().signal,
      calls: [
        {
          id: 'py_test_1',
          name: 'python_golden_test',
          arguments: JSON.stringify({ test_path: 'tests/test_sub_bytes.py' }),
        },
      ],
    });
    assert.equal(pyRun.results[0].result.isError, false);
    const pyVal = pyRun.results[0].result.value;
    assert.equal(pyVal.ok, true);
    assert.equal(loadState(workspaceDir).subfunctions[0].python_verified, true);

    writeAbs(
      workspaceDir,
      'src/sub_bytes.cpp',
      '#include <cstdint>\nuint8_t sub_bytes(uint8_t x) { return static_cast<uint8_t>(x ^ 0x63); }\n'
    );
    handleHookEvent('PostToolUse', { cwd: workspaceDir, tool_name: 'write', tool_input: { file_path: 'src/sub_bytes.cpp' }, tool_response: 'ok' });
    writeAbs(
      workspaceDir,
      'tests/tb_sub_bytes.cpp',
      [
        '#include <cassert>',
        '#include <cstdint>',
        'uint8_t sub_bytes(uint8_t x);',
        'int main() { assert(sub_bytes(0) == 0x63); return 0; }',
      ].join('\n')
    );

    const cppRun = await ctx.tools.execute({
      agent,
      signal: new AbortController().signal,
      calls: [
        {
          id: 'cpp_test_1',
          name: 'cpp_diff_test',
          arguments: JSON.stringify({ sources: ['src/sub_bytes.cpp', 'tests/tb_sub_bytes.cpp'] }),
        },
      ],
    });
    assert.equal(cppRun.results[0].result.isError, false);
    const cppVal = cppRun.results[0].result.value;
    assert.equal(cppVal.ok, true);
    assert.equal(loadState(workspaceDir).subfunctions[0].cpp_verified, true);
    assert.equal(loadState(workspaceDir).phase, PHASES.HLS_CONVERSION);

    // 4. Real vcd_inspect & spec2rtl_status & spec2rtl_rag_query tools
    writeAbs(
      workspaceDir,
      'sim/wave.vcd',
      '$timescale 1ns $end\n$var wire 1 ! clk $end\n$var wire 1 " err $end\n$enddefinitions $end\n#0\n0!\n0"\n#5\n1!\n#15\n1!\n1"\n'
    );
    const metaCalls = await ctx.tools.execute({
      agent,
      signal: new AbortController().signal,
      calls: [
        { id: 't_vcd', name: 'vcd_inspect', arguments: JSON.stringify({ vcd_path: 'sim/wave.vcd' }) },
        { id: 't_rag', name: 'spec2rtl_rag_query', arguments: JSON.stringify({ query: 'aes subbytes hls' }) },
        { id: 't_st', name: 'spec2rtl_status', arguments: '{}' },
      ],
    });
    assert.equal(metaCalls.results[0].result.isError, false);
    assert.match(metaCalls.results[0].result.content[0].text, /VCD Delta Inspector/);
    assert.equal(metaCalls.results[1].result.isError, false);
    assert.match(metaCalls.results[1].result.content[0].text, /<reference_hardware_pattern/);
    assert.equal(metaCalls.results[2].result.isError, false);
    assert.match(metaCalls.results[2].result.content[0].text, /hls_conversion/);
  } finally {
    await ctx.fiber?._unload?.()?.catch?.(() => {});
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});
