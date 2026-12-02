import { Test } from '@nestjs/testing';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { isRecord } from '@workspace/runtime-safety';

import { InstanceConfigService } from '../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import { MachineConnector } from '../machines/machine-connector.service';
import { RunWorkerModule } from '../runs/run-worker.module';
import { DYNAMIC_TOOL_EXECUTOR_RESOLVER } from '../runs/snapshot-tool-execution';
import {
  EMPTY_MCP_RUNTIME_SERVER_DEFINITIONS,
  MCP_RUNTIME_SERVER_DEFINITIONS,
  McpRuntimeModule,
} from './mcp-runtime.module';
import { McpRuntimeService } from './mcp-runtime.service';
import { WorkspaceMcpClients } from './workspace-mcp-clients';

describe('McpRuntimeModule', () => {
  it('keeps the default production runtime inert over the frozen empty definition map', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [McpRuntimeModule],
    })
      .overrideProvider(InstanceConfigService)
      .useValue({
        config: { ...BUILT_IN_DEFAULTS, mcpServers: {} },
      })
      .compile();

    const definitions = moduleRef.get<
      typeof EMPTY_MCP_RUNTIME_SERVER_DEFINITIONS
    >(MCP_RUNTIME_SERVER_DEFINITIONS);

    const runtime = moduleRef.get(McpRuntimeService);

    expect(definitions).toBe(EMPTY_MCP_RUNTIME_SERVER_DEFINITIONS);
    expect(Object.isFrozen(definitions)).toBe(true);

    await moduleRef.init();
    expect(runtime.snapshotCandidates()).toEqual([]);
    await moduleRef.close();
  });

  it('projects only resolved url and headers from private instance configuration', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [McpRuntimeModule],
    })
      .overrideProvider(InstanceConfigService)
      .useValue({
        config: {
          ...BUILT_IN_DEFAULTS,
          mcpServers: {
            web: {
              type: 'streamable-http',
              url: 'https://mcp.example.test/rpc',
              headers: { authorization: 'Bearer resolved-sentinel' },
            },
          },
        },
      })
      .compile();

    const definitions = moduleRef.get<
      Readonly<
        Record<
          string,
          { readonly url: string; readonly headers?: Record<string, string> }
        >
      >
    >(MCP_RUNTIME_SERVER_DEFINITIONS);

    expect(definitions).toEqual({
      web: {
        url: 'https://mcp.example.test/rpc',
        headers: { authorization: 'Bearer resolved-sentinel' },
      },
    });
    expect(Object.isFrozen(definitions)).toBe(true);
    expect(JSON.stringify(definitions)).not.toContain('streamable-http');

    await moduleRef.close();
  });

  it('wires the graph-local runtime into worker execution', () => {
    const workerImports: unknown = Reflect.getMetadata(
      MODULE_METADATA.IMPORTS,
      RunWorkerModule,
    );

    const workerProviders: unknown = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      RunWorkerModule,
    );

    // The accept path no longer resolves MCP candidates: the executing worker
    // owns catalog composition, so this is the only graph that binds it.
    expect(workerImports).toContain(McpRuntimeModule);
    expect(workerProviders).toContainEqual({
      provide: DYNAMIC_TOOL_EXECUTOR_RESOLVER,
      useExisting: McpRuntimeService,
    });

    // Built by factory so the Machine connector reaches it: a Workspace bound
    // to a Machine resolves its MCP servers there.
    const providers: ReadonlyArray<unknown> = Array.isArray(workerProviders)
      ? workerProviders
      : [];

    const workspaceProvider = providers.find(
      (provider) =>
        isRecord(provider) && provider['provide'] === WorkspaceMcpClients,
    );

    expect(workspaceProvider).toMatchObject({
      provide: WorkspaceMcpClients,
      inject: [McpRuntimeService, MachineConnector],
    });
  });

  it('creates one runtime per Nest application graph', async () => {
    const firstGraph = await Test.createTestingModule({
      imports: [McpRuntimeModule, McpRuntimeModule],
    })
      .overrideProvider(InstanceConfigService)
      .useValue({ config: { ...BUILT_IN_DEFAULTS, mcpServers: {} } })
      .compile();

    const secondGraph = await Test.createTestingModule({
      imports: [McpRuntimeModule],
    })
      .overrideProvider(InstanceConfigService)
      .useValue({ config: { ...BUILT_IN_DEFAULTS, mcpServers: {} } })
      .compile();

    expect(firstGraph.get(McpRuntimeService)).toBe(
      firstGraph.get(McpRuntimeService),
    );
    expect(firstGraph.get(McpRuntimeService)).not.toBe(
      secondGraph.get(McpRuntimeService),
    );

    await firstGraph.close();
    await secondGraph.close();
  });
});
