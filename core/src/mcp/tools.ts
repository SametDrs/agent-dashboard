import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { AgentFailure, AgentState, AgentStatusResult, AgentToolError } from '../../../shared/types';
import { effortSchema, modelSchema, providerSchema, roleInputSchema } from '../roles/schema';
import { MAX_AGENT_WAIT_MS, type McpCaller, type SessionManager } from '../sessions/manager';
import { spawnRoleName, spawnTask } from '../sessions/spawnPolicy';
import { mcpRequestSignal } from './server';

const agentId = z.uuid();
const idInput = z.strictObject({ id: agentId });
const agentStatus = z.strictObject({
  id: agentId,
  state: z.enum(['pending-approval', 'starting', 'running', 'waiting', 'idle', 'completed', 'failed', 'cancelled', 'ended'] satisfies AgentState[]),
  result: z.string().max(4_000).nullable(),
  error: z.enum([
    'approval-denied', 'approval-expired', 'cancelled', 'interrupted', 'provider-disabled', 'cli-not-found',
    'unsupported-role-policy', 'spawn-failed', 'worktree-unavailable', 'turn-failed',
  ] satisfies AgentFailure[]).nullable(),
});
const roleList = z.strictObject({ roles: z.array(z.strictObject({
  name: spawnRoleName, provider: providerSchema, model: modelSchema.nullable(), effort: effortSchema.nullable(),
  description: z.string().max(240), workingFolder: roleInputSchema.shape.workingFolder,
})) });
// Preserve the raw argument keys for the strict tool schemas, including __proto__.
const toolCall = CallToolRequestSchema.extend({ params: CallToolRequestSchema.shape.params.extend({
  arguments: z.custom<Record<string, unknown>>(args => args !== null && typeof args === 'object' && !Array.isArray(args)).optional(),
}) });
const toolError = z.strictObject({ error: z.enum([
  'invalid-input', 'unknown-role', 'provider-disabled', 'cli-not-found', 'unsupported-role-policy', 'worktree-unavailable',
  'unknown-session', 'depth-limit', 'invalid-cwd', 'ended', 'busy', 'spawn-failed', 'unknown-agent', 'agent-not-ready',
  'cancelled', 'internal',
] satisfies AgentToolError[]) });

const REDACTED = '[redacted]';

function clip(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '');
}

/** Free-form descriptions and child replies can include CLI diagnostics or copied configuration. */
function safeText(text: string, length: number): string {
  const redacted = text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/[a-f0-9]{64}|\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?|sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|xox[baprs]-[\w-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/gi, REDACTED)
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\b([\w-]*(?:token|password|secret|api[_-]?key|authorization)[\w-]*["']?\s*[:=]\s*)(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s,;"'`<>]+)/gi, `$1${REDACTED}`)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+|(?<![\w./\\])(?:[a-z]:[\\/]|\\\\|\/{1,2}(?=[^/\s]))[^\s"'`<>]*/gi, value => {
      if (!/^https?:\/\//i.test(value)) return REDACTED;
      const url = URL.parse(value);
      return !url || url.username || url.password || url.search || url.hash || url.hostname === '127.0.0.1' ? REDACTED : value;
    });
  return clip(redacted, length);
}

function publicStatus(agent: AgentStatusResult): AgentStatusResult {
  return { ...agent, result: agent.result === null ? null : safeText(agent.result, 4_000) };
}

type ToolFailure = { error: AgentToolError };
type ToolEntry = {
  definition: Tool;
  invoke(args: unknown, signal: AbortSignal): Promise<CallToolResult>;
};

function failure(error: unknown): CallToolResult {
  const parsed = toolError.safeParse({ error });
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(parsed.success ? parsed.data : { error: 'internal' }) }] };
}

export function registerAgentTools(server: McpServer, manager: SessionManager, caller: McpCaller, leaseSignal: AbortSignal): void {
  const tools = new Map<string, ToolEntry>();
  function add<I extends z.ZodObject, O extends z.ZodObject>(name: string, description: string, input: I, output: O,
    run: (args: z.output<I>, signal: AbortSignal) => z.input<O> | ToolFailure | Promise<z.input<O> | ToolFailure>) {
    tools.set(name, {
      definition: { name, description, inputSchema: z.toJSONSchema(input, { io: 'input' }) as Tool['inputSchema'],
        outputSchema: z.toJSONSchema(output) as Tool['outputSchema'] },
      async invoke(args, signal) {
        try {
          const parsed = input.safeParse(args);
          if (!parsed.success) return failure('invalid-input');
          if (leaseSignal.aborted) return failure('ended');
          const callerError = manager.agentToolCallerError(caller);
          if (callerError) return failure(callerError);
          if (signal.aborted) return failure('cancelled');
          manager.agentToolsDiscovered(caller);
          const result = await run(parsed.data, signal);
          if ('error' in result && !('id' in result)) return failure(result.error);
          const content: Record<string, unknown> = output.parse(result);
          return { structuredContent: content, content: [{ type: 'text', text: JSON.stringify(content) }] };
        } catch {
          return failure('internal');
        }
      },
    });
  }

  add('list_roles', 'List active Dashboard roles.', z.strictObject({}), roleList, () => {
    const roles = manager.listAgentRoles(caller);
    if (!Array.isArray(roles)) return roles;
    return {
      roles: roles.filter(role => safeText(role.name, 64) === role.name).sort((a, b) => a.name.localeCompare(b.name)).map(role => ({
        name: role.name, provider: role.provider, model: role.model === null ? null : safeText(role.model, 256),
        effort: role.effort === null ? null : safeText(role.effort, 32), workingFolder: role.workingFolder,
        description: safeText(role.instructions.split(/\r\n|[\r\n]/).map(line => line.trim()).find(Boolean) ?? '', 240),
      })),
    };
  });
  add('spawn_agent', 'Reserve a Dashboard agent for a role and task.', z.strictObject({ role: spawnRoleName, task: spawnTask }),
    z.strictObject({ id: agentId, state: z.enum(['pending-approval', 'starting']) }), ({ role, task }) => {
      const spawn = manager.requestRoleSpawn(caller, role, task);
      return spawn.ok ? { id: spawn.id, state: spawn.state } : { error: spawn.error };
    });
  add('get_agent_status', 'Read the state and latest result of one of your Dashboard agents.', idInput, agentStatus, ({ id }) => {
    const status = manager.getAgentStatus(caller, id);
    return 'id' in status ? publicStatus(status) : status;
  });
  add('wait_agent', 'Wait for one of your Dashboard agents to finish a turn.',
    z.strictObject({ id: agentId, timeout: z.number().int().min(0).max(MAX_AGENT_WAIT_MS).default(15_000) }),
    z.strictObject({ agent: agentStatus, timedOut: z.boolean() }), async ({ id, timeout }, signal) => {
      const result = await manager.waitForAgent(caller, id, timeout, signal);
      return 'agent' in result ? { ...result, agent: publicStatus(result.agent) } : result;
    });
  add('send_to_agent', 'Send a follow-up to one of your Dashboard agents.', z.strictObject({ id: agentId, message: spawnTask }),
    z.strictObject({ id: agentId, accepted: z.literal(true) }), async ({ id, message }, signal) => {
      const error = await manager.sendToAgent(caller, id, message, signal);
      return error ? { error } : { id, accepted: true as const };
    });

  // Use the SDK's protocol handlers so envelopes get protocol errors while tool arguments get coded tool errors.
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler(ListToolsRequestSchema, () => {
    if (!leaseSignal.aborted) manager.agentToolsDiscovered(caller);
    return { tools: [...tools.values()].map(tool => tool.definition) };
  });
  server.server.setRequestHandler(toolCall, (request, extra) => {
    const tool = tools.get(request.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool');
    const disconnected = mcpRequestSignal();
    const signal = AbortSignal.any(disconnected ? [leaseSignal, extra.signal, disconnected] : [leaseSignal, extra.signal]);
    return tool.invoke(request.params.arguments ?? {}, signal);
  });
}
