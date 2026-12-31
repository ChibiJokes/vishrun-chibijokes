import { api } from './common';

/**
 * Tools offered by scripts.
 *
 * A script that runs in the page can offer a tool to the model that writes the
 * reply. The host only accepts tools from an extension, and it asks for their
 * result on the server, so this bridge registers them on the script's behalf
 * and passes each call on to the page of the user whose reply is being written.
 *
 * The host's registry is shared by everybody on the server. A tool therefore
 * stays registered for as long as at least one user offers it, and a call for a
 * user who does not is answered right here.
 */

const LOG_PREFIX = '[vishrun:script-tools]';
const NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
const MAX_TOOLS_PER_PAGE = 16;
const MAX_PAGES_PER_USER = 12;
const MAX_RESULT_LENGTH = 60_000;
/** A page that is open says so at once. A closed one must not hold up a reply. */
const ACKNOWLEDGE_TIMEOUT_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_TIMEOUT_MS = 120_000;

export interface ScriptToolDefinition {
  name: string;
  displayName: string;
  description: string;
  parameters: Record<string, unknown>;
  timeoutMs: number;
}

interface PendingCall {
  userId: string;
  finish: (result: string) => void;
  acknowledge: () => void;
}

interface RegisteredTool {
  definition: ScriptToolDefinition;
  signature: string;
}

/** user → page → tools. Each open page keeps its own list, so closing one does not take the tools of another away. */
const toolsByUser = new Map<string, Map<string, Map<string, ScriptToolDefinition>>>();
const registeredTools = new Map<string, RegisteredTool>();
const pendingCalls = new Map<string, PendingCall>();
let invocationHandlerInstalled = false;

function normalizeDefinition(value: unknown): ScriptToolDefinition | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  if (!NAME_PATTERN.test(name) || !description) return null;
  const parameters = raw.parameters && typeof raw.parameters === 'object' && !Array.isArray(raw.parameters)
    ? raw.parameters as Record<string, unknown>
    : { type: 'object', properties: {} };
  const timeoutMs = Number(raw.timeoutMs);
  return {
    name,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim().slice(0, 80) : name,
    description: description.slice(0, 4_000),
    parameters,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
  };
}

function signatureOf(definition: ScriptToolDefinition): string {
  return JSON.stringify([definition.displayName, definition.description, definition.parameters]);
}

async function mayRegisterTools(): Promise<boolean> {
  try {
    return (await api.permissions.getGranted()).includes('tools');
  } catch (_) {
    return false;
  }
}

function findTool(userId: string, name: string): ScriptToolDefinition | undefined {
  for (const tools of toolsByUser.get(userId)?.values() ?? []) {
    const definition = tools.get(name);
    if (definition) return definition;
  }
  return undefined;
}

function setPageTools(userId: string, pageId: string, tools: Map<string, ScriptToolDefinition> | null): void {
  const pages = toolsByUser.get(userId) ?? new Map<string, Map<string, ScriptToolDefinition>>();
  pages.delete(pageId);
  if (tools) pages.set(pageId, tools);
  // A page that was closed without saying so is only noticed later. The newest ones count.
  while (pages.size > MAX_PAGES_PER_USER) pages.delete(pages.keys().next().value as string);
  if (pages.size > 0) toolsByUser.set(userId, pages);
  else {
    toolsByUser.delete(userId);
    for (const pending of [...pendingCalls.values()]) {
      if (pending.userId === userId) pending.finish('This tool is not available any more. Continue without it.');
    }
  }
  syncRegistry();
}

/** No page answered, so every page that offered this tool is gone. */
function forgetTool(userId: string, name: string): void {
  const pages = toolsByUser.get(userId);
  if (!pages) return;
  for (const [pageId, tools] of [...pages]) {
    tools.delete(name);
    if (tools.size === 0) pages.delete(pageId);
  }
  if (pages.size === 0) toolsByUser.delete(userId);
  syncRegistry();
}

function syncRegistry(): void {
  const wanted = new Map<string, ScriptToolDefinition>();
  for (const pages of toolsByUser.values()) {
    for (const tools of pages.values()) {
      for (const [name, definition] of tools) {
        if (!wanted.has(name)) wanted.set(name, definition);
      }
    }
  }

  for (const name of [...registeredTools.keys()]) {
    if (wanted.has(name)) continue;
    registeredTools.delete(name);
    api.unregisterTool(name);
  }

  for (const [name, definition] of wanted) {
    const signature = signatureOf(definition);
    if (registeredTools.get(name)?.signature === signature) continue;
    registeredTools.set(name, { definition, signature });
    api.registerTool({
      name,
      display_name: definition.displayName,
      description: definition.description,
      parameters: definition.parameters,
      council_eligible: false,
      inline_available: true,
    } as any);
  }
}

function callPage(definition: ScriptToolDefinition, args: Record<string, unknown>, userId: string): Promise<string> {
  const requestId = crypto.randomUUID();
  return new Promise<string>((resolve) => {
    let acknowledged = false;
    const finish = (result: string) => {
      if (!pendingCalls.has(requestId)) return;
      pendingCalls.delete(requestId);
      clearTimeout(acknowledgeTimer);
      clearTimeout(resultTimer);
      resolve(result.slice(0, MAX_RESULT_LENGTH));
    };
    const giveUp = (reason: string) => {
      api.sendToFrontend({ type: 'vsh_script_tool_cancel', requestId }, userId);
      finish(reason);
    };
    const acknowledgeTimer = setTimeout(() => {
      if (acknowledged) return;
      giveUp('Nobody answered this tool call. Continue without it.');
      forgetTool(userId, definition.name);
    }, ACKNOWLEDGE_TIMEOUT_MS);
    const resultTimer = setTimeout(() => {
      giveUp('This tool took too long. Continue without it.');
    }, definition.timeoutMs);

    pendingCalls.set(requestId, { userId, finish, acknowledge: () => { acknowledged = true; } });
    api.sendToFrontend({ type: 'vsh_script_tool_call', requestId, name: definition.name, args }, userId);
  });
}

/** Host-added metadata is not part of what the model asked for. */
function ownArguments(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'context' || key.startsWith('__')) continue;
    out[key] = entry;
  }
  return out;
}

function installInvocationHandler(): void {
  if (invocationHandlerInstalled) return;
  invocationHandlerInstalled = true;
  (api as any).on('TOOL_INVOCATION', (payload: unknown, userId?: string) => {
    const call = payload as { toolName?: unknown; args?: unknown } | null;
    const name = typeof call?.toolName === 'string' ? call.toolName.split(':').pop() ?? '' : '';
    if (!name || !registeredTools.has(name)) return undefined;
    const definition = userId ? findTool(userId, name) : undefined;
    if (!userId || !definition) return 'This tool is not available here. Continue without it.';
    return callPage(definition, ownArguments(call?.args), userId);
  });
}

async function setTools(userId: string, pageId: string, requestId: string, value: unknown): Promise<void> {
  const definitions = (Array.isArray(value) ? value : [])
    .slice(0, MAX_TOOLS_PER_PAGE)
    .map(normalizeDefinition)
    .filter((definition): definition is ScriptToolDefinition => !!definition);

  if (definitions.length === 0) {
    setPageTools(userId, pageId, null);
    api.sendToFrontend({ type: 'vsh_script_tools_status', requestId, ready: true, names: [] }, userId);
    return;
  }

  if (!await mayRegisterTools()) {
    setPageTools(userId, pageId, null);
    api.sendToFrontend({
      type: 'vsh_script_tools_status',
      requestId,
      ready: false,
      names: [],
      reason: 'permission',
    }, userId);
    return;
  }

  installInvocationHandler();
  setPageTools(userId, pageId, new Map(definitions.map((definition) => [definition.name, definition])));
  api.sendToFrontend({
    type: 'vsh_script_tools_status',
    requestId,
    ready: true,
    names: definitions.map((definition) => definition.name),
  }, userId);
}

export function installScriptToolsBridgeHandler(): void {
  api.onFrontendMessage((payload, userId) => {
    if (!payload || typeof payload !== 'object') return;
    const message = payload as { type?: unknown; requestId?: unknown; pageId?: unknown; tools?: unknown; result?: unknown; error?: unknown };
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';

    if (message.type === 'vsh_script_tools_set') {
      const pageId = typeof message.pageId === 'string' ? message.pageId : '';
      void setTools(userId, pageId, requestId, message.tools).catch((error: unknown) => {
        console.warn(LOG_PREFIX, 'the tools could not be registered:', error);
        api.sendToFrontend({ type: 'vsh_script_tools_status', requestId, ready: false, names: [], reason: 'error' }, userId);
      });
      return;
    }

    if (message.type !== 'vsh_script_tool_acknowledge' && message.type !== 'vsh_script_tool_result') return;
    const pending = pendingCalls.get(requestId);
    if (!pending || pending.userId !== userId) return;

    if (message.type === 'vsh_script_tool_acknowledge') {
      pending.acknowledge();
      return;
    }

    if (typeof message.error === 'string' && message.error) {
      pending.finish(`This tool failed: ${message.error.slice(0, 500)}`);
      return;
    }
    pending.finish(typeof message.result === 'string' ? message.result : JSON.stringify(message.result ?? ''));
  });
}
