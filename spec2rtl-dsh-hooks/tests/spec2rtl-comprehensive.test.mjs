import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PHASES,
  STATE_DIR_NAME,
  loadState,
  saveState,
  loadLessons,
  extractMutationTargets,
  classifyFileRole,
  classifyCommandKinds,
  isTestOrBuildCommand,
  detectCommandFailure,
  matchSubfunctionForPath,
  matchSubfunctionForCommand,
  validatePlanFile,
  validateInfoDictionaryFile,
  extractPromptOptimizerLesson,
  handleHookEvent,
} from '../lib/spec2rtl-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, '../scripts/spec2rtl-cli.mjs');

function makeTempDir(prefix = 'spec2rtl-comp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeAbs(cwd, relPath, content) {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function findSf(state, name) {
  return state.subfunctions.find((s) => s.name === name);
}

function runCli(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      exitCode: err.status ?? 1,
      stdout: err.stdout?.toString?.() ?? '',
      stderr: err.stderr?.toString?.() ?? '',
    };
  }
}

function setupStage1Complete(cwd, subfunctions = ['SubBytes', 'ShiftRows']) {
  handleHookEvent('SessionStart', { cwd, source: 'startup' });
  const summaryRel = '.spec2rtl/summaries.md';
  writeAbs(cwd, summaryRel, '# Spec Summary\nAES specification summary covering all transformations.');
  handleHookEvent('PostToolUse', {
    cwd,
    tool_name: 'write',
    tool_input: { file_path: summaryRel },
    tool_response: 'Wrote .spec2rtl/summaries.md',
  });

  const planObj = {
    project: 'AES',
    subfunctions: subfunctions.map((name) => ({ name, role: `${name} module` })),
  };
  writeAbs(cwd, '.spec2rtl/plan.json', JSON.stringify(planObj, null, 2));
  handleHookEvent('PostToolUse', {
    cwd,
    tool_name: 'write',
    tool_input: { file_path: '.spec2rtl/plan.json' },
    tool_response: 'Wrote .spec2rtl/plan.json',
  });

  const infoObj = {
    subfunctions: subfunctions.map((name) => ({
      name,
      inputs: ['state: uint8[16]'],
      outputs: ['out: uint8[16]'],
      functionality: `${name} AES transformation`,
      steps: [`Execute ${name} step 1`],
      reference: 'FIPS-197 Sec. 5.1',
    })),
  };
  writeAbs(cwd, '.spec2rtl/info_dictionary.json', JSON.stringify(infoObj, null, 2));
  handleHookEvent('PostToolUse', {
    cwd,
    tool_name: 'write',
    tool_input: { file_path: '.spec2rtl/info_dictionary.json' },
    tool_response: 'Wrote .spec2rtl/info_dictionary.json',
  });
}

test('str_replace_editor view is allowed as read-only and mutations are gated', () => {
  const cwd = makeTempDir();
  try {
    handleHookEvent('SessionStart', { cwd, source: 'startup' });

    const preView = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'str_replace_editor',
      tool_input: { command: 'view', path: 'src/subbytes.py' },
    });
    assert.notEqual(preView.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    const preCreate = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'str_replace_editor',
      tool_input: { command: 'create', path: 'src/subbytes.cpp' },
    });
    assert.equal(preCreate.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    const preInsert = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'str_replace_editor',
      tool_input: { command: 'insert', path: 'rtl/aes.v' },
    });
    assert.equal(preInsert.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    setupStage1Complete(cwd, ['SubBytes']);
    writeAbs(cwd, '.spec2rtl/pseudocode/SubBytes.md', '# SubBytes');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'str_replace_editor',
      tool_input: { command: 'create', path: '.spec2rtl/pseudocode/SubBytes.md' },
      tool_response: 'Created file .spec2rtl/pseudocode/SubBytes.md',
    });
    writeAbs(cwd, 'src/sub_bytes.py', 'def sub_bytes(x): return x\n');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'str_replace_editor',
      tool_input: { command: 'create', path: 'src/sub_bytes.py' },
      tool_response: 'Created file src/sub_bytes.py',
    });
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'pytest tests/test_sub_bytes.py' },
      tool_response: '1 passed in 0.02s\n[exit code: 0]',
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').python_verified, true);

    // Viewing the verified python file must NOT invalidate python_verified
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'str_replace_editor',
      tool_input: { command: 'view', path: 'src/sub_bytes.py' },
      tool_response: '1: def sub_bytes(x): return x',
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').python_verified, true);

    // str_replace mutating the python file DOES reset python_verified
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'str_replace_editor',
      tool_input: { command: 'str_replace', path: 'src/sub_bytes.py' },
      tool_response: 'Successfully replaced text in src/sub_bytes.py',
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').python_verified, false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('apply_patch supports CRLF, multi-file, move-to, Delete File, and rejects partial/failed responses', () => {
  const cwd = makeTempDir();
  try {
    handleHookEvent('SessionStart', { cwd, source: 'startup' });

    const patchCrlf = [
      '*** Begin Patch',
      '*** Add File: .spec2rtl/pseudocode/sub_bytes.md',
      '+step 1',
      '*** Update File: src/old.py',
      '*** Move to: src/subbytes.cpp',
      '@@ -1 +1 @@',
      '-x = 1',
      '+int x = 1;',
      '*** Delete File: src/obsolete.py',
      '*** End Patch',
    ].join('\r\n');

    const targets = extractMutationTargets('apply_patch', { input: patchCrlf });
    assert.deepEqual(targets, [
      { path: '.spec2rtl/pseudocode/sub_bytes.md', op: 'add' },
      { path: 'src/old.py', op: 'update' },
      { path: 'src/subbytes.cpp', op: 'move' },
      { path: 'src/obsolete.py', op: 'delete' },
    ]);

    // Multi-file patch including src/subbytes.cpp must be blocked in Stage 1
    const prePatch = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'apply_patch',
      tool_input: { input: patchCrlf },
    });
    assert.equal(prePatch.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    setupStage1Complete(cwd, ['SubBytes', 'ShiftRows']);

    // Rejected patch must NOT advance pseudocode
    writeAbs(cwd, '.spec2rtl/pseudocode/sub_bytes.md', '# SubBytes');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'apply_patch',
      tool_input: {
        input: '*** Begin Patch\r\n*** Add File: .spec2rtl/pseudocode/sub_bytes.md\r\n+hi\r\n*** End Patch',
      },
      tool_response: 'Patch rejected before any change: invalid hunk',
      is_error: false,
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').pseudocode_verified, false);

    // Partial patch stopped after only ShiftRows completed; SubBytes was NOT completed
    writeAbs(cwd, '.spec2rtl/pseudocode/shift_rows.md', '# ShiftRows');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'apply_patch',
      tool_input: {
        input: [
          '*** Begin Patch',
          '*** Add File: .spec2rtl/pseudocode/shift_rows.md',
          '+ok',
          '*** Add File: .spec2rtl/pseudocode/sub_bytes.md',
          '+hi',
          '*** End Patch',
        ].join('\r\n'),
      },
      tool_response: [
        'Patch stopped after 1 of 2 operations: target missing',
        'Completed:',
        'A .spec2rtl/pseudocode/shift_rows.md',
        'Failed:',
        'A .spec2rtl/pseudocode/sub_bytes.md',
      ].join('\n'),
    });
    assert.equal(findSf(loadState(cwd), 'ShiftRows').pseudocode_verified, true);
    assert.equal(findSf(loadState(cwd), 'SubBytes').pseudocode_verified, false);

    // Failed write response ("Error: ...") must NOT mark pseudocode_verified
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: '.spec2rtl/pseudocode/sub_bytes.md' },
      tool_response: 'Error: permission denied writing .spec2rtl/pseudocode/sub_bytes.md',
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').pseudocode_verified, false);

    // Valid apply_patch adding pseudocode while deleting an obsolete .py file ignores deleted file
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'apply_patch',
      tool_input: {
        input: [
          '*** Begin Patch',
          '*** Add File: .spec2rtl/pseudocode/sub_bytes.md',
          '+SubBytes logic',
          '*** Delete File: src/obsolete_sub_bytes.py',
          '*** End Patch',
        ].join('\r\n'),
      },
      tool_response: 'Success. Updated the following files:\nA .spec2rtl/pseudocode/sub_bytes.md\nD src/obsolete_sub_bytes.py',
    });
    const st = loadState(cwd);
    assert.equal(findSf(st, 'SubBytes').pseudocode_verified, true);
    assert.equal(findSf(st, 'SubBytes').python_path, null);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('subfunction matching handles Sub vs SubBytes collision, snake_case, command target, and downstream invalidation', () => {
  const cwd = makeTempDir();
  try {
    setupStage1Complete(cwd, ['Sub', 'SubBytes', 'ShiftRows']);
    const st = loadState(cwd);

    assert.equal(matchSubfunctionForPath(st, 'src/sub_bytes.py')?.name, 'SubBytes');
    assert.equal(matchSubfunctionForPath(st, 'src/sub.py')?.name, 'Sub');
    assert.equal(matchSubfunctionForCommand(st, 'pytest tests/test_subbytes.py')?.name, 'SubBytes');
    assert.equal(matchSubfunctionForCommand(st, 'pytest tests/test_sub.py')?.name, 'Sub');

    writeAbs(cwd, '.spec2rtl/pseudocode/sub_bytes.md', '# SubBytes');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: '.spec2rtl/pseudocode/sub_bytes.md' },
      tool_response: 'ok',
    });
    writeAbs(cwd, 'src/sub_bytes.py', 'def sub_bytes(x): return x');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: 'src/sub_bytes.py' },
      tool_response: 'ok',
    });

    // Switch active to ShiftRows and run pytest specifically for SubBytes
    const cliSwitch = runCli(['set-active', 'ShiftRows', '--cwd', cwd], cwd);
    assert.equal(cliSwitch.exitCode, 0);
    assert.equal(loadState(cwd).active_subfunction, 'ShiftRows');

    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'pytest tests/test_sub_bytes.py' },
      tool_response: '1 passed\n[exit code: 0]',
    });
    const afterPytest = loadState(cwd);
    assert.equal(findSf(afterPytest, 'SubBytes').python_verified, true);
    assert.equal(findSf(afterPytest, 'ShiftRows').python_verified, false);

    // Write C++ for SubBytes and verify, then mark others verified to enter HLS_CONVERSION
    writeAbs(cwd, 'src/sub_bytes.cpp', 'void sub_bytes() {}');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: 'src/sub_bytes.cpp' },
      tool_response: 'ok',
    });
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'g++ src/sub_bytes.cpp tests/tb_sub_bytes.cpp -o build/tb && ./build/tb' },
      tool_response: 'PASS\n[exit code: 0]',
    });

    const stMod = loadState(cwd);
    findSf(stMod, 'Sub').pseudocode_verified = true;
    findSf(stMod, 'Sub').python_verified = true;
    findSf(stMod, 'Sub').cpp_verified = true;
    findSf(stMod, 'ShiftRows').pseudocode_verified = true;
    findSf(stMod, 'ShiftRows').python_verified = true;
    findSf(stMod, 'ShiftRows').cpp_verified = true;
    stMod.phase = PHASES.HLS_CONVERSION;
    stMod.hls.code_optimized = true;
    stMod.hls.hls_verified = true;
    saveState(cwd, stMod);

    // Editing upstream python file src/sub_bytes.py must invalidate python_verified, cpp_verified, hls flags, and revert phase!
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'edit',
      tool_input: { file_path: 'src/sub_bytes.py' },
      tool_response: 'Updated src/sub_bytes.py',
    });
    const afterPyEdit = loadState(cwd);
    assert.equal(findSf(afterPyEdit, 'SubBytes').python_verified, false);
    assert.equal(findSf(afterPyEdit, 'SubBytes').cpp_verified, false);
    assert.equal(afterPyEdit.hls.code_optimized, false);
    assert.equal(afterPyEdit.hls.hls_verified, false);
    assert.equal(afterPyEdit.phase, PHASES.CODING);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('file roles, external path ignoring, and premature HLS/RTL gating', () => {
  const cwd = makeTempDir();
  try {
    assert.equal(classifyFileRole('tests/tb_aes.cpp'), 'cpp_test');
    assert.equal(classifyFileRole('test/subbytes_test.cpp'), 'cpp_test');
    assert.equal(classifyFileRole('sim/cipher_tb.cc'), 'cpp_test');
    assert.equal(classifyFileRole('tests/conftest.py'), 'python_test');
    assert.equal(classifyFileRole('../other/.spec2rtl/plan.json'), 'other');
    assert.equal(classifyFileRole('src/subbytes_hls.cpp'), 'cpp_hls');

    // Stage 1 blocks test files
    handleHookEvent('SessionStart', { cwd, source: 'startup' });
    const stage1TestWrite = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: 'tests/tb_aes.cpp' },
    });
    assert.equal(stage1TestWrite.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    // Writing ../other/.spec2rtl/plan.json must NOT mark plan_ready
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: '../other/.spec2rtl/plan.json' },
      tool_response: 'Wrote ../other/.spec2rtl/plan.json',
    });
    assert.equal(loadState(cwd).artifacts.plan_ready, false);

    // Stage 2 allows writing test files before implementation
    setupStage1Complete(cwd, ['SubBytes', 'ShiftRows']);
    const stage2TestWrite = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: 'tests/tb_aes.cpp' },
    });
    assert.notEqual(stage2TestWrite.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');

    // Writing src/subbytes_hls.cpp while ShiftRows still lacks cpp_verified must NOT set hls.code_optimized = true!
    writeAbs(cwd, '.spec2rtl/pseudocode/sub_bytes.md', '# SubBytes');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: '.spec2rtl/pseudocode/sub_bytes.md' }, tool_response: 'ok' });
    writeAbs(cwd, 'src/sub_bytes.py', 'def sub_bytes(x): return x');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: 'src/sub_bytes.py' }, tool_response: 'ok' });
    handleHookEvent('PostToolUse', { cwd, tool_name: 'bash', tool_input: { command: 'pytest tests/test_sub_bytes.py' }, tool_response: '1 passed\n[exit code: 0]' });
    writeAbs(cwd, 'src/subbytes_hls.cpp', '#pragma HLS PIPELINE II=1');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: 'src/subbytes_hls.cpp' }, tool_response: 'ok' });
    assert.equal(loadState(cwd).hls.code_optimized, false);

    // Running iverilog before all subfunctions are cpp_verified must NOT mark COMPLETED
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'iverilog -o sim.vvp rtl/top.v && vvp sim.vvp' },
      tool_response: 'OK\n[exit code: 0]',
    });
    assert.notEqual(loadState(cwd).phase, PHASES.COMPLETED);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('command classification and DSH exit/signal/timeout failure detection', () => {
  const cwd = makeTempDir();
  try {
    assert.equal(isTestOrBuildCommand('python3 -m pytest tests/test_sub.py'), 'python_test');
    assert.equal(isTestOrBuildCommand('./build/subbytes_tb'), 'cpp_build_test');
    assert.equal(isTestOrBuildCommand('pip install pytest'), null);
    assert.equal(isTestOrBuildCommand('python -m pip install numpy'), null);
    assert.equal(isTestOrBuildCommand('which g++'), null);
    assert.equal(isTestOrBuildCommand('g++ --version'), null);

    assert.deepEqual(classifyCommandKinds('g++ -c src/sub.cpp -o build/sub.o'), ['cpp_compile']);
    assert.deepEqual(classifyCommandKinds('g++ -o build/tb.exe src/sub.cpp tests/tb.cpp'), ['cpp_compile']);
    assert.deepEqual(classifyCommandKinds('cmake --build build'), ['cpp_compile']);
    assert.equal(classifyCommandKinds('g++ src/sub.cpp tests/tb.cpp -o tb && ./tb').includes('cpp_build_test'), true);

    assert.equal(detectCommandFailure('ok\n[exit code: 1]'), true);
    assert.equal(detectCommandFailure('[killed by signal: SIGSEGV]'), true);
    assert.equal(detectCommandFailure('[timed out after 5000ms]'), true);
    assert.equal(detectCommandFailure('[sandbox: network denied]'), true);
    assert.equal(detectCommandFailure('1 failed, 4 passed in 0.12s'), true);
    assert.equal(detectCommandFailure('anything', true), true);
    assert.equal(
      detectCommandFailure('tests/test_sub.py::test_valueerror_handling PASSED\n1 passed in 0.03s'),
      false
    );

    setupStage1Complete(cwd, ['SubBytes']);
    writeAbs(cwd, '.spec2rtl/pseudocode/sub_bytes.md', '# SubBytes');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: '.spec2rtl/pseudocode/sub_bytes.md' }, tool_response: 'ok' });
    writeAbs(cwd, 'src/sub_bytes.py', 'def sub_bytes(x): return x');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: 'src/sub_bytes.py' }, tool_response: 'ok' });
    handleHookEvent('PostToolUse', { cwd, tool_name: 'bash', tool_input: { command: 'pytest tests/test_sub_bytes.py' }, tool_response: '1 passed\n[exit code: 0]' });
    writeAbs(cwd, 'src/sub_bytes.cpp', 'void sub_bytes() {}');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: 'src/sub_bytes.cpp' }, tool_response: 'ok' });

    // Compile-only (g++ -c or g++ -o tb.exe without running ./tb.exe) must NOT mark cpp_verified
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'g++ -c src/sub_bytes.cpp -o build/sub_bytes.o' },
      tool_response: '[exit code: 0]',
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').cpp_verified, false);

    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'g++ -o build/tb src/sub_bytes.cpp tests/tb.cpp' },
      tool_response: '[exit code: 0]',
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').cpp_verified, false);

    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'g++ src/sub_bytes.cpp tests/tb.cpp -o tb && ./tb' },
      tool_response: 'PASS\n[exit code: 0]',
    });
    assert.equal(findSf(loadState(cwd), 'SubBytes').cpp_verified, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('validation, quoted PDF path with spaces, Prompt Optimizer lessons, and corrupt JSON recovery', () => {
  const cwd = makeTempDir();
  try {
    writeAbs(cwd, 'bad_null.json', 'null');
    assert.equal(validatePlanFile(path.join(cwd, 'bad_null.json')).ok, false);
    writeAbs(cwd, 'bad_empty.json', JSON.stringify({ subfunctions: [] }));
    assert.equal(validatePlanFile(path.join(cwd, 'bad_empty.json')).ok, false);
    writeAbs(cwd, 'bad_dup.json', JSON.stringify({ subfunctions: ['SubBytes', 'SubBytes'] }));
    assert.equal(validatePlanFile(path.join(cwd, 'bad_dup.json')).ok, false);
    writeAbs(cwd, 'bad_ws.json', JSON.stringify({ subfunctions: ['  '] }));
    assert.equal(validatePlanFile(path.join(cwd, 'bad_ws.json')).ok, false);

    writeAbs(
      cwd,
      'info_partial.json',
      JSON.stringify({
        subfunctions: [
          {
            name: 'SubBytes',
            inputs: ['state'],
            outputs: ['out'],
            functionality: 'S-Box',
            steps: ['Substitute'],
            reference: 'Sec 5.1.1',
          },
        ],
      })
    );
    const infoCheck = validateInfoDictionaryFile(path.join(cwd, 'info_partial.json'), ['SubBytes', 'ShiftRows']);
    assert.equal(infoCheck.ok, false);
    assert.match(infoCheck.error, /ShiftRows/);

    // Quoted Windows PDF path with spaces in UserPromptSubmit
    handleHookEvent('SessionStart', { cwd, source: 'startup' });
    handleHookEvent('UserPromptSubmit', {
      cwd,
      prompt: 'Hãy đọc spec từ "C:\\Users\\24110\\Downloads\\2506.13905v2 (1).pdf" rồi implement AES',
    });
    assert.equal(loadState(cwd).spec_path, 'C:\\Users\\24110\\Downloads\\2506.13905v2 (1).pdf');

    // sizeof(int) must NOT trigger interface_dimension_mismatch; excerpt skips info & test_failed PASSED lines
    const lesson1 = extractPromptOptimizerLesson(
      'tests/test_failed_case PASSED\nline 2 info\nerror: invalid application of sizeof(int) to incomplete type Foo',
      'SubBytes'
    );
    assert.notEqual(lesson1.category, 'interface_dimension_mismatch');
    assert.match(lesson1.excerpt, /sizeof\(int\)/);

    // Duplicate consecutive lesson suppression
    setupStage1Complete(cwd, ['SubBytes']);
    writeAbs(cwd, '.spec2rtl/pseudocode/sub_bytes.md', '# SubBytes');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: '.spec2rtl/pseudocode/sub_bytes.md' }, tool_response: 'ok' });
    writeAbs(cwd, 'src/sub_bytes.py', 'def sub_bytes(x): return x');
    handleHookEvent('PostToolUse', { cwd, tool_name: 'write', tool_input: { file_path: 'src/sub_bytes.py' }, tool_response: 'ok' });

    const errResp = 'AssertionError: output != expected\n[exit code: 1]';
    handleHookEvent('PostToolUse', { cwd, tool_name: 'bash', tool_input: { command: 'pytest tests/test_sub_bytes.py' }, tool_response: errResp });
    handleHookEvent('PostToolUse', { cwd, tool_name: 'bash', tool_input: { command: 'pytest tests/test_sub_bytes.py' }, tool_response: errResp });
    assert.equal(loadLessons(cwd).length, 1);

    // Corrupt state.json and prompt_lessons.json recovery
    const stateFile = path.join(cwd, STATE_DIR_NAME, 'state.json');
    const lessonsFile = path.join(cwd, STATE_DIR_NAME, 'prompt_lessons.json');
    fs.writeFileSync(stateFile, '{not valid json', 'utf8');
    fs.writeFileSync(lessonsFile, '{"not": "an array"}', 'utf8');
    const recoveredState = loadState(cwd);
    const recoveredLessons = loadLessons(cwd);
    assert.equal(recoveredState.phase, PHASES.UNDERSTANDING);
    assert.deepEqual(recoveredLessons, []);

    fs.writeFileSync(stateFile, 'null', 'utf8');
    assert.equal(loadState(cwd).phase, PHASES.UNDERSTANDING);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('CLI commands work end-to-end and invalid usage exits 1', () => {
  const cwd = makeTempDir();
  try {
    const helpRes = runCli(['--help'], cwd);
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpRes.stdout, /Spec2RTL-Agent Hook CLI/);

    assert.equal(runCli(['-h'], cwd).exitCode, 0);
    assert.equal(runCli(['nonexistent-cmd'], cwd).exitCode, 1);

    const initRes = runCli(['init', '--spec', 'C:\\docs\\aes spec.pdf', '--cwd', cwd], cwd);
    assert.equal(initRes.exitCode, 0);
    assert.equal(loadState(cwd).spec_path, 'C:\\docs\\aes spec.pdf');

    setupStage1Complete(cwd, ['SubBytes', 'ShiftRows']);
    assert.equal(runCli(['status', '--cwd', cwd], cwd).exitCode, 0);

    assert.equal(runCli(['set-active', 'ShiftRows', '--cwd', cwd], cwd).exitCode, 0);
    assert.equal(loadState(cwd).active_subfunction, 'ShiftRows');

    assert.equal(runCli(['set-active', 'UnknownFn', '--cwd', cwd], cwd).exitCode, 1);
    assert.equal(runCli(['set-active', '--cwd', cwd], cwd).exitCode, 1);

    assert.equal(runCli(['mark-hls-optimized', '--path', 'src/aes_hls.cpp', '--cwd', cwd], cwd).exitCode, 0);
    assert.equal(loadState(cwd).hls.code_optimized, true);

    assert.equal(runCli(['mark-completed', '--cwd', cwd], cwd).exitCode, 0);
    assert.equal(loadState(cwd).phase, PHASES.COMPLETED);

    assert.equal(runCli(['reset', '--cwd', cwd], cwd).exitCode, 0);
    assert.equal(loadState(cwd).phase, PHASES.UNDERSTANDING);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Full AES 6-subfunction E2E simulation from Stage 1 to COMPLETED', () => {
  const cwd = makeTempDir();
  try {
    const subs = ['SubBytes', 'ShiftRows', 'MixColumns', 'AddRoundKey', 'KeyExpansion', 'Cipher'];
    setupStage1Complete(cwd, subs);
    assert.equal(loadState(cwd).phase, PHASES.CODING);

    for (const fnName of subs) {
      const snake = fnName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      const pseudoRel = `.spec2rtl/pseudocode/${snake}.md`;
      const pyRel = `src/${snake}.py`;
      const cppRel = `src/${snake}.cpp`;

      writeAbs(cwd, pseudoRel, `# ${fnName} pseudocode`);
      handleHookEvent('PostToolUse', {
        cwd,
        tool_name: 'write',
        tool_input: { file_path: pseudoRel },
        tool_response: 'ok',
      });

      writeAbs(cwd, pyRel, `def ${snake}(): pass`);
      handleHookEvent('PostToolUse', {
        cwd,
        tool_name: 'write',
        tool_input: { file_path: pyRel },
        tool_response: 'ok',
      });

      handleHookEvent('PostToolUse', {
        cwd,
        tool_name: 'bash',
        tool_input: { command: `pytest tests/test_${snake}.py` },
        tool_response: '1 passed in 0.01s\n[exit code: 0]',
      });

      writeAbs(cwd, cppRel, `void ${snake}() {}`);
      handleHookEvent('PostToolUse', {
        cwd,
        tool_name: 'write',
        tool_input: { file_path: cppRel },
        tool_response: 'ok',
      });

      if (fnName === 'SubBytes') {
        // Trigger 2 consecutive failures -> Stage 3 Reflection + Lesson
        const cmd = `g++ ${cppRel} tests/tb_${snake}.cpp -o build/tb_${snake} && ./build/tb_${snake}`;
        handleHookEvent('PostToolUse', {
          cwd,
          tool_name: 'bash',
          tool_input: { command: cmd },
          tool_response: 'error: ap_uint bitwidth overflow\n[exit code: 1]',
        });
        handleHookEvent('PostToolUse', {
          cwd,
          tool_name: 'bash',
          tool_input: { command: cmd },
          tool_response: 'AssertionError: golden mismatch at byte 0\n[exit code: 1]',
        });
        assert.equal(loadState(cwd).phase, PHASES.REFLECTION);
        assert.ok(loadLessons(cwd).length >= 2);
      }

      handleHookEvent('PostToolUse', {
        cwd,
        tool_name: 'bash',
        tool_input: { command: `g++ ${cppRel} tests/tb_${snake}.cpp -o build/tb_${snake} && ./build/tb_${snake}` },
        tool_response: 'PASS\n[exit code: 0]',
      });
    }

    let st = loadState(cwd);
    assert.equal(st.phase, PHASES.HLS_CONVERSION);
    for (const fnName of subs) {
      assert.equal(findSf(st, fnName).cpp_verified, true);
    }

    // stratus_hls before HLS optimization -> permissionDecision: 'ask'
    const askHls = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'stratus_hls run.tcl' },
    });
    assert.equal(askHls.stdoutJson?.hookSpecificOutput?.permissionDecision, 'ask');

    // Write HLS optimized C++ in HLS_CONVERSION phase -> unlocks HLS tool
    writeAbs(cwd, 'src/aes_hls.cpp', '#pragma HLS PIPELINE II=1');
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'write',
      tool_input: { file_path: 'src/aes_hls.cpp' },
      tool_response: 'ok',
    });
    assert.equal(loadState(cwd).hls.code_optimized, true);

    const allowedHls = handleHookEvent('PreToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'stratus_hls run.tcl' },
    });
    assert.notEqual(allowedHls.stdoutJson?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.notEqual(allowedHls.stdoutJson?.hookSpecificOutput?.permissionDecision, 'ask');

    // Run HLS synthesis + RTL output + RTL co-sim
    handleHookEvent('PostToolUse', {
      cwd,
      tool_name: 'bash',
      tool_input: { command: 'stratus_hls run.tcl' },
      tool_response: 'Synthesis succeeded\n[exit code: 0]',
    });
    assert.equal(loadState(cwd).phase, PHASES.COMPLETED);

    // Stop hook allows clean termination
    const stopRes = handleHookEvent('Stop', { cwd });
    assert.notEqual(stopRes.stdoutJson?.decision, 'block');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
