import { Inject, Injectable, type OnModuleInit, type Type } from '@nestjs/common';
import { DiscoveryService, ExternalContextCreator, MetadataScanner } from '@nestjs/core';
import { McpParamsFactory, recordHandlerParams } from '../context/mcp-params.js';
import type { McpContext } from '../interfaces/mcp-context.interface.js';
import type { McpModuleOptions } from '../interfaces/mcp-module-options.interface.js';
import type {
  McpPrimitiveMetadata,
  McpSchema,
  PromptOptions,
  ResourceOptions,
  ResourceTemplateOptions,
  ToolOptions,
} from '../interfaces/primitive-options.interface.js';
import {
  MCP_CONTEXT_TYPE,
  MCP_HTTP_ENDPOINT,
  MCP_MODULE_OPTIONS,
  MCP_PARAMS_METADATA,
  MCP_PRIMITIVE_METADATA,
} from '../mcp.constants.js';
import { assertName, assertScopes, assertToolName, isUriTemplate } from '../utils/names.util.js';
import { prepareSchema } from '../utils/schema.util.js';

/** A method behind Nest's enhancers: called as `(input, context)`. */
export type McpHandler = (input: unknown, context: McpContext) => Promise<unknown>;

interface Entry<TOptions> {
  name: string;
  options: TOptions;
  handler: McpHandler;
  /** `Class.method`, or `Host register("name")`, for messages. */
  where: string;
}

export interface McpToolEntry extends Entry<ToolOptions> {
  inputSchema?: McpSchema;
  outputSchema?: McpSchema;
}

export interface McpResourceEntry extends Entry<ResourceOptions> {
  uri: string;
}

export interface McpResourceTemplateEntry extends Entry<ResourceTemplateOptions> {
  uriTemplate: string;
}

export interface McpPromptEntry extends Entry<PromptOptions> {
  argsSchema?: McpSchema;
}

type Data<TOptions> = Omit<TOptions, 'name'>;

const KINDS = ['tool', 'resource', 'resource-template', 'prompt'];

/**
 * A primitive defined as data, for `McpRegistry.register()`. Its `handler` is called as `(input, context)` (with the
 * `host` instance as `this`, when it is a `function`), through the enhancers of the `host` provider's class and the
 * global ones, as a decorated method of that class would be.
 */
export type McpRegistration = { host: Type<unknown>; handler: (input: any, context: McpContext) => unknown } & (
  | { kind: 'tool'; name: string; options?: Data<ToolOptions> }
  | { kind: 'resource'; name: string; options: Data<ResourceOptions> }
  | { kind: 'resource-template'; name: string; options: Data<ResourceTemplateOptions> }
  | { kind: 'prompt'; name: string; options?: Data<PromptOptions> }
);

/**
 * The application's tools, resources and prompts: those found at startup on the providers of the application (or of
 * the `include` modules), and those added with `register()` (which `unregister()` takes back), each wrapped by Nest's
 * enhancers. The servers built per request or per connection register these.
 */
@Injectable()
export class McpRegistry implements OnModuleInit {
  readonly tools: McpToolEntry[] = [];
  readonly resources: McpResourceEntry[] = [];
  readonly resourceTemplates: McpResourceTemplateEntry[] = [];
  readonly prompts: McpPromptEntry[] = [];

  private readonly paramsFactory = new McpParamsFactory();
  private scanned = false;
  /** Registrations made before the scan: until then, a host and its enhancers may not be built yet. */
  private readonly pending: { kind: McpRegistration['kind']; name: string; add: () => void }[] = [];
  /** The entries added with `register()`: the only ones `replace` and `unregister()` may take away. */
  private readonly registered = new Set<Entry<unknown>>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly externalContextCreator: ExternalContextCreator,
    @Inject(MCP_MODULE_OPTIONS) private readonly options: McpModuleOptions,
    @Inject(MCP_HTTP_ENDPOINT) private readonly endpoint: { path: string | null },
  ) {}

  onModuleInit() {
    this.scan();
  }

  /** How many primitives there are. */
  get size(): number {
    return this.tools.length + this.resources.length + this.resourceTemplates.length + this.prompts.length;
  }

  /**
   * Adds a primitive defined as data, checked as a decorated one is, and served by the servers built from now on: the
   * next HTTP request, the next stdio connection. Its handler runs through the guards, interceptors, pipes and
   * exception filters of the `host` provider's class and the global ones. The `host` must be a singleton provider.
   * Called before the application's modules are initialized (from a constructor, say), the rest of the checks and the
   * registration wait until the module looks for its primitives, once every provider and enhancer is built.
   *
   * A name already taken is rejected, unless `{ replace: true }` is given and the primitive of that kind and name was
   * added with `register()` too: the new one then takes its place (and its position in the lists; for resources, the
   * place of every one registered under that name), from the next server built on; servers already built keep serving
   * the old one. With nothing to replace, it is added. A decorated method cannot be replaced.
   */
  register(registration: McpRegistration, { replace = false }: { replace?: boolean } = {}): void {
    const { host, kind, name, handler } = registration;
    const where = `${host?.name ?? 'register()'} register(${JSON.stringify(name)})`;
    if (typeof host !== 'function' || typeof name !== 'string' || typeof handler !== 'function') {
      throw new TypeError(`${where}: a registration needs a \`host\` provider class, a \`name\` and a \`handler\` function.`);
    }
    assertKind(kind, where);
    const wrapper = this.discovery.getProviders().find((provider) => provider.metatype === host && !provider.isAlias);
    if (!wrapper?.instance || typeof wrapper.instance !== 'object') {
      throw new Error(`${where}: ${host.name} is not a provider of the application.`);
    }

    const metadata = { kind, options: { ...registration.options, name } } as McpPrimitiveMetadata;
    assertScopes(metadata.options.scopes, where);
    assertLocation(metadata, where);
    const add = () => {
      this.assertStatic(wrapper, where);
      if (this.scanned) {
        this.assertScopesAreEnforced([{ where, options: metadata.options }]);
      }
      // Read when adding: Nest replaces the placeholder of a provider it hasn't built yet.
      const wrapped = this.wrap(wrapper.instance, handler as never, `mcp:${kind}:${name}`);
      if (replace) {
        this.replace(metadata, name, where, wrapped);
      } else {
        this.registered.add(this.add(metadata, name, where, wrapped));
      }
    };
    if (this.scanned) {
      add();
    } else {
      this.pending.push({ kind, name, add });
    }
  }

  /**
   * Removes the primitive of this kind and name added with `register()` (for resources, which may share a name, every
   * one of them), from the next server built on: the next HTTP request, the next stdio connection. Servers already
   * built keep serving it. Returns `false` when there is none. A decorated method cannot be removed: leave it out with
   * the `filter` option instead. Called before the application's modules are initialized, it takes back the
   * registrations made before it.
   */
  unregister(kind: McpRegistration['kind'], name: string): boolean {
    const where = `unregister(${JSON.stringify(name)})`;
    if (typeof name !== 'string') {
      throw new TypeError(`${where}: give the \`kind\` and the \`name\` of a primitive added with register().`);
    }
    assertKind(kind, where);
    if (!this.scanned) {
      return this.removePending(kind, name);
    }
    const removable = this.findRemovable(kind, name, where);
    this.removeRegistered(kind, removable);
    return removable.length > 0;
  }

  /** Finds the primitives, once. */
  scan(): void {
    if (this.scanned) {
      return;
    }

    for (const { add } of this.pending.splice(0)) {
      add();
    }

    const seen = new Set<object>();
    const wrappers = this.discovery.getProviders(this.options.include ? { include: this.options.include } : undefined);
    for (const wrapper of wrappers) {
      const { instance } = wrapper;
      if (!instance || typeof instance !== 'object' || wrapper.isAlias || seen.has(instance)) {
        continue;
      }
      seen.add(instance);

      const prototype = Object.getPrototypeOf(instance);
      for (const methodName of this.scanner.getAllMethodNames(prototype)) {
        const method = prototype[methodName];
        const metadata: McpPrimitiveMetadata | undefined = Reflect.getMetadata(MCP_PRIMITIVE_METADATA, method);
        if (!metadata) {
          continue;
        }

        const where = `${wrapper.metatype?.name ?? instance.constructor.name}.${methodName}`;
        this.assertStatic(wrapper, where);
        this.add(metadata, methodName, where, this.wrap(instance, method, methodName));
      }
    }

    this.assertScopesAreEnforced();
    this.scanned = true;
  }

  private assertStatic(wrapper: { isDependencyTreeStatic(): boolean }, where: string) {
    if (!wrapper.isDependencyTreeStatic()) {
      throw new Error(
        `${where}: MCP tools, resources and prompts must be on singleton providers, and this one is ` +
          'request-scoped or transient (or depends on a request-scoped provider). Request-scoped providers are not ' +
          'supported yet.',
      );
    }
  }

  /** `method` behind the enhancers of `instance`'s class, called as `(input, context)`. */
  private wrap(instance: object, method: Function, methodName: string): McpHandler {
    recordHandlerParams(instance.constructor, methodName);
    return this.externalContextCreator.create(
      instance,
      method as never,
      methodName,
      MCP_PARAMS_METADATA,
      this.paramsFactory,
      undefined,
      undefined,
      undefined,
      MCP_CONTEXT_TYPE,
    ) as McpHandler;
  }

  private entriesOf(kind: McpRegistration['kind']): Entry<unknown>[] {
    switch (kind) {
      case 'tool':
        return this.tools;
      case 'resource':
        return this.resources;
      case 'resource-template':
        return this.resourceTemplates;
      case 'prompt':
        return this.prompts;
    }
  }

  /** Takes back the registrations of this kind and name that wait for the scan. Returns `false` when there is none. */
  private removePending(kind: McpRegistration['kind'], name: string): boolean {
    const before = this.pending.length;
    const kept = this.pending.filter((pending) => pending.kind !== kind || pending.name !== name);
    this.pending.splice(0, before, ...kept);
    return kept.length < before;
  }

  /**
   * The entries `unregister()` may remove, after checking that none of that name is a decorated method (resources may
   * share a name, so a decorated resource is left alone instead).
   */
  private findRemovable(kind: McpRegistration['kind'], name: string, where: string): Entry<unknown>[] {
    const named = this.entriesOf(kind).filter((entry) => entry.name === name);
    // Resources may share a name: a decorated one of the same name stays.
    if (kind !== 'resource') {
      const decorated = named.find((entry) => !this.registered.has(entry));
      if (decorated) {
        throw new Error(
          `${where}: the ${kind.replace('-', ' ')} "${name}" is ${decorated.where}, a decorated method. Only primitives added ` +
            'with register() can be removed; leave it out with the `filter` option instead.',
        );
      }
    }
    return named.filter((entry) => this.registered.has(entry));
  }

  /** Takes these registered entries out of the list of their kind. */
  private removeRegistered(kind: McpRegistration['kind'], toRemove: Entry<unknown>[]) {
    const entries = this.entriesOf(kind);
    for (const entry of toRemove) {
      entries.splice(entries.indexOf(entry), 1);
      this.registered.delete(entry);
    }
  }

  /**
   * Adds a registered entry in place of those of the same kind and name added with `register()`, checked against the
   * others: if the new one is rejected, the old ones stay.
   */
  private replace(metadata: McpPrimitiveMetadata, name: string, where: string, handler: McpHandler) {
    this.assertReplaceable(metadata.kind, name, where);
    const old = this.entriesOf(metadata.kind).filter((entry) => entry.name === name && this.registered.has(entry));
    const added = this.addInPlaceOf(old, metadata, name, where, handler);
    for (const entry of old) {
      this.registered.delete(entry);
    }
    this.registered.add(added);
  }

  /** Rejects replacing a decorated method. Resources may share a name: theirs is no conflict. */
  private assertReplaceable(kind: McpRegistration['kind'], name: string, where: string) {
    if (kind === 'resource') {
      return;
    }
    const decorated = this.entriesOf(kind).find((entry) => entry.name === name && !this.registered.has(entry));
    if (decorated) {
      throw new Error(
        `${where}: the ${kind.replace('-', ' ')} "${name}" is ${decorated.where}, a decorated method, which ` +
          'register() cannot replace. Give one of them another { name }.',
      );
    }
  }

  /**
   * Adds the entry without the `old` ones, at the place of the first of them rather than last. If the new entry is
   * rejected, the list is left as it was.
   */
  private addInPlaceOf(
    old: Entry<unknown>[],
    metadata: McpPrimitiveMetadata,
    name: string,
    where: string,
    handler: McpHandler,
  ): Entry<unknown> {
    const entries = this.entriesOf(metadata.kind);
    const before = [...entries];
    const index = old.length > 0 ? entries.indexOf(old[0]!) : -1;
    entries.splice(0, entries.length, ...before.filter((entry) => !old.includes(entry)));
    let added: Entry<unknown>;
    try {
      added = this.add(metadata, name, where, handler);
    } catch (error) {
      entries.splice(0, entries.length, ...before);
      throw error;
    }
    if (index >= 0) {
      entries.splice(index, 0, entries.pop()!);
    }
    return added;
  }

  private add(metadata: McpPrimitiveMetadata, methodName: string, where: string, handler: McpHandler): Entry<unknown> {
    assertScopes(metadata.options.scopes, where);
    switch (metadata.kind) {
      case 'tool': {
        const { options } = metadata;
        const name = options.name ?? methodName;
        assertToolName(name, where);
        this.assertUnique(this.tools, name, where, 'tool');
        const entry: McpToolEntry = {
          name,
          options,
          handler,
          where,
          inputSchema: options.inputSchema && prepareSchema(options.inputSchema, `${where} inputSchema`, 'input'),
          outputSchema: options.outputSchema && prepareSchema(options.outputSchema, `${where} outputSchema`, 'output'),
        };
        this.tools.push(entry);
        return entry;
      }
      case 'resource': {
        const { options } = metadata;
        const name = options.name ?? methodName;
        assertName(name, where, 'resource');
        const uri = new URL(options.uri).href;
        const existing = this.resources.find((entry) => entry.uri === uri);
        if (existing) {
          throw new Error(`${where}: the resource "${uri}" is already served by ${existing.where}.`);
        }
        const entry: McpResourceEntry = { name, options, handler, where, uri };
        this.resources.push(entry);
        return entry;
      }
      case 'resource-template': {
        const { options } = metadata;
        const name = options.name ?? methodName;
        assertName(name, where, 'resource template');
        this.assertUnique(this.resourceTemplates, name, where, 'resource template');
        const existing = this.resourceTemplates.find((entry) => entry.uriTemplate === options.uriTemplate);
        if (existing) {
          throw new Error(`${where}: the URI template "${options.uriTemplate}" is already served by ${existing.where}.`);
        }
        const entry: McpResourceTemplateEntry = { name, options, handler, where, uriTemplate: options.uriTemplate };
        this.resourceTemplates.push(entry);
        return entry;
      }
      case 'prompt': {
        const { options } = metadata;
        const name = options.name ?? methodName;
        assertName(name, where, 'prompt');
        this.assertUnique(this.prompts, name, where, 'prompt');
        const entry: McpPromptEntry = {
          name,
          options,
          handler,
          where,
          argsSchema: options.argsSchema && prepareSchema(options.argsSchema, `${where} argsSchema`, 'input'),
        };
        this.prompts.push(entry);
        return entry;
      }
    }
  }

  private assertUnique(entries: Entry<unknown>[], name: string, where: string, what: string) {
    const existing = entries.find((entry) => entry.name === name);
    if (existing) {
      throw new Error(`${where}: there is already a ${what} named "${name}" (${existing.where}). Give one of them another { name }.`);
    }
  }

  /**
   * The SDK checks `scopes` only against a verified token, and lets a request without one through: scopes declared
   * on an HTTP endpoint without `auth` would protect nothing.
   */
  private assertScopesAreEnforced(
    entries: { where: string; options: object }[] = [
      ...this.tools,
      ...this.resources,
      ...this.resourceTemplates,
      ...this.prompts,
    ],
  ) {
    if (this.options.auth || this.endpoint.path === null) {
      return;
    }
    const scoped = entries.find((entry) => (entry.options as { scopes?: string[] }).scopes);
    if (scoped) {
      throw new Error(
        `${scoped.where} declares { scopes }, which are only checked against a verified access token. Configure the ` +
          "McpModule `auth` option, or set `path: false` if the application serves stdio only.",
      );
    }
  }
}

function assertKind(kind: McpRegistration['kind'], where: string) {
  if (!KINDS.includes(kind)) {
    throw new TypeError(`${where}: \`kind\` must be "tool", "resource", "resource-template" or "prompt". Got ${JSON.stringify(kind)}.`);
  }
}

/** What `@Resource()` and `@ResourceTemplate()` check of the methods they decorate. */
function assertLocation(metadata: McpPrimitiveMetadata, where: string) {
  if (metadata.kind === 'resource') {
    const { uri } = metadata.options;
    if (typeof uri !== 'string' || !URL.canParse(uri)) {
      throw new TypeError(`${where}: a resource needs { uri }: an absolute URI, such as "config://app". Got ${String(uri)}.`);
    }
  } else if (metadata.kind === 'resource-template') {
    const { uriTemplate } = metadata.options;
    if (!isUriTemplate(uriTemplate)) {
      throw new TypeError(
        `${where}: a resource template needs { uriTemplate }: an RFC 6570 URI template, such as "notes://{id}". Got ${String(uriTemplate)}.`,
      );
    }
  }
}
