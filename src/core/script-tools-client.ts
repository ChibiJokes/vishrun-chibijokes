/**
 * Page side of the tools that scripts offer (see backend/script-tools-bridge.ts).
 *
 *   const off = await window.__vishrunTools.register({
 *     name: 'look_up_price',
 *     description: 'Returns the price of an item in the shop.',
 *     parameters: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
 *   }, async ({ item }, { signal }) => prices[item] ?? 'Not for sale');
 *
 * The model that writes the reply can call the tool in the middle of it, and
 * goes on writing with the result. `register` rejects when the host does not
 * allow tools; `off()` takes the tool back.
 */

export interface ScriptToolSpec {
  name: string;
  displayName?: string;
  description: string;
  parameters?: Record<string, unknown>;
  timeoutMs?: number;
}

export type ScriptToolHandler = (
  args: Record<string, unknown>,
  call: { name: string; signal: AbortSignal },
) => unknown | Promise<unknown>;

export interface ScriptToolsStatus {
  ready: boolean;
  names: string[];
  reason?: string;
}

interface ScriptToolsHost {
  uuid: { v4(): string };
  sendToBackend(message: unknown): void;
}

const STATUS_TIMEOUT_MS = 10_000;

export function createScriptToolsClient(host: ScriptToolsHost) {
  const pageId = host.uuid.v4();
  const tools = new Map<string, { spec: ScriptToolSpec; handler: ScriptToolHandler }>();
  const waiting = new Map<string, (status: ScriptToolsStatus) => void>();
  const running = new Map<string, AbortController>();

  const sync = (): Promise<ScriptToolsStatus> => new Promise((resolve) => {
    const requestId = host.uuid.v4();
    const timer = setTimeout(() => {
      waiting.delete(requestId);
      resolve({ ready: false, names: [], reason: 'no-answer' });
    }, STATUS_TIMEOUT_MS);
    waiting.set(requestId, (status) => {
      clearTimeout(timer);
      waiting.delete(requestId);
      resolve(status);
    });
    host.sendToBackend({
      type: 'vsh_script_tools_set',
      requestId,
      pageId,
      tools: [...tools.values()].map(({ spec }) => spec),
    });
  });

  const run = async (requestId: string, name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) return;
    host.sendToBackend({ type: 'vsh_script_tool_acknowledge', requestId });
    const controller = new AbortController();
    running.set(requestId, controller);
    try {
      const result = await tool.handler(args, { name, signal: controller.signal });
      if (controller.signal.aborted) return;
      host.sendToBackend({
        type: 'vsh_script_tool_result',
        requestId,
        result: typeof result === 'string' ? result : JSON.stringify(result ?? ''),
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      host.sendToBackend({
        type: 'vsh_script_tool_result',
        requestId,
        error: (error instanceof Error ? error.message : String(error)) || 'Unknown error',
      });
    } finally {
      running.delete(requestId);
    }
  };

  const bridge = Object.freeze({
    async register(spec: ScriptToolSpec, handler: ScriptToolHandler): Promise<() => void> {
      if (!spec || typeof spec !== 'object' || typeof spec.name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(spec.name)) {
        throw new TypeError('A tool needs a name made of letters, digits and underscores');
      }
      if (typeof spec.description !== 'string' || !spec.description.trim()) throw new TypeError('A tool needs a description');
      if (typeof handler !== 'function') throw new TypeError('Tool handler must be a function');

      const entry = { spec: { ...spec }, handler };
      tools.set(spec.name, entry);
      const status = await sync();
      if (!status.ready || !status.names.includes(spec.name)) {
        if (tools.get(spec.name) === entry) tools.delete(spec.name);
        throw new Error(status.reason === 'permission'
          ? 'Vishrun has no permission to offer tools. Allow "tools" for it in the extension settings.'
          : 'The tool could not be registered.');
      }
      return () => {
        if (tools.get(spec.name) !== entry) return;
        tools.delete(spec.name);
        void sync();
      };
    },
    list: (): string[] => [...tools.keys()],
  });

  return {
    bridge,
    /** Returns true when the message belonged to this feature. */
    receive(message: { type?: string; requestId?: string; [key: string]: unknown }): boolean {
      const requestId = message.requestId || '';
      if (message.type === 'vsh_script_tools_status') {
        waiting.get(requestId)?.({
          ready: message.ready === true,
          names: Array.isArray(message.names) ? message.names.map(String) : [],
          ...(typeof message.reason === 'string' ? { reason: message.reason } : {}),
        });
        return true;
      }
      if (message.type === 'vsh_script_tool_call') {
        const args = message.args && typeof message.args === 'object' ? message.args as Record<string, unknown> : {};
        void run(requestId, String(message.name || ''), args);
        return true;
      }
      if (message.type === 'vsh_script_tool_cancel') {
        running.get(requestId)?.abort();
        running.delete(requestId);
        return true;
      }
      return false;
    },
    dispose(): void {
      for (const controller of running.values()) controller.abort();
      running.clear();
      if (tools.size > 0) {
        tools.clear();
        host.sendToBackend({ type: 'vsh_script_tools_set', requestId: host.uuid.v4(), pageId, tools: [] });
      }
      for (const settle of [...waiting.values()]) settle({ ready: false, names: [], reason: 'disposed' });
    },
  };
}
