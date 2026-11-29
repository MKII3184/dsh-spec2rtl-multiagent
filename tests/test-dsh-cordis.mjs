/**
 * Integration test mounting @deepseek-ai/dsh-hooks-claude-code@0.2.2-rc.5 inside a live
 * @deepseek-ai/cordis Context wired to hooks.json and spec2rtl-hook.mjs.
 *
 * Tests all 7 Claude-Code-bridge events:
 *   agent/created (SessionStart), agent/pre-step (UserPromptSubmit),
 *   tools/pre-execute (PreToolUse: write, str_replace_editor, apply_patch),
 *   tools/post-execute (PostToolUse: schema block, Stage 1->2 transition, failed write, pwsh fail),
 *   agent/turn-stopping (Stop -> agent.steer), subagent/start, subagent/end.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const localBasePkg = path.join(repoRoot, 'node_modules/@deepseek-ai/dsh-base/package.json');
const dshRoot = fs.existsSync(localBasePkg)
  ? repoRoot
  : (process.env.DSH_ROOT || 'D:/deepseek-harness');

const baseReq = createRequire(path.join(dshRoot, 'node_modules/@deepseek-ai/dsh-base/package.json'));
const rootReq = createRequire(path.join(dshRoot, 'package.json'));

const { Context } = baseReq('@deepseek-ai/cordis');
const hooksClaudeCode = rootReq('@deepseek-ai/dsh-hooks-claude-code');
const { loadState, loadLessons, PHASES } = await import('../spec2rtl-dsh-hooks/lib/spec2rtl-engine.mjs');

function createRealShellService022() {
  return {
    resolve(req) {
      return req;
    },
    async execute(spec) {
      return {
        async result() {
          return await new Promise((resolvePromise) => {
            const shellExe = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
            const shellArgs =
              process.platform === 'win32'
                ? ['-NoProfile', '-NonInteractive', '-Command', spec.command]
                : ['-c', spec.command];

            const child = spawn(shellExe, shellArgs, {
              cwd: spec.cwd || process.cwd(),
              env: { ...process.env, ...(spec.env || {}) },
              stdio: ['pipe', 'pipe', 'pipe'],
            });

            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (d) => {
              stdout += d.toString();
            });
            child.stderr.on('data', (d) => {
              stderr += d.toString();
            });
            if (spec.stdin !== undefined) {
              child.stdin.write(spec.stdin);
            }
            child.stdin.end();

            child.on('close', (code) => {
              resolvePromise({
                exitCode: code ?? 1,
                signal: null,
                timedOut: false,
                aborted: false,
                timeoutMs: spec.timeoutMs ?? 60000,
                stdout: { text: stdout, truncated: false },
                stderr: { text: stderr, truncated: false },
              });
            });
          });
        },
      };
    },
  };
}

function makeMockAgent(id, cwd) {
  const injected = [];
  const steered = [];
  return {
    id,
    injected,
    steered,
    session: {
      header: { id, cwd },
      events: [{ type: 'turn/start', data: { turn: 1 } }],
      append() {},
    },
    inject(msg) {
      injected.push(msg);
    },
    steer(msg) {
      steered.push(msg);
    },
  };
}

async function run() {
  const tempWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cordis-022-'));
  console.log('Test workspace:', tempWs);

  const ctx = new Context();
  const hookDisposers = [];
  const origPlugin = ctx.plugin.bind(ctx);
  try {
    const childAgents = new Map();
    const mainAgent = makeMockAgent('main-agent', tempWs);
    const subAgent = makeMockAgent('sub-agent-1', tempWs);
    childAgents.set('sub-agent-1', subAgent);

    ctx.provide('shell', createRealShellService022());
    ctx.provide('agents', {
      turnBoundaryOf(session) {
        const t = [...(session?.events || [])].reverse().find((e) => e.type === 'turn/start');
        return { lastTurn: t?.data?.turn ?? 0 };
      },
      get(id) {
        return id === mainAgent.id ? mainAgent : childAgents.get(id);
      },
    });
    ctx.provide('workingDirectory', {
      async ensure(agent) {
        return agent?.session?.header?.cwd || tempWs;
      },
      get(session) {
        return session?.header?.cwd || tempWs;
      },
    });

    const hooksRoot = path.join(repoRoot, 'spec2rtl-dsh-hooks').replace(/\\/g, '/');
    const hookFork = ctx.plugin(hooksClaudeCode, {
      configPath: `${hooksRoot}/hooks.json`,
      pluginRoot: hooksRoot,
      projectDir: tempWs,
    });

    await hookFork;

    // 1. SessionStart via agent/created (0.2.2-rc.5 event!)
    await ctx.serial('agent/created', { agent: mainAgent, source: 'startup' });
    assert.ok(fs.existsSync(path.join(tempWs, '.spec2rtl', 'state.json')), '.spec2rtl/state.json must exist');
    assert.equal(mainAgent.injected.length, 1, 'SessionStart must inject workflow banner');
    assert.match(mainAgent.injected[0].content[0].text, /Phase: UNDERSTANDING/);
    console.log('[PASS] 1. agent/created -> SessionStart initialized state & injected banner');

    // 2. UserPromptSubmit via agent/pre-step (with Windows PDF path containing spaces)
    const preStepRes = await ctx.waterfall(
      'agent/pre-step',
      {
        agent: mainAgent,
        turn: 1,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Implement AES from "C:\\Users\\24110\\Downloads\\2506.13905v2 (1).pdf"' }],
          },
        ],
      },
      async () => ({ kind: 'enter', messages: [] })
    );
    assert.equal(preStepRes.kind, 'enter');
    assert.equal(preStepRes.messages.length, 1);
    assert.equal(loadState(tempWs).spec_path, 'C:\\Users\\24110\\Downloads\\2506.13905v2 (1).pdf');
    console.log('[PASS] 2. agent/pre-step -> UserPromptSubmit captured PDF path & injected banner');

    // 3a. PreToolUse: write src/aes.cpp in Stage 1 must be denied
    const preDenyWrite = await ctx.waterfall(
      'tools/pre-execute',
      {
        callId: 'c1',
        name: 'write',
        arguments: { file_path: 'src/aes.cpp', content: 'void aes() {}' },
        agent: mainAgent,
      },
      async () => ({ kind: 'allow' })
    );
    assert.equal(preDenyWrite.kind, 'deny');

    // 3b. PreToolUse: str_replace_editor view allowed even in Stage 1; create .cpp denied
    const preViewSre = await ctx.waterfall(
      'tools/pre-execute',
      {
        callId: 'c2',
        name: 'str_replace_editor',
        arguments: { command: 'view', path: 'src/aes.cpp' },
        agent: mainAgent,
      },
      async () => ({ kind: 'allow' })
    );
    assert.equal(preViewSre.kind, 'allow');

    const preCreateSre = await ctx.waterfall(
      'tools/pre-execute',
      {
        callId: 'c3',
        name: 'str_replace_editor',
        arguments: { command: 'create', path: 'src/aes.cpp', file_text: '' },
        agent: mainAgent,
      },
      async () => ({ kind: 'allow' })
    );
    assert.equal(preCreateSre.kind, 'deny');

    // 3c. PreToolUse: apply_patch adding .cpp denied in Stage 1
    const prePatch = await ctx.waterfall(
      'tools/pre-execute',
      {
        callId: 'c4',
        name: 'apply_patch',
        arguments: { input: '*** Begin Patch\r\n*** Add File: src/aes.cpp\r\n+int x;\r\n*** End Patch' },
        agent: mainAgent,
      },
      async () => ({ kind: 'allow' })
    );
    assert.equal(prePatch.kind, 'deny');

    // 3d. PreToolUse: write .spec2rtl/summaries.md allowed in Stage 1
    const preAllowSummary = await ctx.waterfall(
      'tools/pre-execute',
      {
        callId: 'c5',
        name: 'write',
        arguments: { file_path: '.spec2rtl/summaries.md', content: '# Summary\nDetailed AES overview.' },
        agent: mainAgent,
      },
      async () => ({ kind: 'allow' })
    );
    assert.equal(preAllowSummary.kind, 'allow');
    console.log('[PASS] 3. tools/pre-execute -> PreToolUse gated write/str_replace_editor/apply_patch accurately');

    // 4a. PostToolUse: invalid plan.json blocks with feedback
    fs.mkdirSync(path.join(tempWs, '.spec2rtl'), { recursive: true });
    fs.writeFileSync(path.join(tempWs, '.spec2rtl', 'plan.json'), JSON.stringify({ subfunctions: [] }));
    const postBadPlan = await ctx.waterfall(
      'tools/post-execute',
      { callId: 'c6', name: 'write', arguments: { file_path: '.spec2rtl/plan.json' }, agent: mainAgent },
      { content: [{ type: 'text', text: 'Wrote .spec2rtl/plan.json' }], isError: false },
      async () => ({ kind: 'accept' })
    );
    assert.equal(postBadPlan.kind, 'block');
    assert.match(postBadPlan.feedback[0].text, /Validation Failed/i);

    // 4b. PostToolUse: failed write (isError: true) does NOT mark summaries_ready
    const postErrWrite = await ctx.waterfall(
      'tools/post-execute',
      { callId: 'c7', name: 'write', arguments: { file_path: '.spec2rtl/summaries.md' }, agent: mainAgent },
      { content: [{ type: 'text', text: 'Error: EACCES' }], isError: true },
      async () => ({ kind: 'accept' })
    );
    assert.equal(postErrWrite.kind, 'accept');
    assert.equal(loadState(tempWs).artifacts.summaries_ready, false);

    // 4c. PostToolUse: valid summaries + plan + info_dictionary -> CODING
    fs.writeFileSync(
      path.join(tempWs, '.spec2rtl', 'summaries.md'),
      '# AES Summary\nSubBytes performs S-box substitution per FIPS-197.'
    );
    await ctx.waterfall(
      'tools/post-execute',
      { callId: 'c8', name: 'write', arguments: { file_path: '.spec2rtl/summaries.md' }, agent: mainAgent },
      { content: [{ type: 'text', text: 'Wrote .spec2rtl/summaries.md' }], isError: false },
      async () => ({ kind: 'accept' })
    );
    fs.writeFileSync(path.join(tempWs, '.spec2rtl', 'plan.json'), JSON.stringify({ subfunctions: ['SubBytes'] }));
    await ctx.waterfall(
      'tools/post-execute',
      { callId: 'c9', name: 'write', arguments: { file_path: '.spec2rtl/plan.json' }, agent: mainAgent },
      { content: [{ type: 'text', text: 'Wrote .spec2rtl/plan.json' }], isError: false },
      async () => ({ kind: 'accept' })
    );
    fs.writeFileSync(
      path.join(tempWs, '.spec2rtl', 'info_dictionary.json'),
      JSON.stringify([
        {
          name: 'SubBytes',
          inputs: ['state[16]'],
          outputs: ['out[16]'],
          functionality: 'AES S-box byte substitution',
          steps: ['Lookup byte in S-box'],
          reference: 'FIPS-197 Sec 5.1.1',
        },
      ])
    );
    const postInfo = await ctx.waterfall(
      'tools/post-execute',
      { callId: 'c10', name: 'write', arguments: { file_path: '.spec2rtl/info_dictionary.json' }, agent: mainAgent },
      { content: [{ type: 'text', text: 'Wrote .spec2rtl/info_dictionary.json' }], isError: false },
      async () => ({ kind: 'accept' })
    );
    assert.equal(loadState(tempWs).phase, PHASES.CODING);
    assert.ok(postInfo.additionalContexts?.length >= 1);

    // 4d. PostToolUse via pwsh tool failing pytest -> records Prompt Optimizer lesson
    await ctx.waterfall(
      'tools/post-execute',
      { callId: 'c11', name: 'pwsh', arguments: { command: 'pytest tests/test_subbytes.py' }, agent: mainAgent },
      { content: [{ type: 'text', text: 'AssertionError: shape mismatch\n[exit code: 1]' }], isError: true },
      async () => ({ kind: 'accept' })
    );
    assert.ok(loadLessons(tempWs).length >= 1);
    console.log('[PASS] 4. tools/post-execute -> PostToolUse handled schema block, Stage 2 transition, error ignore, and pwsh Prompt Optimizer');

    // 5. Stop via agent/turn-stopping -> steers agent
    await ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 1 });
    assert.equal(mainAgent.steered.length, 1);
    assert.match(mainAgent.steered[0].content[0].text, /Stop Guard|SubBytes/i);
    console.log('[PASS] 5. agent/turn-stopping -> Stop steered incomplete agent');

    // 6. SubagentStart & SubagentStop
    ctx.emit('subagent/start', { id: 'sub-agent-1', runId: 'run-1' });
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(subAgent.injected.length, 1, 'SubagentStart must inject workflow banner into subagent');

    // Remove subagent from registry before subagent/end to verify subagentChildren caching!
    childAgents.delete('sub-agent-1');
    ctx.emit('subagent/end', { id: 'sub-agent-1', runId: 'run-1' });
    await new Promise((r) => setTimeout(r, 900));

    const traceLines = fs
      .readFileSync(path.join(tempWs, '.spec2rtl', 'trace.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.ok(traceLines.some((e) => e.event === 'SubagentStart' && e.agent_id === 'sub-agent-1'));
    assert.ok(traceLines.some((e) => e.event === 'SubagentStop' && e.agent_id === 'sub-agent-1'));
    console.log('[PASS] 6. subagent/start & subagent/end -> SubagentStart & SubagentStop verified');

    console.log('\nALL @deepseek-ai/dsh-hooks-claude-code@0.2.2-rc.5 CORDIS TESTS PASSED!');
  } finally {
    await ctx.fiber?._unload?.()?.catch?.(() => {});
    fs.rmSync(tempWs, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('Cordis bridge integration test FAILED:', err);
  process.exitCode = 1;
});
