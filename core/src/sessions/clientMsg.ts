// zod schemas for controlled-session, workspace, role, layout and office layout client messages.
import { z } from 'zod';
import type { ClientMsg } from '../../../shared/types';
import { currentLayoutSchema, layoutDocSchema, layoutIdSchema } from '../layouts/schema';
import { officeLayoutSchema } from '../office/schema';
import { effortSchema as effort, modelSchema as model, noNul, permissionModeSchema as permissionMode,
  providerSchema as provider, roleInputSchema } from '../roles/schema';
import { spawnRoleName, spawnTask } from './spawnPolicy';

export type CtlClientMsg = Extract<ClientMsg, { type: `ctl${string}` | `chat${string}` }>;
export type TermClientMsg = Extract<ClientMsg, { type: `term${string}` }>;

export function isRequestId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const requestId = z.number().refine(isRequestId);
const sessionId = z.string().min(1).max(128);
const targetId = sessionId.refine(s => noNul(s) && /^(claude|codex|agy):.+$/u.test(s));
const workspaceId = z.string().min(1).max(128).refine(s => noNul(s) && !/\s/.test(s));
const roleId = workspaceId;
const folderPath = z.string().min(1).max(4096).refine(noNul);
/** Terminal ids are minted by core (`term-<uuid>`). */
const terminalId = z.string().regex(/^term-[0-9a-f-]{36}$/u);
const termCols = z.number().int().min(2).max(500);
const termRows = z.number().int().min(1).max(200);
/** Strict: a command, an executable or a path in `open` is rejected, never ignored. */
const termOpen = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('shell'), workspaceId }),
  z.strictObject({ kind: z.enum(['install', 'login']), provider }),
]);
/** At most 64 KiB (UTF-16 units) of terminal input per message. */
export const MAX_TERM_INPUT = 65_536;
/** User messages go to the CLI in full (only the persisted copy is capped). */
const MAX_SEND = 200_000;

const answer = z.union([
  z.object({ decision: z.enum(['allow', 'allowSession', 'deny']), message: z.string().max(4000).optional() }),
  z.object({
    decision: z.literal('answer'),
    answers: z.record(z.string().max(4000), z.string().max(4000))
      .refine(r => Object.keys(r).length <= 32),
  }),
]);

const schemas = {
  ctlRoleList: z.object({ type: z.literal('ctlRoleList'), requestId }),
  ctlRoleSave: z.object({ type: z.literal('ctlRoleSave'), requestId, id: roleId.nullable(), role: roleInputSchema }),
  ctlRoleDelete: z.object({ type: z.literal('ctlRoleDelete'), requestId, id: roleId }),
  ctlRoleSpawn: z.object({ type: z.literal('ctlRoleSpawn'), sessionId, role: spawnRoleName, task: spawnTask, requestId }),
  ctlLayoutGet: z.object({ type: z.literal('ctlLayoutGet'), requestId, id: layoutIdSchema }),
  ctlLayoutSave: z.object({
    type: z.literal('ctlLayoutSave'), requestId, id: layoutIdSchema.nullable(), name: z.string(), doc: layoutDocSchema,
  }),
  ctlLayoutRename: z.object({ type: z.literal('ctlLayoutRename'), requestId, id: layoutIdSchema, name: z.string() }),
  ctlLayoutDelete: z.object({ type: z.literal('ctlLayoutDelete'), requestId, id: layoutIdSchema }),
  ctlLayoutSetCurrent: z.object({ type: z.literal('ctlLayoutSetCurrent'), requestId, current: currentLayoutSchema }),
  ctlOfficeGet: z.object({ type: z.literal('ctlOfficeGet'), requestId, workspaceId }),
  ctlOfficeSave: z.object({ type: z.literal('ctlOfficeSave'), requestId, workspaceId, layout: officeLayoutSchema }),
  ctlOfficeReset: z.object({ type: z.literal('ctlOfficeReset'), requestId, workspaceId }),
  ctlAgentWorktreePreview: z.strictObject({ type: z.literal('ctlAgentWorktreePreview'), agentId: roleId, requestId }),
  ctlAgentWorktreeResolve: z.strictObject({ type: z.literal('ctlAgentWorktreeResolve'), agentId: roleId, requestId,
    revision: z.string().regex(/^[a-f0-9]{64}$/u).optional(), action: z.enum(['merge', 'discard']) }),
  ctlModelList: z.object({ type: z.literal('ctlModelList'), requestId, provider, refresh: z.boolean().optional() }),
  ctlWorkspaceList: z.object({ type: z.literal('ctlWorkspaceList'), requestId }),
  ctlWorkspaceRecent: z.object({ type: z.literal('ctlWorkspaceRecent'), requestId }),
  ctlWorkspaceAdd: z.object({ type: z.literal('ctlWorkspaceAdd'), requestId, path: folderPath }),
  ctlWorkspaceRename: z.object({
    type: z.literal('ctlWorkspaceRename'), requestId, workspaceId,
    name: z.string().max(1024).pipe(z.string().trim().min(1).max(120).refine(noNul)),
  }),
  ctlWorkspaceArchive: z.object({ type: z.literal('ctlWorkspaceArchive'), requestId, workspaceId }),
  ctlWorkspaceHistory: z.object({ type: z.literal('ctlWorkspaceHistory'), requestId, workspaceId, query: z.string().max(256) }),
  ctlHistoryResume: z.object({ type: z.literal('ctlHistoryResume'), requestId, workspaceId, sessionId }),
  ctlCreate: z.object({
    type: z.literal('ctlCreate'), requestId, provider,
    cwd: folderPath,
    model: model.nullable(), effort: effort.nullable(), permissionMode,
  }),
  ctlHandoff: z.object({ type: z.literal('ctlHandoff'), requestId, sessionId, provider }),
  ctlExternalResume: z.object({ type: z.literal('ctlExternalResume'), requestId, targetId, confirm: z.boolean().optional() }),
  ctlExternalHandoff: z.object({ type: z.literal('ctlExternalHandoff'), requestId, targetId, provider }),
  ctlSend: z.object({ type: z.literal('ctlSend'), sessionId, text: z.string().min(1).max(MAX_SEND), requestId: requestId.optional(), confirm: z.boolean().optional() }),
  ctlApprove: z.object({
    type: z.literal('ctlApprove'), sessionId, approvalId: z.string().min(1).max(256), answer, requestId: requestId.optional(),
  }),
  ctlInterrupt: z.object({ type: z.literal('ctlInterrupt'), sessionId, requestId: requestId.optional() }),
  ctlEnd: z.object({ type: z.literal('ctlEnd'), sessionId, requestId: requestId.optional() }),
  ctlRestart: z.object({ type: z.literal('ctlRestart'), sessionId, requestId: requestId.optional(), confirm: z.boolean().optional() }),
  ctlSet: z.object({
    type: z.literal('ctlSet'), sessionId, model: model.optional(), effort: effort.optional(),
    permissionMode: permissionMode.optional(), requestId: requestId.optional(),
  }),
  ctlSetupDetect: z.strictObject({ type: z.literal('ctlSetupDetect'), requestId }),
  ctlTermOpen: z.strictObject({ type: z.literal('ctlTermOpen'), requestId, open: termOpen, cols: termCols, rows: termRows }),
  ctlTermClose: z.strictObject({ type: z.literal('ctlTermClose'), requestId: requestId.optional(), terminalId }),
  chatSubscribe: z.object({ type: z.literal('chatSubscribe'), sessionId }),
  chatUnsubscribe: z.object({ type: z.literal('chatUnsubscribe'), sessionId }),
  chatOlder: z.object({
    type: z.literal('chatOlder'), sessionId, beforeSeq: z.number().int().refine(Number.isSafeInteger), requestId: requestId.optional(),
  }),
} satisfies Record<CtlClientMsg['type'], z.ZodType>;

const termSchemas = {
  termInput: z.strictObject({ type: z.literal('termInput'), terminalId, data: z.string().max(MAX_TERM_INPUT) }),
  termResize: z.strictObject({ type: z.literal('termResize'), terminalId, cols: termCols, rows: termRows }),
  termAttach: z.strictObject({ type: z.literal('termAttach'), terminalId }),
  termDetach: z.strictObject({ type: z.literal('termDetach'), terminalId }),
} satisfies Record<TermClientMsg['type'], z.ZodType>;

/** The validated fire-and-forget terminal message, or null (invalid ones are ignored). */
export function parseTermMsg(msg: unknown): TermClientMsg | null {
  if (!msg || typeof msg !== 'object' || !('type' in msg) || typeof msg.type !== 'string'
    || !Object.prototype.hasOwnProperty.call(termSchemas, msg.type)) return null;
  const result = termSchemas[msg.type as TermClientMsg['type']].safeParse(msg);
  return result.success ? result.data as TermClientMsg : null;
}

export function isCtlType(type: unknown): type is CtlClientMsg['type'] {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(schemas, type);
}

/** The validated message, or null when `msg` is not a well-formed controlled-session message. */
export function parseCtlMsg(msg: unknown): CtlClientMsg | null {
  if (!msg || typeof msg !== 'object' || !('type' in msg) || !isCtlType(msg.type)) return null;
  const result = schemas[msg.type].safeParse(msg);
  return result.success ? result.data as CtlClientMsg : null;
}
