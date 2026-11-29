import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PHASES,
  handleHookEvent,
  loadLessons,
  loadState,
} from '../lib/spec2rtl-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(__dirname, '../scripts/spec2rtl-hook.mjs');

function runHookCli(eventName, payload) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT, eventName], {
    input: JSON.stringify(payload) + '\n',
    encoding: 'utf8',
  });
  return {
    status: res.status,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
    json: res.stdout.trim().startsWith('{') ? JSON.parse(res.stdout.trim()) : null,
  };
}

describe('Spec2RTL-Agent DeepSeek Harness Hook Suite', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec2rtl-dsh-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('SessionStart initializes .spec2rtl/state.json and injects Stage 1 banner', () => {
    const out = runHookCli('SessionStart', {
      session_id: 'sess-1',
      transcript_path: '',
      cwd: tmpDir,
      hook_event_name: 'SessionStart',
      source: 'startup',
    });

    assert.equal(out.status, 0);
    assert.equal(out.json?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(out.json?.hookSpecificOutput?.additionalContext, /Stage 1/);

    const state = loadState(tmpDir);
    assert.equal(state.phase, PHASES.UNDERSTANDING);
  });

  it('PreToolUse blocks early C++ / Python / direct RTL writes before Stage 1 Understanding completes', () => {
    handleHookEvent('SessionStart', { cwd: tmpDir, source: 'startup' }, tmpDir);

    const cppAttempt = handleHookEvent(
      'PreToolUse',
      {
        cwd: tmpDir,
        tool_name: 'write',
        tool_input: { file_path: path.join(tmpDir, 'src/aes_cipher.cpp'), content: 'void cipher() {}' },
      },
      tmpDir
    );
    assert.equal(cppAttempt.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(cppAttempt.stdoutJson?.hookSpecificOutput?.permissionDecisionReason, /Stage 1 Gate/);

    const pyAttempt = handleHookEvent(
      'PreToolUse',
      {
        cwd: tmpDir,
        tool_name: 'write',
        tool_input: { file_path: path.join(tmpDir, 'src/subbytes.py'), content: 'def subbytes(): pass' },
      },
      tmpDir
    );
    assert.equal(pyAttempt.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
  });

  it('PostToolUse validates plan.json and info_dictionary.json schemas (Paper Fig. 4)', () => {
    handleHookEvent('SessionStart', { cwd: tmpDir, source: 'startup' }, tmpDir);

    // Write valid plan.json
    const planFile = path.join(tmpDir, '.spec2rtl/plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ subfunctions: ['SubBytes', 'AddRoundKey'] }), 'utf8');
    const planPost = handleHookEvent(
      'PostToolUse',
      { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/plan.json' }, tool_response: 'ok' },
      tmpDir
    );
    assert.match(planPost.stdoutJson?.hookSpecificOutput?.additionalContext, /Plan validated \(2 sub-functions/);

    // Write incomplete info_dictionary.json -> should block
    const dictFile = path.join(tmpDir, '.spec2rtl/info_dictionary.json');
    fs.writeFileSync(dictFile, JSON.stringify([{ name: 'SubBytes', inputs: 'state' }]), 'utf8');
    const badDictPost = handleHookEvent(
      'PostToolUse',
      { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/info_dictionary.json' }, tool_response: 'ok' },
      tmpDir
    );
    assert.equal(badDictPost.stdoutJson?.decision, 'block');
    assert.match(badDictPost.stdoutJson?.reason, /missing required Information Dictionary field/);

    // Fix info_dictionary.json -> should transition to CODING
    const validDict = [
      {
        name: 'SubBytes',
        inputs: 'State array (4x4 bytes)',
        outputs: 'Substituted state array',
        functionality: 'Applies S-box to each byte of the state array',
        steps: ['1. Replace each byte using S-box', '2. Return substituted state array'],
        reference: 'Sec. 5.1.1 SubBytes() Transformation',
      },
      {
        name: 'AddRoundKey',
        inputs: 'State array, Round key',
        outputs: 'XORed state array',
        functionality: 'XORs the state array with the round key',
        steps: ['1. XOR each byte with round key byte', '2. Return XORed state array'],
        reference: 'Sec. 5.1.4 AddRoundKey() Transformation',
      },
    ];
    fs.writeFileSync(dictFile, JSON.stringify(validDict), 'utf8');
    const goodDictPost = handleHookEvent(
      'PostToolUse',
      { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/info_dictionary.json' }, tool_response: 'ok' },
      tmpDir
    );
    assert.equal(goodDictPost.stdoutJson?.decision, undefined);
    assert.equal(loadState(tmpDir).phase, PHASES.CODING);
  });

  it('Enforces Progressive Coding (Pseudocode -> Python -> C++) and Prompt Optimizer on test failures', () => {
    handleHookEvent('SessionStart', { cwd: tmpDir, source: 'startup' }, tmpDir);
    fs.writeFileSync(path.join(tmpDir, '.spec2rtl/plan.json'), JSON.stringify(['AddRoundKey']), 'utf8');
    handleHookEvent('PostToolUse', { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/plan.json' }, tool_response: 'ok' }, tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, '.spec2rtl/info_dictionary.json'),
      JSON.stringify([
        {
          name: 'AddRoundKey',
          inputs: 'state, round_key',
          outputs: 'state',
          functionality: 'XOR',
          steps: ['XOR bytes'],
          reference: 'Sec 5.1.4',
        },
      ]),
      'utf8'
    );
    handleHookEvent('PostToolUse', { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/info_dictionary.json' }, tool_response: 'ok' }, tmpDir);

    // Trying to write Python before Pseudocode -> DENY
    const pyEarly = handleHookEvent(
      'PreToolUse',
      { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: 'src/addroundkey.py' } },
      tmpDir
    );
    assert.equal(pyEarly.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    // Draft Pseudocode -> ALLOWED & tracked
    fs.mkdirSync(path.join(tmpDir, '.spec2rtl/pseudocode'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.spec2rtl/pseudocode/AddRoundKey.md'), '# AddRoundKey pseudocode', 'utf8');
    handleHookEvent('PostToolUse', { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: '.spec2rtl/pseudocode/AddRoundKey.md' }, tool_response: 'ok' }, tmpDir);

    // Trying to write C++ before Python test passes -> DENY
    const cppEarly = handleHookEvent(
      'PreToolUse',
      { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: 'src/addroundkey.cpp' } },
      tmpDir
    );
    assert.equal(cppEarly.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    // Write Python -> ALLOWED
    const pyAllowed = handleHookEvent(
      'PreToolUse',
      { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: 'src/addroundkey.py' } },
      tmpDir
    );
    assert.equal(pyAllowed.stdoutJson, undefined);
    handleHookEvent('PostToolUse', { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: 'src/addroundkey.py' }, tool_response: 'ok' }, tmpDir);

    // Python test fails with shape mismatch -> Prompt Optimizer records lesson
    const failTest = handleHookEvent(
      'PostToolUse',
      {
        cwd: tmpDir,
        tool_name: 'bash',
        tool_input: { command: 'pytest tests/test_addroundkey.py' },
        tool_response: 'AssertionError: shape mismatch expected 16 got 176\nexit code: 1',
      },
      tmpDir
    );
    assert.match(failTest.stdoutJson?.hookSpecificOutput?.additionalContext, /Prompt Optimizer Hint/);
    const lessons = loadLessons(tmpDir);
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0].category, 'interface_dimension_mismatch');

    // Second failure triggers Adaptive Reflection
    const failTest2 = handleHookEvent(
      'PostToolUse',
      {
        cwd: tmpDir,
        tool_name: 'pwsh',
        tool_input: { command: 'python -m unittest' },
        tool_response: 'Traceback: ValueError dimension mismatch',
      },
      tmpDir
    );
    assert.match(failTest2.stdoutJson?.hookSpecificOutput?.additionalContext, /Adaptive Reflection Triggered/);
    assert.equal(loadState(tmpDir).phase, PHASES.REFLECTION);

    // Python test passes -> unlocks C++
    handleHookEvent(
      'PostToolUse',
      {
        cwd: tmpDir,
        tool_name: 'bash',
        tool_input: { command: 'pytest tests/test_addroundkey.py' },
        tool_response: '1 passed in 0.04s',
      },
      tmpDir
    );
    const cppUnlocked = handleHookEvent(
      'PreToolUse',
      { cwd: tmpDir, tool_name: 'write', tool_input: { file_path: 'src/addroundkey.cpp' } },
      tmpDir
    );
    assert.equal(cppUnlocked.stdoutJson, undefined);
  });

  it('Stop hook blocks incomplete runs up to max_stop_blocks then self-limits for Choice 4 human escalation', () => {
    handleHookEvent('UserPromptSubmit', { cwd: tmpDir, prompt: 'Generate RTL from aes.pdf' }, tmpDir);

    // Blocks 1..3 steer continuation
    for (let i = 1; i <= 3; i++) {
      const stopRes = runHookCli('Stop', { cwd: tmpDir, stop_hook_active: false });
      assert.equal(stopRes.json?.decision, 'block');
      assert.match(stopRes.json?.reason, /Stage 1/);
    }

    // 4th Stop hits self-limit -> allows stop and marks awaiting_human (Choice 4)
    const finalStop = runHookCli('Stop', { cwd: tmpDir, stop_hook_active: false });
    assert.equal(finalStop.json, null);
    const state = loadState(tmpDir);
    assert.equal(state.reflection.awaiting_human, true);
    assert.equal(state.reflection.last_choice, 'choice_4_human_escalation');

    // Next user prompt clears awaiting_human and increments human_interventions
    handleHookEvent('UserPromptSubmit', { cwd: tmpDir, prompt: 'Use 128-bit round key slice' }, tmpDir);
    const resumedState = loadState(tmpDir);
    assert.equal(resumedState.reflection.awaiting_human, false);
    assert.equal(resumedState.metrics.human_interventions, 1);
  });

  it('Enforces HLS Gate before invoking stratus_hls / vitis_hls', () => {
    handleHookEvent('SessionStart', { cwd: tmpDir, source: 'startup' }, tmpDir);
    const earlyHls = handleHookEvent(
      'PreToolUse',
      { cwd: tmpDir, tool_name: 'bash', tool_input: { command: 'stratus_hls -f build.tcl' } },
      tmpDir
    );
    assert.equal(earlyHls.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(earlyHls.stdoutJson?.hookSpecificOutput?.permissionDecisionReason, /HLS Gate/);
  });
});
