/**
 * Test helpers for Package UIs.
 *
 * A Package UI test should exercise the UI, not a hand-built double of the Shell. These helpers
 * build the two things every such test needs — a client that answers, and a mount context — with
 * the same shapes the Shell uses.
 */

import Ajv from "ajv";

import {
  PACKAGE_REQUEST_ERROR_KIND,
  PACKAGE_UI_HOST_VERSION,
  TEAMARNESS_THEME_TOKENS,
  type PackageClient,
  type PackageMountContext,
  type PackageUiView,
  type PackageRequestError,
  type PackageSubscribeOptions,
  type PackageSubscription,
  type PackageValue,
} from "./index";

/** Builds a rejected request the way the Shell's frame client builds one. */
export function createPackageRequestError(
  input?: Partial<Omit<PackageRequestError, "kind" | "packageError">> & {
    packageError?: {
      code: string;
      retryable?: boolean;
      details?: { readonly [key: string]: PackageValue };
    } | null;
  },
): PackageRequestError {
  const packageError = input?.packageError ?? null;
  return Object.freeze({
    kind: PACKAGE_REQUEST_ERROR_KIND,
    version: input?.version ?? 2,
    namespace: input?.namespace ?? "teamarness.package-host",
    code: input?.code ?? "backend_error",
    stage: input?.stage ?? "backend",
    retryable: input?.retryable ?? false,
    recovery: input?.recovery ?? "none",
    diagnosticId: input?.diagnosticId ?? "test-diagnostic",
    packageError: packageError === null
      ? null
      : Object.freeze({
        code: packageError.code,
        retryable: packageError.retryable ?? false,
        details: Object.freeze({ ...packageError.details }),
      }),
  });
}

/** One request a UI made through the fake client. */
export type RecordedCall = Readonly<{ operation: string; payload: PackageValue }>;

/**
 * The parts of a Package's `ui-contract.json` the fake client checks scripted answers against.
 * Pass the imported file itself: `import contract from "../../ui-contract.json"`.
 */
export type PackageUiContractSchemas = Readonly<{
  $defs?: object;
  requests: { readonly [operation: string]: Readonly<{ response: object }> };
  subscriptions?: { readonly [operation: string]: Readonly<{ event: object }> };
}>;

export type FakePackageClient = Readonly<{
  client: PackageClient;
  /** Every request and subscription the UI made, in order. */
  calls: ReadonlyArray<RecordedCall>;
  /** Delivers one contract-valid event to every open subscription on `operation`. */
  emit(operation: string, event: PackageValue): Promise<void>;
  /**
   * Delivers an event without checking it against the contract, for a test that exercises how a
   * UI handles a malformed event. Every other event goes through `emit`.
   */
  emitDeliberatelyMalformed(operation: string, event: PackageValue): Promise<void>;
  /** Ends every open subscription on `operation`, with a Package error or normally. */
  terminate(operation: string, error: PackageRequestError | null): void;
}>;

type RequestHandler = (payload: PackageValue, signal?: AbortSignal) => PackageValue | Promise<PackageValue>;
type SubscriptionHandler = (payload: PackageValue) => void | Promise<void>;

type OpenSubscription = {
  readonly listener: (event: PackageValue) => void | Promise<void>;
  readonly options?: PackageSubscribeOptions;
  closed: boolean;
};

const deliberatelyMalformed = new WeakSet<RequestHandler>();

/**
 * Marks one request handler whose reply deliberately breaks the contract, so a test can exercise
 * how a UI handles a Backend the Host would refuse. The fake client returns that handler's reply
 * unchecked; every other reply must satisfy the operation's response schema.
 */
export function deliberatelyMalformedReply<H extends RequestHandler>(handler: H): H {
  deliberatelyMalformed.add(handler);
  return handler;
}

type Check = (value: unknown) => string | null;

/** Compiles each operation's schema once, with the contract's shared definitions in scope. */
function contractChecks(contract: PackageUiContractSchemas) {
  const ajv = new Ajv({ allErrors: true });
  const compiled = new Map<string, Check>();
  const compile = (key: string, schema: object): Check => {
    let check = compiled.get(key);
    if (check === undefined) {
      const validate = ajv.compile({ ...schema, $defs: contract.$defs ?? {} });
      check = (value) => (validate(value) ? null : (validate.errors ?? [])
        .map((error) => `${error.dataPath || "(root)"} ${error.message ?? "is invalid"} ${JSON.stringify(error.params)}`)
        .join("; "));
      compiled.set(key, check);
    }
    return check;
  };
  // Check what the Host would receive: the answer after it crosses the wire as JSON.
  const wire = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  return {
    response(operation: string, value: unknown): string | null {
      const entry = Object.hasOwn(contract.requests, operation) ? contract.requests[operation] : undefined;
      if (entry === undefined) return "the operation is not in the contract's requests";
      return compile(`request:${operation}`, entry.response)(wire(value));
    },
    event(operation: string, value: unknown): string | null {
      const subscriptions = contract.subscriptions ?? {};
      const entry = Object.hasOwn(subscriptions, operation) ? subscriptions[operation] : undefined;
      if (entry === undefined) return "the operation is not in the contract's subscriptions";
      return compile(`subscription:${operation}`, entry.event)(wire(value));
    },
  };
}

function contractViolation(message: string): Error {
  return Object.assign(new Error(message), { name: "PackageContractViolation" });
}

/**
 * A client that answers from scripted handlers and records what it was asked.
 *
 * Every scripted reply and emitted event is checked against the Package's `ui-contract.json`,
 * because the Host refuses anything else. A reply that fails rejects the UI's request the way the
 * Host does, with `ui_contract_violation`, and also throws a `PackageContractViolation` naming the
 * operation outside the UI's error handling, so the test fails even when the UI catches the
 * rejection. Use `deliberatelyMalformedReply` or `emitDeliberatelyMalformed` for a test whose
 * point is a malformed answer.
 *
 * An operation with no handler rejects the way the Host does when a UI names something the
 * contract does not describe.
 */
export function createFakePackageClient(handlers: {
  contract: PackageUiContractSchemas;
  requests?: { readonly [operation: string]: RequestHandler };
  subscriptions?: { readonly [operation: string]: SubscriptionHandler };
}): FakePackageClient {
  if (typeof handlers?.contract?.requests !== "object" || handlers.contract.requests === null) {
    throw new TypeError("createFakePackageClient needs the Package's ui-contract.json as `contract`");
  }
  const checks = contractChecks(handlers.contract);
  const calls: RecordedCall[] = [];
  const open = new Map<string, Set<OpenSubscription>>();

  const unhandled = (): PackageRequestError =>
    createPackageRequestError({ code: "ui_contract_violation", stage: "ui" });

  const deliver = async (operation: string, event: PackageValue) => {
    for (const entry of open.get(operation) ?? []) {
      if (entry.closed) continue;
      await entry.listener(event);
    }
  };

  const client: PackageClient = {
    async request(operation, payload, options) {
      calls.push(Object.freeze({ operation, payload }));
      const handler = handlers.requests?.[operation];
      if (handler === undefined) throw unhandled();
      if (options?.signal?.aborted === true) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      const reply = await handler(payload, options?.signal);
      if (!deliberatelyMalformed.has(handler)) {
        const problem = checks.response(operation, reply);
        if (problem !== null) {
          const violation = contractViolation(
            `Scripted reply to ${operation} does not satisfy its ui-contract.json response: ${problem}`,
          );
          queueMicrotask(() => {
            throw violation;
          });
          throw unhandled();
        }
      }
      return reply as never;
    },
    async subscribe(operation, payload, listener, options) {
      calls.push(Object.freeze({ operation, payload }));
      const handler = handlers.subscriptions?.[operation];
      if (handler === undefined) throw unhandled();
      await handler(payload);
      const entry: OpenSubscription = {
        listener: listener as (event: PackageValue) => void | Promise<void>,
        options,
        closed: false,
      };
      const entries = open.get(operation) ?? new Set<OpenSubscription>();
      entries.add(entry);
      open.set(operation, entries);
      const subscription: PackageSubscription = {
        close: async () => {
          entry.closed = true;
          entries.delete(entry);
          await Promise.resolve();
        },
      };
      return subscription;
    },
  };

  return Object.freeze({
    client,
    calls,
    async emit(operation, event) {
      const problem = checks.event(operation, event);
      if (problem !== null) {
        throw contractViolation(
          `Scripted ${operation} event does not satisfy its ui-contract.json event: ${problem}`,
        );
      }
      await deliver(operation, event);
    },
    emitDeliberatelyMalformed: deliver,
    terminate(operation, error) {
      for (const entry of open.get(operation) ?? []) {
        if (entry.closed) continue;
        entry.closed = true;
        entry.options?.onTerminated?.(error);
      }
      open.get(operation)?.clear();
    },
  });
}

/**
 * Synchronous checks against the Package's `ui-contract.json`, for a test that resolves its own
 * held replies and cannot afford the extra microtask `withContractValidation` adds. Each method
 * throws a `PackageContractViolation` naming the operation when the value fails its schema.
 */
export function createContractValidator(contract: PackageUiContractSchemas): Readonly<{
  reply(operation: string, value: unknown): void;
  event(operation: string, value: unknown): void;
}> {
  if (typeof contract?.requests !== "object" || contract.requests === null) {
    throw new TypeError("createContractValidator needs the Package's ui-contract.json as `contract`");
  }
  const checks = contractChecks(contract);
  return Object.freeze({
    reply(operation: string, value: unknown) {
      const problem = checks.response(operation, value);
      if (problem !== null) throw contractViolation(`Scripted reply to ${operation} does not satisfy its ui-contract.json response: ${problem}`);
    },
    event(operation: string, value: unknown) {
      const problem = checks.event(operation, value);
      if (problem !== null) throw contractViolation(`Scripted ${operation} event does not satisfy its ui-contract.json event: ${problem}`);
    },
  });
}

/**
 * Checks a hand-built test client's replies and events against the Package's `ui-contract.json`.
 *
 * Use this when a test needs its own `PackageClient` (for example, to hold replies open) rather
 * than `createFakePackageClient`. A reply that fails its response schema rejects the UI's request
 * with `ui_contract_violation` and throws a `PackageContractViolation` naming the operation outside
 * the UI's error handling, so the test fails. An event that fails its schema throws the same way
 * and is not delivered. Rejections from the wrapped client pass through unchanged.
 */
export function withContractValidation(client: PackageClient, contract: PackageUiContractSchemas): PackageClient {
  if (typeof contract?.requests !== "object" || contract.requests === null) {
    throw new TypeError("withContractValidation needs the Package's ui-contract.json as `contract`");
  }
  const checks = contractChecks(contract);
  const fail = (message: string): never => {
    const violation = contractViolation(message);
    queueMicrotask(() => {
      throw violation;
    });
    throw createPackageRequestError({ code: "ui_contract_violation", stage: "ui" });
  };
  return {
    async request<TResponse extends PackageValue = PackageValue>(
      operation: string,
      payload: PackageValue,
      options?: Readonly<{ signal?: AbortSignal }>,
    ): Promise<TResponse> {
      const reply = await client.request<TResponse>(operation, payload, options);
      const problem = checks.response(operation, reply);
      if (problem !== null) fail(`Scripted reply to ${operation} does not satisfy its ui-contract.json response: ${problem}`);
      return reply;
    },
    subscribe<TEvent extends PackageValue = PackageValue>(
      operation: string,
      payload: PackageValue,
      listener: (event: TEvent) => void | Promise<void>,
      options?: PackageSubscribeOptions,
    ) {
      return client.subscribe<TEvent>(operation, payload, (event) => {
        const problem = checks.event(operation, event);
        if (problem !== null) {
          const violation = contractViolation(`Scripted ${operation} event does not satisfy its ui-contract.json event: ${problem}`);
          queueMicrotask(() => {
            throw violation;
          });
          return;
        }
        return listener(event);
      }, options);
    },
  };
}

/** Builds the mount context a Package UI's `mount` is given. `view` defaults to `"main"`. */
export function createTestMountContext(input: {
  root: unknown;
  client: PackageClient;
  displayName?: string;
  view?: PackageUiView;
  navigation?: PackageMountContext["navigation"];
  tier?: PackageMountContext["package"]["tier"];
  links?: PackageMountContext["links"];
}): PackageMountContext {
  return Object.freeze({
    root: input.root as ShadowRoot,
    package: Object.freeze({
      identity: "dev.teamarness.test",
      version: "1.0.0",
      displayName: input.displayName ?? "Test Package",
      source: "bundled",
      tier: input.tier ?? "team",
      trust: "application_bundled",
      lifecycle: "active",
      processGeneration: "1",
    }),
    workspace: Object.freeze({ id: "workspace1", name: "Test Workspace" }),
    view: input.view ?? "main",
    uiHostVersion: PACKAGE_UI_HOST_VERSION,
    themeTokens: TEAMARNESS_THEME_TOKENS,
    client: input.client,
    ...(input.links ? { links: input.links } : {}),
    ...(input.navigation ? { navigation: Object.freeze({ openSettings: input.navigation.openSettings }) } : {}),
  });
}
