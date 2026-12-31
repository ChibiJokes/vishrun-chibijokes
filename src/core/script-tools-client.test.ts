import { describe, expect, it } from 'bun:test';
import { createScriptToolsClient } from './script-tools-client';

function setup() {
  const sent: any[] = [];
  let id = 0;
  const client = createScriptToolsClient({ uuid: { v4: () => `id-${++id}` }, sendToBackend: (message) => sent.push(message) });
  const accept = () => {
    const last = sent[sent.length - 1];
    client.receive({ type: 'vsh_script_tools_status', requestId: last.requestId, ready: true, names: last.tools.map((tool: any) => tool.name) });
  };
  return { client, sent, accept };
}

const spec = { name: 'look_up', description: 'Looks something up.' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('createScriptToolsClient', () => {
  it('registers a tool, answers its calls and takes it back', async () => {
    const { client, sent, accept } = setup();
    const registering = client.bridge.register(spec, async (args) => `found ${args.what}`);
    accept();
    const off = await registering;
    expect(client.bridge.list()).toEqual(['look_up']);

    client.receive({ type: 'vsh_script_tool_call', requestId: 'call-1', name: 'look_up', args: { what: 'it' } });
    await settle();
    expect(sent.slice(1)).toEqual([
      { type: 'vsh_script_tool_acknowledge', requestId: 'call-1' },
      { type: 'vsh_script_tool_result', requestId: 'call-1', result: 'found it' },
    ]);

    off();
    expect(sent[sent.length - 1].tools).toEqual([]);
  });

  it('rejects when the host does not allow tools', async () => {
    const { client, sent } = setup();
    const registering = client.bridge.register(spec, () => 'x');
    client.receive({ type: 'vsh_script_tools_status', requestId: sent[0].requestId, ready: false, names: [], reason: 'permission' });
    let message = '';
    await registering.catch((error: Error) => { message = error.message; });
    expect(message).toContain('permission');
    expect(client.bridge.list()).toEqual([]);
  });

  it('reports a failing handler and stays silent after a cancel', async () => {
    const { client, sent, accept } = setup();
    let release: (value: string) => void = () => {};
    const registering = client.bridge.register(spec, (args) => {
      if (args.fail) throw new Error('broken');
      return new Promise<string>((resolve) => { release = resolve; });
    });
    accept();
    await registering;
    client.receive({ type: 'vsh_script_tool_call', requestId: 'call-1', name: 'look_up', args: { fail: true } });
    await settle();
    expect(sent[sent.length - 1]).toEqual({ type: 'vsh_script_tool_result', requestId: 'call-1', error: 'broken' });

    client.receive({ type: 'vsh_script_tool_call', requestId: 'call-2', name: 'look_up', args: {} });
    client.receive({ type: 'vsh_script_tool_cancel', requestId: 'call-2' });
    const before = sent.length;
    release('late');
    await settle();
    expect(sent.length).toBe(before);
  });

  it('ignores tools it does not know and messages of others', () => {
    const { client, sent } = setup();
    client.receive({ type: 'vsh_script_tool_call', requestId: 'call-1', name: 'unknown', args: {} });
    expect(sent).toEqual([]);
    expect(client.receive({ type: 'vsh_generate_result', requestId: 'x' })).toBe(false);
  });
});
