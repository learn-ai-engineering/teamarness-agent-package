import {
  adoptPackageStyles,
  createPanelLayout,
  createRememberedState,
  describePackageError,
  installPackageUiKit,
  isAbortError,
  isPackageRequestError,
  packageErrorCode,
  typedPackageClient,
  type PackageClient,
  type PackageMountContext,
  type PackageSubscription,
  type PanelLayoutState,
  type PackageUiView,
  type PackageUnmount,
} from "@teamarness/package-ui-sdk";
import type { Activity, AgentContract, Candidate, Chat, PackageView, Settings, Status, ViewState } from "./contract.generated";
import { renderMarkdown } from "./markdown";

export type { Activity, Candidate, Chat, PackageView, Settings, Status };

// ─── State ───────────────────────────────────────────────────────────────────

export type AgentUiState = Readonly<{
  status: Status | null;
  settings: Settings | null;
  hasKey: boolean;
  candidates: readonly Candidate[];
  busy: boolean;
  error: string | undefined;
  notice: string | undefined;
  chat: Chat | null;
  /** A chat request is on its way; the turn itself is `chat.pending`. */
  chatBusy: boolean;
  chatError: string | undefined;
  /** Agent-facing contracts; `null` until the first read answers. */
  packages: readonly PackageView[] | null;
  /** A Packages read or change is on its way. */
  packagesBusy: boolean;
  packagesError: string | undefined;
  /** The change on its way, shown on its switch until the Backend answers. */
  pendingPackage: PendingPackage | undefined;
  /** The remembered chat draft, as last restored by the controller; the Member's typing is not here. */
  draft: string;
  /** Changes whenever the controller replaces `draft`; the view then shows it in the composer. */
  draftVersion: number;
  /**
   * The main view's panel layout: the remembered one, or the Member's latest change. `null` until
   * a remembered layout arrives; the view then shows its defaults.
   */
  layout: PanelLayoutState | null;
}>;

/**
 * How long a chat draft waits for more typing before it is saved. The Frame has no unmount hook
 * to save on, so each change is saved soon after it settles.
 */
export const DRAFT_SAVE_DELAY_MS = 150;

/**
 * The largest remembered view state, as compact UTF-8 JSON. At most 16 panels fit well within it;
 * the Backend checks the same panel bounds.
 */
export const MAX_VIEW_STATE_BYTES = 4 * 1024;

export type PendingPackage = Readonly<{ contract: string; enabled: boolean }>;

export type AgentController = Readonly<{
  /** Loads what the controller's view shows and starts only that view's subscriptions. */
  start(): Promise<void>;
  saveSettings(settings: Settings): Promise<void>;
  setKey(apiKey: string): Promise<void>;
  clearKey(): Promise<void>;
  refreshCandidates(): Promise<void>;
  bind(principalId: string): Promise<void>;
  unbind(): Promise<void>;
  /** Resolves `true` when the Backend accepted the message. */
  sendChat(content: string): Promise<boolean>;
  /** Records the Member's chat draft, saved in the Backend's memory soon after it settles. */
  editDraft(text: string): void;
  /** Empties the chat draft at once, as after its message was sent. */
  clearDraft(): void;
  /** Records a panel layout the Member changed; it is remembered once changes pause. */
  setLayout(layout: PanelLayoutState): void;
  clearChat(): Promise<void>;
  /** Enables or disables one agent-facing contract and shows the stored state it returns. */
  setPackage(contract: string, enabled: boolean): Promise<void>;
  refreshPackages(): Promise<void>;
  dispose(): void;
}>;

/** One display sentence per status state. Never includes error details. */
export function describeStatus(status: Status | null): string {
  if (status === null) return "Loading...";
  switch (status.state) {
    case "unconfigured":
      return "Not configured: add the endpoint, model and API key.";
    case "no_agent":
      return "No Agent: choose one of your Agents below.";
    case "ready":
      return status.agent?.name
        ? `Ready: ${status.agent.name}.`
        : "Ready: the Agent is configured.";
    case "replying":
      return "Replying...";
    case "error":
      return `Error: ${status.lastError?.code ?? "unknown"}`;
  }
}

/** One display sentence per chat failure code; unknown codes are shown as they are. */
export function describeChatError(code: string): string {
  switch (code) {
    case "agent.not_configured":
      return "Add the endpoint, model and API key in the Agent's Configuration on its Package page first.";
    case "agent.chat_busy":
      return "Wait for the current reply before sending another message.";
    case "agent.invalid_message":
      return "Messages cannot be empty or contain control characters.";
    case "agent.chat_interrupted":
      return "The reply was interrupted. Send the message again.";
    case "agent.endpoint_unreachable":
      return "The endpoint could not be reached. Try again.";
    case "agent.endpoint_timed_out":
      return "The model took longer than 5 minutes to answer. Try again, or ask for something smaller.";
    case "agent.endpoint_rejected":
      return "The endpoint rejected the request. Check the endpoint, model and API key.";
    case "agent.model_error":
      return "The model did not return a usable reply.";
    case "agent.turn_limit_exceeded":
      return "The reply needed more steps or time than one turn allows. Ask for something smaller.";
    default:
      return code;
  }
}

/** A package alias as a name: `exhibits` → `Exhibits`, `field-notes` → `Field Notes`. */
function packageName(alias: string): string {
  return alias
    .split(/[-_]/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * One line naming the Package operations an answer used, grouped by package in first-use order:
 * `Used Exhibits: runtime.guide, exhibit.list; Agent: skill_read`. A failed call shows its code.
 */
export function describeActivity(activity: readonly Activity[]): string {
  const groups = new Map<string, string[]>();
  for (const call of activity) {
    const label = call.ok ? call.port : `${call.port} (failed: ${call.code ?? "unknown"})`;
    const calls = groups.get(call.package) ?? [];
    if (!calls.includes(label)) calls.push(label);
    groups.set(call.package, calls);
  }
  return `Used ${Array.from(groups, ([name, calls]) => `${packageName(name)}: ${calls.join(", ")}`).join("; ")}`;
}

/** The Package's own code, or the Teamarness description, as one display sentence. */
function describeFailure(error: unknown): string {
  if (packageErrorCode(error) === "agent.binding_busy") {
    return "A command or binding change is still pending. Wait for it to settle, then choose the binding again.";
  }
  if (packageErrorCode(error) === "agent.binding_uncertain") {
    return "An earlier command or binding change has an unknown outcome. Binding changes are blocked. Do not replay it; keep this identity and seek Host recovery assistance. Restart safety has not been qualified.";
  }
  if (packageErrorCode(error) === "agent.invalid_settings" && isPackageRequestError(error)) {
    const field = error.packageError?.details["field"];
    return typeof field === "string" ? `Check the ${field} field.` : "Check the settings.";
  }
  return describePackageError(error);
}

// ─── Controller ──────────────────────────────────────────────────────────────

/**
 * The state behind one mount. The `settings` view shows configuration: settings, key, binding,
 * status and Packages. The `main` view shows the chat, with the status, the model and the Package
 * switches in its right panel, and remembers that panel's layout.
 */
export function createAgentController(
  client: PackageClient,
  present: (state: AgentUiState) => void,
  view: PackageUiView,
): AgentController {
  const typed = typedPackageClient<AgentContract>(client);
  let disposed = false;
  let subscription: PackageSubscription | null = null;
  let chatSubscription: PackageSubscription | null = null;
  let state: AgentUiState = {
    status: null,
    settings: null,
    hasKey: false,
    candidates: [],
    busy: false,
    error: undefined,
    notice: undefined,
    chat: null,
    chatBusy: false,
    chatError: undefined,
    packages: null,
    packagesBusy: false,
    packagesError: undefined,
    pendingPackage: undefined,
    draft: "",
    draftVersion: 0,
    layout: null,
  };

  const update = (changes: Partial<AgentUiState>): void => {
    if (disposed) return;
    state = { ...state, ...changes };
    present(state);
  };

  const fail = (error: unknown): void => {
    if (isAbortError(error)) return;
    update({ error: describeFailure(error), notice: undefined, busy: false });
  };

  const run = async (work: () => Promise<Partial<AgentUiState>>): Promise<void> => {
    if (disposed) return;
    update({ busy: true, error: undefined, notice: undefined });
    try {
      const changes = await work();
      update({ ...changes, busy: false });
    } catch (error) {
      fail(error);
    }
  };

  // A request's answer and a change event can arrive in either order, so keep the newer view.
  // Revisions only rise for one Backend activation, and a new one remounts this UI.
  const newerChat = (next: Chat): Chat =>
    state.chat !== null && state.chat.revision > next.revision ? state.chat : next;

  const chatRequest = async (work: () => Promise<Chat>): Promise<boolean> => {
    if (disposed) return false;
    update({ chatBusy: true, chatError: undefined });
    try {
      const chat = await work();
      update({ chat: newerChat(chat), chatBusy: false });
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      const code = packageErrorCode(error);
      update({ chatBusy: false, chatError: code ? describeChatError(code) : describePackageError(error) });
      return false;
    }
  };

  let packagesRequestVersion = 0;
  const packagesRequest = async (
    work: () => Promise<readonly PackageView[]>,
    pendingPackage?: PendingPackage,
  ): Promise<void> => {
    if (disposed) return;
    const version = ++packagesRequestVersion;
    update({ packagesBusy: true, packagesError: undefined, pendingPackage });
    try {
      const packages = await work();
      if (version !== packagesRequestVersion || disposed) return;
      update({ packages, packagesBusy: false, pendingPackage: undefined });
    } catch (error) {
      if (isAbortError(error) || version !== packagesRequestVersion || disposed) return;
      update({ packagesBusy: false, packagesError: describePackageError(error), pendingPackage: undefined });
    }
  };

  // The chat draft. `draftText` is the Member's latest text; `savedDraft` is the text last saved
  // or read, `undefined` when unknown, so identical saves are skipped.
  let draftText = "";
  let savedDraft: string | undefined;
  let draftEdits = 0;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;

  const saveDraft = (text: string): void => {
    if (savedDraft === text) return;
    savedDraft = text;
    // Remembering is a convenience: a refused save changes nothing the Member can see.
    Promise.resolve()
      .then(() => typed.request("agent.chat.draft.set", { text }))
      .catch(() => {
        if (savedDraft === text) savedDraft = undefined;
      });
  };

  const flushDraft = (): void => {
    if (draftTimer !== undefined) clearTimeout(draftTimer);
    draftTimer = undefined;
    saveDraft(draftText);
  };

  const loadDraft = async (): Promise<void> => {
    const edits = draftEdits;
    let text = "";
    try {
      const response = await typed.request("agent.chat.draft.get", {});
      if (typeof response?.text === "string") text = response.text;
    } catch {
      // A draft that cannot be read is treated as none.
    }
    // A read that lands after the Member typed never overwrites the typing.
    if (disposed || draftEdits !== edits) return;
    savedDraft = text;
    draftText = text;
    update({ draft: text, draftVersion: state.draftVersion + 1 });
  };

  // The panel layout, remembered in the Backend's memory like the draft. Once the Member changes
  // the layout, a remembered one that arrives later never replaces it.
  const memory = createRememberedState<ViewState>({
    load: () => typed.request("agent.view.get", {}),
    save: (view) => typed.request("agent.view.set", view),
    maxBytes: MAX_VIEW_STATE_BYTES,
  });
  let layoutChanged = false;

  const loadLayout = async (): Promise<void> => {
    const view = await memory.load();
    if (disposed || layoutChanged || view?.layout === undefined) return;
    update({ layout: view.layout });
  };

  // The main view's right panel names the model; its failure leaves only that line unknown.
  const loadModelSummary = async (): Promise<void> => {
    try {
      const view = await typed.request("agent.settings.get", {});
      update({ settings: view.settings, hasKey: view.hasKey });
    } catch {
      // The status line and the chat still say what is missing.
    }
  };

  const loadCandidates = async (): Promise<readonly Candidate[]> =>
    (await typed.request("agent.binding.candidates", {})).agents;

  return Object.freeze({
    async start(): Promise<void> {
      if (view !== "settings") {
        const draftLoad = loadDraft();
        const layoutLoad = loadLayout();
        // Chat follows the status too, so saving the configuration elsewhere enables it.
        await run(async () => {
          const status = await typed.request("agent.status.get", {});
          const chat = await typed.request("agent.chat.get", {});
          subscription = await typed.subscribe("agent.status.changes", {}, (event) => {
            update({ status: event });
          });
          chatSubscription = await typed.subscribe("agent.chat.changes", {}, (event) => {
            update({ chat: newerChat(event) });
          });
          return { status, chat: newerChat(chat) };
        });
        // The right panel's model summary and Packages load side by side; each failure stays
        // in its own section, so a slow one never holds up the other or the chat.
        await Promise.all([
          loadModelSummary(),
          packagesRequest(async () => (await typed.request("agent.packages.get", {})).packages),
          draftLoad,
          layoutLoad,
        ]);
        return;
      }
      await run(async () => {
        const settings = await typed.request("agent.settings.get", {});
        const status = await typed.request("agent.status.get", {});
        const candidates = await loadCandidates();
        subscription = await typed.subscribe("agent.status.changes", {}, (event) => {
          update({ status: event });
        });
        return { settings: settings.settings, hasKey: settings.hasKey, status, candidates };
      });
      // A Packages failure stays in its own section; the rest of the page still works.
      await packagesRequest(async () => (await typed.request("agent.packages.get", {})).packages);
    },

    async saveSettings(settings: Settings): Promise<void> {
      await run(async () => {
        const saved = await typed.request("agent.settings.set", { settings });
        return { settings: saved.settings, hasKey: saved.hasKey, notice: "Settings saved." };
      });
    },

    async setKey(apiKey: string): Promise<void> {
      await run(async () => {
        const key = await typed.request("agent.key.set", { apiKey });
        return { hasKey: key.hasKey, notice: "API key stored." };
      });
    },

    async clearKey(): Promise<void> {
      await run(async () => {
        const key = await typed.request("agent.key.clear", {});
        return { hasKey: key.hasKey, notice: "API key cleared." };
      });
    },

    async refreshCandidates(): Promise<void> {
      await run(async () => ({ candidates: await loadCandidates() }));
    },

    async bind(principalId: string): Promise<void> {
      await run(async () => {
        await typed.request("agent.binding.set", { principalId });
        const status = await typed.request("agent.status.get", {});
        return { status, candidates: await loadCandidates() };
      });
      await packagesRequest(async () => (await typed.request("agent.packages.get", {})).packages);
    },

    async unbind(): Promise<void> {
      await run(async () => {
        await typed.request("agent.binding.clear", {});
        const status = await typed.request("agent.status.get", {});
        return { status, candidates: await loadCandidates() };
      });
      await packagesRequest(async () => (await typed.request("agent.packages.get", {})).packages);
    },

    async sendChat(content: string): Promise<boolean> {
      return chatRequest(() => typed.request("agent.chat.send", { content }));
    },

    editDraft(text: string): void {
      draftText = text;
      ++draftEdits;
      if (disposed) return;
      if (draftTimer !== undefined) clearTimeout(draftTimer);
      draftTimer = setTimeout(flushDraft, DRAFT_SAVE_DELAY_MS);
    },

    clearDraft(): void {
      draftText = "";
      ++draftEdits;
      if (disposed) return;
      flushDraft();
    },

    setLayout(layout: PanelLayoutState): void {
      if (disposed) return;
      layoutChanged = true;
      state = { ...state, layout };
      memory.update({ layout });
    },

    async clearChat(): Promise<void> {
      await chatRequest(() => typed.request("agent.chat.clear", {}));
    },

    async refreshPackages(): Promise<void> {
      await packagesRequest(async () => (await typed.request("agent.packages.get", {})).packages);
    },

    async setPackage(contract: string, enabled: boolean): Promise<void> {
      await packagesRequest(
        async () => {
          const observed = state.packages?.find((entry) => entry.contract === contract);
          if (enabled) {
            if (!observed) throw new Error("Refresh Packages before enabling this contract.");
            return (await typed.request("agent.packages.set", { contract, enabled: true, major: observed.major })).packages;
          }
          return (await typed.request("agent.packages.set", { contract, enabled: false })).packages;
        },
        { contract, enabled },
      );
    },

    dispose(): void {
      if (draftTimer !== undefined && !disposed) flushDraft();
      // Saves a pending layout at once; nothing waits for it.
      void memory.close();
      disposed = true;
      for (const open of [subscription, chatSubscription]) {
        if (open) void open.close().catch(() => undefined);
      }
      subscription = null;
      chatSubscription = null;
    },
  });
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const AGENT_CSS = `
  :host { color: var(--teamarness-color-text); font-family: var(--teamarness-font-body); }
  .agent-page { width: max(75%, min(100%, 40rem)); margin-inline: auto; }
  .agent-page > * + * { margin-top: 1.5rem; }
  /* The Shell sizes the settings frame to its About column, so the view fills it unpadded. */
  .agent-page[data-view="settings"] { width: 100%; padding: 0 0 clamp(1.25rem, 4vw, 3rem); }
  .agent-settings { display: grid; }
  .agent-group { display: grid; grid-template-columns: minmax(10rem, 1fr) minmax(0, 2.2fr); gap: 1rem 3rem; padding-block: 2rem; border-top: 1px solid var(--teamarness-color-border); }
  .agent-group:first-child { border-top: 0; padding-top: .5rem; }
  .agent-group-title { margin: 0 0 .35rem; font-size: 1rem; font-weight: 600; }
  .agent-group-intro p { margin: 0; }
  .agent-group-body { min-width: 0; max-width: 40rem; display: flex; flex-direction: column; gap: 1.1rem; }
  .agent-group-body > p { margin: 0; }
  .agent-group-body > button { align-self: flex-start; }
  @media (max-width: 52rem) { .agent-group { grid-template-columns: 1fr; gap: .75rem; } }
  .row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: center; }
  textarea.teamarness-input { min-height: 6rem; resize: vertical; }
  .agent-picker { position: relative; display: block; }
  .agent-picker-control { appearance: none; -webkit-appearance: none; min-height: 2.65rem; padding-right: 2.5rem; cursor: pointer; }
  .agent-picker::after { content: ''; position: absolute; pointer-events: none; right: 1rem; top: 50%; width: .4rem; height: .4rem; border-right: 2px solid var(--teamarness-color-text-muted); border-bottom: 2px solid var(--teamarness-color-text-muted); transform: translateY(-75%) rotate(45deg); }
  .status { font-weight: 600; display: flex; align-items: center; gap: .55rem; }
  .status::before { content: ''; flex: none; width: .55rem; height: .55rem; border-radius: 50%; background: var(--teamarness-color-text-muted); }
  .status[data-state="error"] { color: var(--teamarness-color-danger, #b42318); }
  .status[data-state="error"]::before { background: var(--teamarness-color-danger, #b42318); }
  .status[data-state="ready"] { color: var(--teamarness-color-accent); }
  .status[data-state="ready"]::before, .status[data-state="replying"]::before { background: var(--teamarness-color-accent); }
  .message { min-height: 1.2em; margin: 0; }
  .message:empty { min-height: 0; }
  .message[data-kind="error"] { color: var(--teamarness-color-danger, #b42318); }
  .message[data-kind="notice"] { color: var(--teamarness-color-text-muted); }
  button:disabled { opacity: .5; cursor: default; }
  /* The chat fills the frame beside its right panel; only the transcript and the panel body scroll. */
  .agent-page[data-view="main"] { width: 100%; height: 100vh; padding: 0; display: flex; flex-direction: column; }
  .agent-page[data-view="main"] > * + * { margin-top: 0; }
  /* The Package page header, copied from Conversations: the title in one row with a separator below. */
  .agent-page[data-view="main"] > .teamarness-page-header { display: flex; flex: none; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .35rem 1rem; border-bottom: 1px solid var(--teamarness-color-border); padding: .85rem 1.4rem; }
  .agent-page[data-view="main"] > .teamarness-page-header > .teamarness-page-title { margin: 0; font-size: 1.4rem; }
  .agent-layout { flex: 1; min-height: 0; display: flex; }
  .agent-layout .teamarness-panels__main { display: flex; overflow: hidden; }
  .agent-main { flex: 1; min-width: 0; min-height: 0; display: flex; }
  /* :not([hidden]) keeps the kit's collapse: a display rule of equal specificity adopted later would
     show the hidden body in the collapsed strip and push the strip's title to the bottom. */
  .agent-layout .teamarness-panel-side__body:not([hidden]) { display: flex; flex-direction: column; overflow: auto; }
  .agent-side { display: flex; flex-direction: column; }
  .agent-side .agent-group { grid-template-columns: minmax(0, 1fr); gap: .6rem; padding: 1rem .9rem; }
  .agent-side .agent-group:first-child { padding-top: .75rem; }
  .agent-side .agent-group-body { gap: .75rem; }
  .agent-side .agent-group-body > p { overflow-wrap: anywhere; }
  .agent-side .package-row { gap: .6rem; }
  /* The Message label's information control, copied from the Conversations Agent attribution. */
  .chat-label-row { display: flex; align-items: center; gap: .25rem; }
  .chat-hint { position: relative; display: inline-flex; flex: none; }
  .chat-hint-info { display: inline-flex; align-items: center; justify-content: center; width: 1.5rem; height: 1.5rem; padding: .2rem; border: 0; border-radius: 50%; background: transparent; color: var(--teamarness-color-text-muted); cursor: help; }
  .chat-hint-info:hover, .chat-hint-info:focus-visible { color: var(--teamarness-color-text); }
  .chat-hint-info svg { width: 1rem; height: 1rem; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; }
  .chat-hint-tooltip { position: absolute; z-index: 3; bottom: 100%; left: 0; width: max-content; max-width: 18rem; padding: .45rem .65rem; border: 1px solid var(--teamarness-color-border); border-radius: var(--teamarness-radius-control); background: var(--teamarness-color-panel); color: var(--teamarness-color-text); box-shadow: 0 .2rem .6rem #0002; font-size: .78rem; font-weight: 400; line-height: 1.4; overflow-wrap: anywhere; }
  .chat-hint-tooltip[hidden] { display: none; }
  /* The chat body is centred at about 72% of the main view, never narrower than a usable column;
     below the kit's overlay width (760px) it takes the whole main view. */
  .agent-chat { flex: none; min-height: 0; display: flex; flex-direction: column; gap: 1rem; width: 72%; min-width: min(100%, 34rem); margin-inline: auto; padding: 1.25rem 1rem clamp(1rem, 3vw, 1.75rem); }
  @media (max-width: 759px) { .agent-chat { width: 100%; } }
  .chat-log { list-style: none; margin: 0; padding: 0 .25rem 0 0; flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 1.25rem; }
  .chat-log:empty { display: none; }
  .chat-form { margin-top: auto; }
  .chat-entry { max-width: 100%; }
  .chat-entry[data-role="user"] { align-self: flex-end; max-width: 75%; padding: .6rem .85rem; border-radius: var(--teamarness-radius-panel); background: var(--teamarness-color-panel); }
  .chat-entry[data-role="assistant"] { align-self: stretch; }
  .chat-author { display: block; font-size: .8em; font-weight: 600; color: var(--teamarness-color-text-muted); margin-bottom: .2rem; }
  .chat-content { margin: 0; overflow-wrap: anywhere; }
  .chat-content > :first-child { margin-top: 0; }
  .chat-content > :last-child { margin-bottom: 0; }
  /* Copied from the Conversations Package's Message Markdown styles. */
  .message-markdown { line-height: 1.55; overflow-wrap: anywhere; }
  .message-markdown p { margin: .15rem 0 .4rem; }
  .message-markdown pre { max-width: 100%; overflow: auto; padding: .6rem; background: var(--teamarness-color-panel); }
  .message-markdown code { font-family: ui-monospace, monospace; }
  .message-markdown a { color: var(--teamarness-color-accent); }
  .message-markdown table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: .3rem 0 .5rem; }
  .message-markdown th, .message-markdown td { border: 1px solid var(--teamarness-color-border); padding: .25rem .5rem; text-align: left; vertical-align: top; }
  .message-markdown th { background: var(--teamarness-color-panel); font-weight: 600; }
  .chat-activity { margin: .35rem 0 0; font-size: .8em; color: var(--teamarness-color-text-muted); overflow-wrap: anywhere; }
  .chat-empty { color: var(--teamarness-color-text-muted); }
  textarea.chat-input { min-height: 4.5rem; }
  .package-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
  .package-list:empty { display: none; }
  .package-row { display: flex; gap: 1rem; align-items: flex-start; justify-content: space-between; padding-block: .85rem; border-top: 1px solid var(--teamarness-color-border); }
  .package-row:first-child { border-top: 0; padding-top: 0; }
  .package-text { min-width: 0; display: flex; flex-direction: column; gap: .2rem; }
  .package-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: .5rem; }
  .package-name { font-weight: 600; }
  .package-unavailable { font-size: .8em; font-weight: 600; color: var(--teamarness-color-text-muted); }
  .package-description { margin: 0; color: var(--teamarness-color-text-muted); overflow-wrap: anywhere; }
  .package-switch { appearance: none; -webkit-appearance: none; flex: none; position: relative; width: 2.5rem; height: 1.4rem; margin: .1rem 0 0; border-radius: 999px; background: var(--teamarness-color-border); cursor: pointer; transition: background .15s; }
  .package-switch::before { content: ''; position: absolute; top: .2rem; left: .2rem; width: 1rem; height: 1rem; border-radius: 50%; background: var(--teamarness-color-background); transition: transform .15s; }
  .package-switch:checked { background: var(--teamarness-color-accent); }
  .package-switch:checked::before { transform: translateX(1.1rem); }
  .package-switch:focus-visible { outline: 2px solid var(--teamarness-color-focus); outline-offset: 2px; }
  .package-switch:disabled { opacity: .5; cursor: default; }
  .packages-empty { margin: 0; color: var(--teamarness-color-text-muted); }
`;

// ─── Mount ───────────────────────────────────────────────────────────────────

function button(text: string, action: string, variant: "primary" | "secondary"): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = `teamarness-control teamarness-control--${variant}`;
  element.dataset.action = action;
  element.textContent = text;
  return element;
}

function field(labelText: string, control: HTMLElement, help?: string): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "teamarness-field";
  const caption = document.createElement("span");
  caption.textContent = labelText;
  label.append(caption, control);
  if (help) {
    const hint = document.createElement("span");
    hint.className = "teamarness-help";
    hint.textContent = help;
    label.append(hint);
  }
  return label;
}

/** Gives each mount's hinted fields distinct ids. */
let hintSequence = 0;

/**
 * A field whose hint is behind an information control beside its label rather than under the
 * control. The hint stays the control's accessible description. The control sits outside the
 * `<label>`, which would otherwise label the button. Hover, focus and click show the hint and Escape
 * dismisses it, as in the Conversations Agent attribution this copies.
 */
function hintedField(labelText: string, control: HTMLInputElement | HTMLTextAreaElement, infoLabel: string, hintText: string): HTMLElement {
  const id = `agent-hint-${++hintSequence}`;
  const field = document.createElement("div");
  field.className = "teamarness-field";
  const labelRow = document.createElement("div");
  labelRow.className = "chat-label-row";
  const label = document.createElement("label");
  label.htmlFor = `${id}-control`;
  label.textContent = labelText;
  control.id = `${id}-control`;
  const wrapper = document.createElement("span");
  wrapper.className = "chat-hint";
  const info = document.createElement("button");
  info.type = "button";
  info.className = "chat-hint-info";
  info.setAttribute("aria-label", infoLabel);
  info.setAttribute("aria-describedby", `${id}-tooltip`);
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  const circle = document.createElementNS(icon.namespaceURI, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "9");
  const detail = document.createElementNS(icon.namespaceURI, "path");
  detail.setAttribute("d", "M12 11v6m0-10h.01");
  icon.append(circle, detail);
  info.append(icon);
  const tooltip = document.createElement("span");
  tooltip.id = `${id}-tooltip`;
  tooltip.className = "chat-hint-tooltip";
  tooltip.setAttribute("role", "tooltip");
  tooltip.textContent = hintText;
  tooltip.hidden = true;
  control.setAttribute("aria-describedby", tooltip.id);
  let hovered = false;
  let focused = false;
  let dismissed = false;
  const update = (): void => { tooltip.hidden = dismissed || !(hovered || focused); };
  wrapper.addEventListener("mouseenter", () => { hovered = true; dismissed = false; update(); });
  wrapper.addEventListener("mouseleave", () => { hovered = false; update(); });
  info.addEventListener("focus", () => { focused = true; dismissed = false; update(); });
  info.addEventListener("blur", () => { focused = false; update(); });
  info.addEventListener("click", () => { dismissed = false; tooltip.hidden = false; });
  info.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { dismissed = true; update(); event.stopPropagation(); }
  });
  wrapper.append(info, tooltip);
  labelRow.append(label, wrapper);
  field.append(labelRow, control);
  return field;
}

/** A configuration section: heading and description beside its controls, ruled from the next. */
function group(titleText: string, description: string | null, ...body: HTMLElement[]): HTMLElement {
  const section = document.createElement("section");
  section.className = "agent-group";
  const intro = document.createElement("div");
  intro.className = "agent-group-intro";
  const heading = document.createElement("h2");
  heading.className = "agent-group-title";
  heading.textContent = titleText;
  intro.append(heading);
  if (description) {
    const help = document.createElement("p");
    help.className = "teamarness-help";
    help.textContent = description;
    intro.append(help);
  }
  const content = document.createElement("div");
  content.className = "agent-group-body";
  content.append(...body);
  section.append(intro, content);
  return section;
}

function input(name: string, type: string, placeholder?: string): HTMLInputElement {
  const element = document.createElement("input");
  element.className = "teamarness-input";
  element.name = name;
  element.type = type;
  if (placeholder) element.placeholder = placeholder;
  if (type === "password") {
    element.autocomplete = "off";
    element.spellcheck = false;
  }
  return element;
}

/** One view's content: its element, how it presents state, and its control listeners. */
type AgentView = Readonly<{
  element: HTMLElement;
  render(state: AgentUiState): void;
  /** Adds the view's listeners and returns their removal. */
  listen(controller: AgentController): () => void;
  /** Releases what the view holds beyond its listeners, such as its panel layout. */
  dispose?(): void;
}>;

export async function mount(context: PackageMountContext): Promise<PackageUnmount> {
  const cleanupKit = installPackageUiKit(context.root);
  let cleanupStyles: () => void;
  try {
    cleanupStyles = adoptPackageStyles(context.root, AGENT_CSS);
  } catch (error) {
    cleanupKit();
    throw error;
  }

  const page = document.createElement("article");
  page.className = "teamarness-page agent-page";
  // The chat fills the pane so only its transcript scrolls; configuration scrolls as a page.
  page.dataset.view = context.view;
  const view = context.view === "settings" ? configurationView(context) : chatView(context);
  // The Package page already names the Package above its tabs, so the settings view starts
  // with its first section, laid out like the page's About tab.
  if (context.view === "main") page.append(pageHeader(context));
  page.append(view.element);
  context.root.append(page);

  const controller = createAgentController(context.client, view.render, context.view);
  const stopListening = view.listen(controller);

  await controller.start();

  let unmounted = false;
  return () => {
    if (unmounted) return;
    unmounted = true;
    controller.dispose();
    stopListening();
    view.dispose?.();
    page.remove();
    cleanupStyles();
    cleanupKit();
  };
}

function pageHeader(context: PackageMountContext): HTMLElement {
  const header = document.createElement("header");
  header.className = "teamarness-page-header";
  const title = document.createElement("h1");
  title.className = "teamarness-page-title";
  title.textContent = context.package.displayName;
  header.append(title);
  return header;
}

/** The status line and the latest notice or error: what the Agent is doing in this Workspace. */
function statusGroup(): Readonly<{ section: HTMLElement; render(state: AgentUiState): void }> {
  const statusLine = document.createElement("p");
  statusLine.className = "status";
  statusLine.dataset.role = "status";
  statusLine.setAttribute("role", "status");
  const message = document.createElement("p");
  message.className = "message";
  message.dataset.role = "message";
  message.setAttribute("role", "status");
  const section = group("Status", "What the Agent is doing in this Workspace.", statusLine, message);
  const render = (state: AgentUiState): void => {
    statusLine.textContent = describeStatus(state.status);
    statusLine.dataset.state = state.status?.state ?? "loading";
    if (state.error) {
      message.textContent = state.error;
      message.dataset.kind = "error";
    } else if (state.notice) {
      message.textContent = state.notice;
      message.dataset.kind = "notice";
    } else {
      message.textContent = "";
      delete message.dataset.kind;
    }
  };
  return { section, render };
}

/** The agent-facing Package switches, shown in the configuration and in the chat's right panel. */
function packagesGroup(context: PackageMountContext): Omit<AgentView, "element"> & { section: HTMLElement } {
  const packageList = document.createElement("ul");
  packageList.className = "package-list";
  packageList.dataset.role = "packages";
  packageList.setAttribute("aria-label", "Packages");
  const packagesEmpty = document.createElement("p");
  packagesEmpty.className = "packages-empty";
  packagesEmpty.dataset.role = "packages-empty";
  packagesEmpty.textContent = "No packages offer agent guidance yet.";
  const packagesMessage = document.createElement("p");
  packagesMessage.className = "message";
  packagesMessage.dataset.role = "packages-message";
  packagesMessage.setAttribute("role", "status");
  const refreshPackagesButton = button("Refresh Packages", "refresh-packages", "secondary");
  const section = group("Packages",
    "The Host controls access. Explicitly enable Conversations for Channel replies. Refresh to see changed offers.",
    packageList, refreshPackagesButton, packagesMessage);

  let renderedPackages = "";
  const render = (state: AgentUiState): void => {
    const packages = state.packages ?? [];
    const key = JSON.stringify(packages);
    if (key !== renderedPackages) {
      renderedPackages = key;
      // Keep keyboard focus on the same switch across a re-render.
      const focused = (context.root.activeElement as HTMLElement | null)?.dataset?.contract;
      packageList.replaceChildren(...packages.map((entry) => {
        const row = document.createElement("li");
        row.className = "package-row";
        row.dataset.role = "package";
        const text = document.createElement("div");
        text.className = "package-text";
        const heading = document.createElement("div");
        heading.className = "package-heading";
        const name = document.createElement("span");
        name.className = "package-name";
        name.textContent = entry.name;
        heading.append(name);
        const version = document.createElement("span");
        version.dataset.role = "package-version";
        version.textContent = entry.enabledMajor === null
          ? `Offered major ${entry.major}`
          : `Enabled major ${entry.enabledMajor}; offered major ${entry.major}`;
        heading.append(version);
        if (!entry.available) {
          const marker = document.createElement("span");
          marker.className = "package-unavailable";
          marker.dataset.role = "package-unavailable";
          marker.textContent = "Unavailable";
          heading.append(marker);
        }
        const description = document.createElement("p");
        description.className = "package-description";
        description.textContent = entry.description;
        text.append(heading, description);
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.className = "package-switch";
        toggle.setAttribute("role", "switch");
        toggle.setAttribute("aria-label", entry.name);
        toggle.dataset.contract = entry.contract;
        toggle.checked = entry.enabled;
        row.append(text, toggle);
        return row;
      }));
      if (focused) {
        Array.from(packageList.querySelectorAll<HTMLElement>(".package-switch"))
          .find((toggle) => toggle.dataset.contract === focused)?.focus();
      }
    }
    // A change on its way shows what was asked for; otherwise every render shows the stored
    // state, so a refused change does not leave the switch flipped.
    const pending = state.pendingPackage;
    for (const toggle of packageList.querySelectorAll<HTMLInputElement>(".package-switch")) {
      const contract = toggle.dataset.contract;
      toggle.checked = pending !== undefined && pending.contract === contract
        ? pending.enabled
        : packages.some((entry) => entry.contract === contract && entry.enabled);
      toggle.disabled = state.packagesBusy;
    }
    packagesEmpty.remove();
    if (state.packages !== null && packages.length === 0) packageList.before(packagesEmpty);
    refreshPackagesButton.disabled = state.packagesBusy;
    packagesMessage.textContent = state.packagesError ?? "";
    if (state.packagesError) packagesMessage.dataset.kind = "error";
    else delete packagesMessage.dataset.kind;
  };

  const listen = (controller: AgentController): (() => void) => {
    const onRefreshPackages = (): void => { void controller.refreshPackages(); };
    const onPackageToggle = (event: Event): void => {
      const toggle = event.target as HTMLInputElement | null;
      const contract = toggle?.dataset.contract;
      if (contract) void controller.setPackage(contract, toggle.checked);
    };
    packageList.addEventListener("change", onPackageToggle);
    refreshPackagesButton.addEventListener("click", onRefreshPackages);
    return () => {
      packageList.removeEventListener("change", onPackageToggle);
      refreshPackagesButton.removeEventListener("click", onRefreshPackages);
    };
  };

  return { section, render, listen };
}

/** The settings view: status, Agent binding, model endpoint, API key and Packages. */
function configurationView(context: PackageMountContext): AgentView {
  const form = document.createElement("form");
  form.className = "agent-settings";
  form.noValidate = true;
  form.addEventListener("submit", (event) => event.preventDefault());

  const status = statusGroup();

  // Agent picker
  const picker = document.createElement("select");
  picker.className = "teamarness-input agent-picker-control";
  picker.name = "agent";
  const pickerControl = document.createElement("span");
  pickerControl.className = "agent-picker";
  pickerControl.append(picker);
  const pickerRow = document.createElement("div");
  pickerRow.className = "row";
  const bindButton = button("Use this Agent", "bind", "primary");
  const unbindButton = button("Clear binding", "unbind", "secondary");
  const refreshButton = button("Refresh", "refresh", "secondary");
  pickerRow.append(bindButton, unbindButton, refreshButton);
  const agentSection = group("Agent", "Only Agents you steward on this Installation are offered.",
    field("Workspace Agent", pickerControl), pickerRow);

  // Endpoint settings
  const endpointInput = input("endpointBaseUrl", "url", "https://openrouter.ai/api/v1");
  const modelInput = input("model", "text", "deepseek/deepseek-chat");
  const promptInput = document.createElement("textarea");
  promptInput.className = "teamarness-input";
  promptInput.name = "systemPrompt";
  const contextInput = input("contextMessages", "number");
  contextInput.min = "0";
  contextInput.max = "64";
  contextInput.step = "1";
  const saveButton = button("Save settings", "save", "primary");
  const settingsSection = group(
    "Model endpoint",
    "The OpenAI-compatible model that answers Channel replies and the chat.",
    field("Endpoint base URL", endpointInput, "An OpenAI-compatible base URL; /chat/completions is appended."),
    field("Model", modelInput),
    field("System prompt", promptInput),
    field("Context messages", contextInput, "How many earlier Messages a reply sees, 0 to 64."),
    saveButton,
  );

  // API key
  const keyState = document.createElement("p");
  keyState.dataset.role = "key-state";
  const keyInput = input("apiKey", "password");
  const keyRow = document.createElement("div");
  keyRow.className = "row";
  const setKeyButton = button("Store key", "set-key", "primary");
  const clearKeyButton = button("Clear key", "clear-key", "secondary");
  keyRow.append(setKeyButton, clearKeyButton);
  const keySection = group("API key", "Sent only to the configured endpoint.", keyState,
    field("New API key", keyInput, "Stored in this Package's data directory and never shown again."), keyRow);

  const packages = packagesGroup(context);

  form.append(status.section, agentSection, settingsSection, keySection, packages.section);

  let settingsLoaded = false;
  const render = (state: AgentUiState): void => {
    status.render(state);

    const boundId = state.status?.agent?.principalId ?? state.candidates.find((candidate) => candidate.bound)?.principalId ?? "";
    const selected = picker.value || boundId;
    picker.replaceChildren();
    const none = document.createElement("option");
    none.value = "";
    none.textContent = state.candidates.length === 0 ? "No Agents stewarded here" : "Choose an Agent";
    picker.append(none);
    for (const candidate of state.candidates) {
      const option = document.createElement("option");
      option.value = candidate.principalId;
      option.textContent = `${candidate.name ?? candidate.principalId.slice(0, 12)}${candidate.bound ? " (bound)" : ""}`;
      picker.append(option);
    }
    picker.value = state.candidates.some((candidate) => candidate.principalId === selected) ? selected : "";

    if (state.settings && !settingsLoaded) {
      endpointInput.value = state.settings.endpointBaseUrl;
      modelInput.value = state.settings.model;
      promptInput.value = state.settings.systemPrompt;
      contextInput.value = String(state.settings.contextMessages);
      settingsLoaded = true;
    }
    keyState.textContent = state.hasKey ? "A key is stored." : "No key is stored.";

    const busy = state.busy;
    bindButton.disabled = busy;
    unbindButton.disabled = busy || !boundId;
    refreshButton.disabled = busy;
    saveButton.disabled = busy;
    setKeyButton.disabled = busy;
    clearKeyButton.disabled = busy || !state.hasKey;

    packages.render(state);
  };

  const listen = (controller: AgentController): (() => void) => {
    const readSettings = (): Settings => ({
      endpointBaseUrl: endpointInput.value.trim(),
      model: modelInput.value.trim(),
      systemPrompt: promptInput.value,
      contextMessages: Math.min(64, Math.max(0, Math.trunc(Number(contextInput.value) || 0))),
    });
    const onSave = (): void => { void controller.saveSettings(readSettings()); };
    const onSetKey = (): void => {
      const value = keyInput.value;
      keyInput.value = "";
      if (value.trim()) void controller.setKey(value);
    };
    const onClearKey = (): void => { void controller.clearKey(); };
    const onBind = (): void => { if (picker.value) void controller.bind(picker.value); };
    const onUnbind = (): void => { void controller.unbind(); };
    const onRefresh = (): void => { void controller.refreshCandidates(); };
    const stopPackages = packages.listen(controller);
    saveButton.addEventListener("click", onSave);
    setKeyButton.addEventListener("click", onSetKey);
    clearKeyButton.addEventListener("click", onClearKey);
    bindButton.addEventListener("click", onBind);
    unbindButton.addEventListener("click", onUnbind);
    refreshButton.addEventListener("click", onRefresh);
    return () => {
      stopPackages();
      saveButton.removeEventListener("click", onSave);
      setKeyButton.removeEventListener("click", onSetKey);
      clearKeyButton.removeEventListener("click", onClearKey);
      bindButton.removeEventListener("click", onBind);
      unbindButton.removeEventListener("click", onUnbind);
      refreshButton.removeEventListener("click", onRefresh);
    };
  };

  return { element: form, render, listen };
}

/** The right panel's id in the remembered layout, and its widths in CSS pixels. */
export const AGENT_PANEL = Object.freeze({ id: "agent", defaultWidth: 300, minWidth: 220, maxWidth: 480 });

/** The model line in the right panel: the configured model, or what is missing. */
function describeModel(settings: Settings | null): string {
  if (settings === null) return "Model: unknown";
  if (!settings.model) return "Model: not set";
  let host = "";
  try {
    host = new URL(settings.endpointBaseUrl).host;
  } catch {
    // An endpoint that is not a URL is named by the model alone.
  }
  return host ? `Model: ${settings.model} at ${host}` : `Model: ${settings.model}`;
}

/** The right panel's model group: the configured model and a way to the Configuration. */
function modelGroup(context: PackageMountContext): Readonly<{ section: HTMLElement; render(state: AgentUiState): void; listen(): () => void }> {
  const summary = document.createElement("p");
  summary.dataset.role = "model-summary";
  const keyLine = document.createElement("p");
  keyLine.className = "teamarness-help";
  keyLine.dataset.role = "model-key";
  const body: HTMLElement[] = [summary, keyLine];
  const navigation = context.navigation;
  const openButton = navigation ? button("Open Configuration", "open-settings", "secondary") : null;
  if (openButton) body.push(openButton);
  const section = group("Model", "Change the endpoint, model, API key and Agent in the Configuration.", ...body);
  const render = (state: AgentUiState): void => {
    summary.textContent = describeModel(state.settings);
    keyLine.textContent = state.settings === null ? "" : state.hasKey ? "A key is stored." : "No key is stored.";
  };
  const listen = (): (() => void) => {
    if (!openButton || !navigation) return () => undefined;
    const onOpen = (): void => { navigation.openSettings(); };
    openButton.addEventListener("click", onOpen);
    return () => openButton.removeEventListener("click", onOpen);
  };
  return { section, render, listen };
}

/**
 * The main view: the Steward's direct chat with the configured model, with the status and quick
 * settings in a right panel that collapses, resizes and remembers its layout.
 */
function chatView(context: PackageMountContext): AgentView {
  const chatSection = document.createElement("section");
  chatSection.className = "agent-chat";
  chatSection.setAttribute("aria-label", "Chat with the Agent");
  const chatEmpty = document.createElement("p");
  chatEmpty.className = "chat-empty";
  chatEmpty.dataset.role = "chat-empty";
  const chatLog = document.createElement("ol");
  chatLog.className = "chat-log";
  chatLog.dataset.role = "chat-log";
  chatLog.setAttribute("role", "log");
  chatLog.setAttribute("aria-label", "Conversation");
  const chatMessage = document.createElement("p");
  chatMessage.className = "message";
  chatMessage.dataset.role = "chat-message";
  chatMessage.setAttribute("role", "status");
  // What a failed turn did before it ended, under its error.
  const chatFailedActivity = document.createElement("p");
  chatFailedActivity.className = "chat-activity";
  chatFailedActivity.dataset.role = "chat-failed-activity";
  chatFailedActivity.hidden = true;
  const chatForm = document.createElement("form");
  chatForm.className = "teamarness-stack chat-form";
  chatForm.noValidate = true;
  const chatInput = document.createElement("textarea");
  chatInput.className = "teamarness-input chat-input";
  chatInput.name = "chatMessage";
  chatInput.maxLength = 8192;
  const chatRow = document.createElement("div");
  chatRow.className = "row";
  const sendButton = button("Send", "send-chat", "primary");
  sendButton.type = "submit";
  const clearChatButton = button("Clear conversation", "clear-chat", "secondary");
  chatRow.append(sendButton, clearChatButton);
  chatForm.append(hintedField("Message", chatInput, "About sending messages", "Enter sends; Shift+Enter adds a line. Supports Markdown."), chatRow);
  chatSection.append(chatEmpty, chatLog, chatMessage, chatFailedActivity, chatForm);

  // The right panel: status and quick settings.
  const status = statusGroup();
  const model = modelGroup(context);
  const packages = packagesGroup(context);
  const side = document.createElement("div");
  side.className = "agent-side";
  side.append(status.section, model.section, packages.section);

  const main = document.createElement("div");
  main.className = "agent-main";
  main.append(chatSection);
  const container = document.createElement("div");
  container.className = "agent-layout";
  let controllerForLayout: AgentController | null = null;
  /** The controller layout the panel last showed; a different one (the remembered one) is applied. */
  let shownLayout: PanelLayoutState | null = null;
  const layout = createPanelLayout({
    root: container,
    main,
    right: [{ ...AGENT_PANEL, title: "Agent", content: side }],
    onChange: (next) => {
      shownLayout = next;
      controllerForLayout?.setLayout(next);
    },
  });

  let renderedEntries = "";
  /** The controller draft version the composer last showed. */
  let shownDraftVersion = -1;
  const render = (state: AgentUiState): void => {
    if (state.layout !== shownLayout) {
      shownLayout = state.layout;
      layout.restore(state.layout);
    }
    status.render(state);
    model.render(state);
    packages.render(state);
    // A restored draft replaces the composer's text; the Member's typing never does.
    if (state.draftVersion !== shownDraftVersion) {
      shownDraftVersion = state.draftVersion;
      if (chatInput.value !== state.draft) chatInput.value = state.draft;
    }
    const chat = state.chat;
    const entries = chat?.entries ?? [];
    const agentName = state.status?.agent?.name ?? "Agent";
    const configured = state.status !== null && state.status.state !== "unconfigured";
    const key = JSON.stringify([agentName, entries.map((entry) => entry.id)]);
    if (key !== renderedEntries) {
      renderedEntries = key;
      chatLog.replaceChildren(...entries.map((entry) => {
        const item = document.createElement("li");
        item.className = "chat-entry";
        item.dataset.role = entry.role;
        const author = document.createElement("span");
        author.className = "chat-author";
        author.textContent = entry.role === "user" ? "You" : agentName;
        const content = document.createElement("div");
        content.className = "chat-content message-markdown";
        content.innerHTML = renderMarkdown(entry.content);
        item.append(author, content);
        if (entry.activity && entry.activity.length > 0) {
          const activity = document.createElement("p");
          activity.className = "chat-activity";
          activity.dataset.role = "chat-activity";
          activity.textContent = describeActivity(entry.activity);
          item.append(activity);
        }
        return item;
      }));
      chatLog.scrollTop = chatLog.scrollHeight;
    }
    chatEmpty.hidden = entries.length > 0;
    chatEmpty.textContent = configured
      ? "No messages yet. Say hello."
      : "Add the endpoint, model and API key in the Agent's Configuration on its Package page before chatting.";

    const pending = chat?.pending ?? false;
    const failure = state.chatError ?? (chat?.lastError ? describeChatError(chat.lastError.code) : undefined);
    if (failure) {
      chatMessage.textContent = failure;
      chatMessage.dataset.kind = "error";
    } else if (pending) {
      chatMessage.textContent = `${agentName} is replying...`;
      chatMessage.dataset.kind = "notice";
    } else {
      chatMessage.textContent = "";
      delete chatMessage.dataset.kind;
    }
    const failedActivity = !state.chatError && chat?.lastError ? chat.failedActivity : undefined;
    chatFailedActivity.textContent = failedActivity && failedActivity.length > 0 ? describeActivity(failedActivity) : "";
    chatFailedActivity.hidden = !chatFailedActivity.textContent;
    chatLog.setAttribute("aria-busy", String(pending));
    sendButton.disabled = !configured || pending || state.chatBusy;
    clearChatButton.disabled = state.chatBusy || (entries.length === 0 && !pending);
  };

  const listen = (controller: AgentController): (() => void) => {
    const onSendChat = (event: SubmitEvent): void => {
      event.preventDefault();
      const content = chatInput.value.trim();
      if (!content || sendButton.disabled) return;
      void controller.sendChat(content).then((accepted) => {
        if (!accepted || chatInput.value.trim() !== content) return;
        chatInput.value = "";
        controller.clearDraft();
      });
    };
    const onDraftInput = (): void => { controller.editDraft(chatInput.value); };
    // Enter sends and Shift+Enter keeps the new line. Enter that confirms an IME composition
    // (keyCode 229 in browsers that report it so) never sends. Enter with nothing to send, or
    // while Send is disabled, does nothing; submitting would show the browser's "fill out this
    // field" bubble.
    const onChatKey = (event: KeyboardEvent): void => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (sendButton.disabled || chatInput.value.trim() === "") return;
      chatForm.requestSubmit();
    };
    const onClearChat = (): void => { void controller.clearChat(); };
    controllerForLayout = controller;
    const stopModel = model.listen();
    const stopPackages = packages.listen(controller);
    chatForm.addEventListener("submit", onSendChat);
    chatInput.addEventListener("keydown", onChatKey);
    chatInput.addEventListener("input", onDraftInput);
    clearChatButton.addEventListener("click", onClearChat);
    return () => {
      controllerForLayout = null;
      stopModel();
      stopPackages();
      chatForm.removeEventListener("submit", onSendChat);
      chatInput.removeEventListener("keydown", onChatKey);
      chatInput.removeEventListener("input", onDraftInput);
      clearChatButton.removeEventListener("click", onClearChat);
    };
  };

  return { element: container, render, listen, dispose: () => layout.dispose() };
}
