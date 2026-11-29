/**
 * Native Cordis Plugin for DeepSeek Harness (dsh >= 0.2.2-rc.5)
 *
 * Implements the Spec2RTL-Agent Dual-Mode Multi-Agent workflow directly on DSH's typed
 * interception extension points (in-process, zero subprocess overhead, works across all
 * DSH sandbox modes: read-only, workspace-write, danger-full-access):
 *   - agent/created (SessionStart)
 *   - agent/pre-step (UserPromptSubmit + bounded K<=2 RAG reference pattern injection)
 *   - tools/pre-execute (PreToolUse) + monotonic ctx.tools.guard() + child role scoping
 *   - tools/post-execute (PostToolUse)
 *   - agent/turn-stopping (Stop -> agent.steer)
 *   - subagent/start & subagent/end (SubagentStart / SubagentStop + role restriction)
 *   - ctx.systemPrompt.section (Pinned Interface Contract surviving compaction)
 *   - Optional custom EDA & Ralph tools (defineTool)
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  PHASES,
  loadState,
  normalizeRelPath,
  extractMutationTargets,
  classifyFileRole,
  resolveTargetFlow,
  handleHookEvent,
} from '../lib/spec2rtl-engine.mjs';
import { retrieveHardwarePatterns, formatRagContextBlock } from '../lib/rag-bridge.mjs';
import { registerEdaTools } from './eda-tools.mjs';

export const name = 'spec2rtl-workflow';
export const inject = [];

const PLUGIN_SOURCE = {
  kind: 'spec2rtl-workflow',
};

const KNOWN_ROLES = new Set([
  'spec2rtl-orchestrator',
  'spec-architect',
  'pseudo-coder',
  'python-coder',
  'coder-workhorse',
  'cpp-hls-coder',
  'verilog-coder',
  'cross-auditor',
]);

function blocksToText(content) {
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text').map((b) => b.text).join('');
}

function makeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: PLUGIN_SOURCE,
  };
}

async function resolveAgentCwd(ctx, agent, signal, committedOnly = false) {
  const wd = ctx.get?.('workingDirectory');
  if (wd && agent?.session) {
    try {
      const dir = committedOnly
        ? wd.get?.(agent.session)
        : await wd.ensure?.(agent, signal);
      if (dir) return dir;
    } catch {
      // Fallback cleanly to session header
    }
  }
  return agent?.session?.header?.cwd || process.cwd();
}

function resolveAgentRole(ctx, agent, explicitName = '') {
  if (!agent && !explicitName) return null;
  const presetHeader = agent?.session?.header?.agentPreset;
  if (typeof presetHeader === 'string' && KNOWN_ROLES.has(presetHeader)) return presetHeader;

  const projPreset = agent?.session?.projections?.get?.('agentPreset') ?? agent?.session?.agentPreset;
  if (typeof projPreset === 'string' && KNOWN_ROLES.has(projPreset)) return projPreset;

  const presetSvc = ctx.get?.('agentPresets');
  if (presetSvc?.composedPreset && agent?.ctx) {
    try {
      const p = presetSvc.composedPreset(agent.ctx);
      if (typeof p === 'string' && KNOWN_ROLES.has(p)) return p;
    } catch {
      // Ignore context preset lookup miss
    }
  }
  if (presetSvc?.projection?.stateOf && agent?.session) {
    try {
      const p = presetSvc.projection.stateOf(agent.session);
      if (typeof p === 'string' && KNOWN_ROLES.has(p)) return p;
    } catch {
      // Ignore projection miss
    }
  }

  const hintText = `${explicitName || ''} ${agent?.id || ''}`.toLowerCase();
  for (const role of KNOWN_ROLES) {
    if (hintText.includes(role)) return role;
  }
  return null;
}

function resolveAgentCwdSync(ctx, agent) {
  const wd = ctx.get?.('workingDirectory');
  if (wd && agent?.session) {
    try {
      const dir = wd.get?.(agent.session);
      if (dir) return dir;
    } catch {
      // Fallback cleanly to session header
    }
  }
  return agent?.session?.header?.cwd || process.cwd();
}

function renderPinnedContractSection(cwd) {
  try {
    const state = loadState(cwd);
    const dictPath = path.join(cwd, '.spec2rtl', 'info_dictionary.json');
    if (!state.artifacts.dictionary_ready || !fs.existsSync(dictPath)) return '';
    const dictRaw = fs.readFileSync(dictPath, 'utf8').trim();
    if (!dictRaw) return '';
    return [
      `<spec2rtl_pinned_contract flow="${resolveTargetFlow(state.target_flow)}" locked="${Boolean(state.contract_locked)}">`,
      dictRaw.slice(0, 8000),
      '</spec2rtl_pinned_contract>',
    ].join('\n');
  } catch {
    return '';
  }
}

export function apply(ctx) {
  const subagentChildren = new Map();
  const childRoles = new WeakMap();

  // 1. Register optional EDA / VCD / RAG / Status tools & Monotonic Contract Guard lazily when `tools` mounts
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (toolsCtx) => {
      try {
        registerEdaTools(toolsCtx, resolveAgentCwd);
      } catch {
        // Minimal hosts without full dsh-tools omit tool registration safely
      }
      if (typeof toolsCtx.tools?.guard === 'function') {
        toolsCtx.tools.guard((exec) => {
          const toolName = String(exec?.name || '');
          if (!['write', 'edit', 'apply_patch', 'str_replace_editor'].includes(toolName)) {
            return undefined;
          }
          const cwd = resolveAgentCwdSync(toolsCtx, exec?.agent);
          let state;
          try {
            state = loadState(cwd);
          } catch {
            return undefined;
          }
          const targets = extractMutationTargets(toolName, exec?.arguments);
          for (const target of targets) {
            if (target.op === 'delete') continue;
            const relPath = normalizeRelPath(cwd, target.path);
            const role = classifyFileRole(relPath);
            if (
              role === 'info_dictionary' &&
              state.contract_locked &&
              state.phase !== PHASES.UNDERSTANDING &&
              state.phase !== PHASES.REFLECTION
            ) {
              return {
                reason: `Monotonic Contract Guard: ".spec2rtl/info_dictionary.json" is locked after Stage 1. Enter Adaptive Reflection Choice 1 before modifying it.`,
              };
            }
          }
          return undefined;
        });
      }
    });

    // 2. Pin Interface Contract as required runtime PromptContext (KV-cache safe: refreshed on every step & survives compaction!)
    ctx.inject(['systemPrompt'], (spCtx) => {
      try {
        spCtx.systemPrompt.context({
          name: 'spec2rtl:contract',
          order: 190,
          required: true,
          interpolate: false,
          text: (context) => {
            const cwd = resolveAgentCwdSync(spCtx, context?.agent);
            return renderPinnedContractSection(cwd);
          },
        });
      } catch {
        // Optional in minimal hosts
      }
    });
  }

  async function onAgentCreated({ agent, source, signal }) {
    const cwd = await resolveAgentCwd(ctx, agent, signal);
    const res = handleHookEvent('SessionStart', { cwd, source }, cwd);
    const text = res.stdoutJson?.hookSpecificOutput?.additionalContext;
    if (text && agent?.inject) {
      agent.inject(makeMessage(text));
    }
  }

  ctx.on('agent/created', onAgentCreated);
  ctx.on('agent/session-start', onAgentCreated);

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    if (!messages || messages.length === 0) return next();
    const cwd = await resolveAgentCwd(ctx, agent, signal);
    const prompt = blocksToText(messages.flatMap((m) => m.content || []));
    const res = handleHookEvent('UserPromptSubmit', { cwd, prompt }, cwd);

    if (res.stdoutJson?.decision === 'block') {
      return { kind: 'reject' };
    }
    const downstream = await next();
    const addCtx = res.stdoutJson?.hookSpecificOutput?.additionalContext;
    if (!addCtx || downstream.kind !== 'enter') return downstream;

    const injected = [makeMessage(addCtx)];

    // Dynamic RAG pattern enrichment during coding / HLS phases (strict <= 1.2s timeout, K <= 2)
    if (process.env.SPEC2RTL_AUTO_RAG !== '0') {
      try {
        const state = loadState(cwd);
        if (state.phase === PHASES.CODING || state.phase === PHASES.HLS_CONVERSION) {
          const activeName = state.active_subfunction || '';
          const ragQuery = `${activeName} ${prompt.slice(0, 200)}`.trim();
          const ragRes = await retrieveHardwarePatterns(ragQuery, {
            cwd,
            targetFlow: resolveTargetFlow(state.target_flow),
            limit: 2,
            timeoutMs: 1200,
          });
          const ragBlock = formatRagContextBlock(ragRes.patterns);
          if (ragBlock) injected.push(makeMessage(ragBlock));
        }
      } catch {
        // RAG retrieval must never stall or fail agent/pre-step
      }
    }

    return {
      ...downstream,
      messages: [...downstream.messages, ...injected],
    };
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    const cwd = await resolveAgentCwd(ctx, exec.agent, exec.signal);
    const agentRole = childRoles.get(exec.agent) ?? resolveAgentRole(ctx, exec.agent);
    const res = handleHookEvent(
      'PreToolUse',
      {
        cwd,
        agent_role: agentRole,
        tool_name: exec.name,
        tool_input: exec.arguments,
        tool_use_id: exec.callId,
      },
      cwd
    );
    const hso = res.stdoutJson?.hookSpecificOutput;
    if (hso?.permissionDecision === 'deny') {
      return {
        kind: 'deny',
        reason: hso.permissionDecisionReason || 'Blocked by Spec2RTL PreToolUse policy.',
      };
    }
    if (hso?.permissionDecision === 'ask') {
      return {
        kind: 'ask',
        ...(hso.permissionDecisionReason ? { reason: hso.permissionDecisionReason } : {}),
      };
    }
    return next();
  });

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const cwd = await resolveAgentCwd(ctx, exec.agent, exec.signal);
    const agentRole = childRoles.get(exec.agent) ?? resolveAgentRole(ctx, exec.agent);
    const res = handleHookEvent(
      'PostToolUse',
      {
        cwd,
        agent_role: agentRole,
        tool_name: exec.name,
        tool_input: exec.arguments,
        tool_use_id: exec.callId,
        tool_response: blocksToText(result?.content),
        is_error: result?.isError === true,
      },
      cwd
    );
    const addCtx = res.stdoutJson?.hookSpecificOutput?.additionalContext;
    const msg = addCtx ? makeMessage(addCtx) : undefined;

    if (res.stdoutJson?.decision === 'block') {
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: res.stdoutJson.reason || 'Blocked by Spec2RTL PostToolUse check.' }],
        ...(msg ? { additionalContexts: [msg] } : {}),
      };
    }

    const downstream = await next();
    if (!msg) return downstream;
    return {
      ...downstream,
      additionalContexts: [msg, ...(downstream.additionalContexts || [])],
    };
  });

  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const cwd = await resolveAgentCwd(ctx, agent, signal);
    const res = handleHookEvent('Stop', { cwd, stop_hook_active: false }, cwd);
    if (res.stdoutJson?.decision === 'block' && agent?.steer) {
      agent.steer(makeMessage(res.stdoutJson.reason || 'Continue Spec2RTL workflow.'));
    }
  });

  ctx.on('subagent/start', async (info) => {
    const child = ctx.get?.('agents')?.get?.(info.id);
    if (child !== undefined && info.runId !== undefined) {
      subagentChildren.set(info.runId, child);
    }
    const role = resolveAgentRole(ctx, child, info.name || info.role || '');
    if (child && role) {
      childRoles.set(child, role);
      // Scope child tool surface via child.ctx.tools.restrict() when available
      try {
        if (role === 'spec-architect') {
          child.ctx?.tools?.restrict?.({ deny: ['bash', 'pwsh', 'python_golden_test', 'cpp_diff_test', 'rtl_sim', 'yosys_synth'] });
        } else if (role === 'pseudo-coder') {
          child.ctx?.tools?.restrict?.({ deny: ['bash', 'pwsh', 'python_golden_test', 'cpp_diff_test', 'rtl_lint', 'rtl_sim', 'yosys_synth'] });
        }
      } catch {
        // Ignore if host lacks scoped child.ctx.tools
      }
    }
    const cwd = await resolveAgentCwd(ctx, child, undefined);
    const res = handleHookEvent('SubagentStart', { cwd, agent_id: info.id, agent_role: role }, cwd);
    const text = res.stdoutJson?.hookSpecificOutput?.additionalContext;
    if (text && child?.inject) {
      child.inject(makeMessage(text));
    }
  });

  ctx.on('subagent/end', async (info) => {
    const child = (info.runId !== undefined ? subagentChildren.get(info.runId) : undefined) ?? ctx.get?.('agents')?.get?.(info.id);
    if (info.runId !== undefined) subagentChildren.delete(info.runId);
    const cwd = await resolveAgentCwd(ctx, child, undefined, true);
    handleHookEvent('SubagentStop', { cwd, agent_id: info.id }, cwd);
  });
}
