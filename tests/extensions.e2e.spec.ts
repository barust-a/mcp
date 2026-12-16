/**
 * The `extensions` option: MCP extensions passed through to the SDK's `McpServer`, set up on every server instance the
 * module builds, and picked per instance when the option is a function, as `filter` picks primitives.
 */
import { PassThrough } from 'node:stream';
import {
  Injectable,
  Module,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  type ModuleMetadata,
  type Type,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { ServerExtension } from '@modelcontextprotocol/server';
import {
  McpModule,
  McpStdioServer,
  Tool,
  type McpContextType,
  type McpModuleOptions,
  type McpServing,
} from '../lib/index.js';
import { connectMcpClient } from '../lib/testing/index.js';
import { createApp, urlOf } from './support/adapters.js';
import { connect, eras, text } from './support/clients.js';

const ID = 'com.example/greeting';

@Injectable()
class CatalogTools {
  @Tool({ description: 'Lists the catalog' })
  browse() {
    return 'browsed';
  }
}

/** Refuses every MCP call that runs through Nest's enhancers. */
@Injectable()
class DenyGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    return context.getType<McpContextType>() !== 'mcp';
  }
}

/** An extension that advertises a capability and registers a tool of its own; `setups` counts its `setup` calls. */
function greeting(setups: { count: number } = { count: 0 }): ServerExtension {
  return {
    id: ID,
    setup(ctx) {
      setups.count++;
      ctx.capability({ greeting: 'hello' });
      ctx.mcp.registerTool('greet', { description: 'Says hello' }, () => ({
        content: [{ type: 'text', text: 'hello' }],
      }));
    },
  };
}

/** The `x-plan` header of the request the server is built for, whatever the platform's request looks like. */
function planOf(serving: McpServing): string | undefined {
  const headers = (serving.request as { headers?: Record<string, string | string[] | undefined> } | undefined)?.headers;
  const plan = headers?.['x-plan'];
  return Array.isArray(plan) ? plan[0] : plan;
}

function moduleWith(
  extensions: McpModuleOptions['extensions'],
  providers: NonNullable<ModuleMetadata['providers']> = [],
): Type<unknown> {
  @Module({
    imports: [McpModule.forRoot({ name: 'extended', version: '1.0.0', extensions })],
    providers: [CatalogTools, ...providers],
  })
  class ExtendedModule {}
  return ExtendedModule;
}

async function init(module: Type<unknown>) {
  const moduleRef = await Test.createTestingModule({
    imports: [module],
  }).compile();
  return moduleRef.init();
}

const names = (list: readonly { name: string }[]) => list.map((entry) => entry.name).sort();

describe('extensions over HTTP', () => {
  let app: INestApplication;
  const setups = { count: 0 };

  beforeAll(async () => {
    app = await createApp('express', moduleWith([greeting(setups)]));
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each(eras)('advertises them and serves what they register, %s client', async (era) => {
    const client = await connect(await urlOf(app), era);

    expect(client.getServerCapabilities()?.extensions?.[ID]).toEqual({ greeting: 'hello' });
    expect(names((await client.listTools()).tools)).toEqual(['browse', 'greet']);
    expect(text(await client.callTool({ name: 'greet', arguments: {} }))).toBe('hello');

    await client.close();
  });

  it('runs each setup once per server instance, so per request', async () => {
    const client = await connect(await urlOf(app), 'modern');
    const before = setups.count;

    await client.listTools();
    await client.listTools();

    expect(setups.count).toBe(before + 2);

    await client.close();
  });
});

describe('extensions as a function over HTTP', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createApp('express', moduleWith((serving) => (planOf(serving) === 'pro' ? [greeting()] : undefined)));
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each(eras)('sets up the extensions picked for each request, %s client', async (era) => {
    const url = await urlOf(app);
    const free = await connect(url, era);
    const pro = await connect(url, era, { 'x-plan': 'pro' });

    expect(free.getServerCapabilities()?.extensions?.[ID]).toBeUndefined();
    expect(names((await free.listTools()).tools)).toEqual(['browse']);
    expect(pro.getServerCapabilities()?.extensions?.[ID]).toEqual({ greeting: 'hello' });
    expect(names((await pro.listTools()).tools)).toEqual(['browse', 'greet']);

    await free.close();
    await pro.close();
  });
});

describe('extensions', () => {
  it('receives what the server is built for, and may be async', async () => {
    const servings: McpServing[] = [];
    const moduleRef = await init(
      moduleWith(async (serving) => {
        servings.push(serving);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return [greeting()];
      }),
    );
    const client = await connectMcpClient(moduleRef);

    expect(client.getServerCapabilities()?.extensions?.[ID]).toEqual({ greeting: 'hello' });
    expect(servings[0]).toMatchObject({ transport: 'http', era: 'modern' });

    await client.close();
    await moduleRef.close();
  });

  it('waits for an async setup', async () => {
    const moduleRef = await init(
      moduleWith([
        {
          id: ID,
          async setup(ctx) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            ctx.capability({ ready: true });
          },
        },
      ]),
    );
    const client = await connectMcpClient(moduleRef);

    expect(client.getServerCapabilities()?.extensions?.[ID]).toEqual({ ready: true });

    await client.close();
    await moduleRef.close();
  });

  it('runs what they register outside Nest guards', async () => {
    const moduleRef = await init(moduleWith([greeting()], [{ provide: APP_GUARD, useClass: DenyGuard }]));
    const client = await connectMcpClient(moduleRef);

    expect(text(await client.callTool({ name: 'greet', arguments: {} }))).toBe('hello');
    expect((await client.callTool({ name: 'browse', arguments: {} })).isError).toBe(true);

    await client.close();
    await moduleRef.close();
  });

  it('fails the request when it throws', async () => {
    const app = await createApp(
      'express',
      moduleWith(() => {
        throw new Error('feature service is down');
      }),
    );
    await expect(connect(await urlOf(app), 'legacy')).rejects.toThrow();
    await app.close();
  });

  it('fails the request when it returns something other than an array', async () => {
    const app = await createApp('express', moduleWith((() => null) as unknown as McpModuleOptions['extensions']));
    await expect(connect(await urlOf(app), 'legacy')).rejects.toThrow();
    await app.close();
  });

  it('fails the request when two extensions share an id', async () => {
    const app = await createApp('express', moduleWith([greeting(), greeting()]));
    await expect(connect(await urlOf(app), 'legacy')).rejects.toThrow();
    await app.close();
  });

  it('fails the request when an async setup rejects', async () => {
    const app = await createApp(
      'express',
      moduleWith([
        {
          id: ID,
          async setup() {
            throw new Error('task store is down');
          },
        },
      ]),
    );
    await expect(connect(await urlOf(app), 'legacy')).rejects.toThrow();
    await app.close();
  });
});

describe('extensions over stdio', () => {
  it('advertises them on the connection', async () => {
    const servings: McpServing[] = [];
    const moduleRef = await init(
      moduleWith((serving) => {
        servings.push(serving);
        return [greeting()];
      }),
    );
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const listening = moduleRef.get(McpStdioServer).listen({ stdin, stdout });
    let buffer = '';
    const response = new Promise<any>((resolve) =>
      stdout.on('data', (chunk) => {
        buffer += String(chunk);
        const newline = buffer.indexOf('\n');
        if (newline >= 0) {
          resolve(JSON.parse(buffer.slice(0, newline)));
        }
      }),
    );

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '1.0.0' } },
      })}\n`,
    );

    expect((await response).result.capabilities.extensions).toEqual({ [ID]: { greeting: 'hello' } });
    expect(servings).toEqual([{ transport: 'stdio', era: 'legacy' }]);

    stdin.end();
    await listening;
    await moduleRef.close();
  });
});
