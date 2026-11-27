// Minimal MCP client over Streamable HTTP (JSON-RPC 2.0, JSON or SSE responses).
// Enough for calling the HSP Agentic Payment tools from a program.

type JsonRpcResponse = { jsonrpc: '2.0'; id?: number; result?: any; error?: { code: number; message: string; data?: unknown } };

export type ToolInfo = { name: string; description?: string; inputSchema?: unknown };

export class McpClient {
  readonly url: string;
  private session?: string;
  private nextId = 1;

  constructor(url: string) {
    this.url = url;
  }

  private async post(body: unknown, expectReply: boolean): Promise<JsonRpcResponse | undefined> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (this.session) headers['mcp-session-id'] = this.session;
    const res = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.session = sid;
    if (!res.ok && res.status !== 202) throw new Error(`MCP HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    if (!expectReply) return undefined;
    const type = res.headers.get('content-type') ?? '';
    const text = await res.text();
    if (type.includes('text/event-stream')) {
      // take the last JSON-RPC message carrying our id
      let last: JsonRpcResponse | undefined;
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        try {
          const msg = JSON.parse(line.slice(5).trim()) as JsonRpcResponse;
          if (msg.id !== undefined) last = msg;
        } catch {
          /* keep-alive or partial line */
        }
      }
      if (!last) throw new Error('MCP: no JSON-RPC response in event stream');
      return last;
    }
    return JSON.parse(text) as JsonRpcResponse;
  }

  async request(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++;
    const r = await this.post({ jsonrpc: '2.0', id, method, params }, true);
    if (!r) throw new Error('MCP: empty response');
    if (r.error) throw new Error(`MCP ${method} error ${r.error.code}: ${r.error.message}`);
    return r.result;
  }

  async notify(method: string, params?: unknown): Promise<void> {
    await this.post({ jsonrpc: '2.0', method, params }, false);
  }

  async initialize(): Promise<any> {
    const info = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'tabula-settlement', version: '0.1.0' },
    });
    await this.notify('notifications/initialized');
    return info;
  }

  async listTools(): Promise<ToolInfo[]> {
    const r = await this.request('tools/list', {});
    return (r?.tools ?? []) as ToolInfo[];
  }

  /** Call a tool and return its structured result (structuredContent, or JSON text content). */
  async call(name: string, args: Record<string, unknown>): Promise<any> {
    const r = await this.request('tools/call', { name, arguments: args });
    if (r?.isError) {
      const msg = (r.content ?? []).map((c: { text?: string }) => c.text ?? '').join(' ');
      throw new Error(`tool ${name} failed: ${msg.slice(0, 500)}`);
    }
    if (r?.structuredContent) return r.structuredContent;
    const text = (r?.content ?? []).filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('');
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}
