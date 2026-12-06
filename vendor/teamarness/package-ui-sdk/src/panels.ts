/**
 * Package panels: side panels around one main view, the same way in every Package (ADR 0056).
 *
 * The layout is plain data the Package owns. The primitive takes the remembered state, applies
 * it, and reports every change through `onChange`, so a Package saves it through its own
 * remembered-state operation. Nothing here talks to the Shell or stores anything.
 *
 * Styling comes from the optional CSS kit: call `installPackageUiKit(context.root)` first.
 */

/** One panel's remembered width, in CSS pixels, and whether it is collapsed. */
export type PanelLayoutEntry = Readonly<{ width: number; collapsed: boolean }>;

/** The whole layout, keyed by panel id. Plain JSON, so a Package can remember it as it is. */
export type PanelLayoutState = Readonly<Record<string, PanelLayoutEntry>>;

/** A side panel. Widths are CSS pixels, with `minWidth <= defaultWidth <= maxWidth`. */
export type PanelSpec = Readonly<{
  /** Stable id, also the key in `PanelLayoutState`: a lowercase letter, then up to 31 of `a-z`, `0-9`, `-`. */
  id: string;
  /** The panel's visible title, also its accessible name and its collapsed strip label. */
  title: string;
  /** The Package's content for the panel body. */
  content: HTMLElement;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  /** Whether the panel starts collapsed when nothing is remembered. Default `false`. */
  defaultCollapsed?: boolean;
  /** Package controls shown in the panel header, before the collapse chevron. */
  actions?: readonly HTMLElement[];
}>;

export type PanelLayoutOptions = Readonly<{
  /** Where the layout is appended, usually `context.root`. */
  root: ParentNode;
  /** Panels left of the main view, outermost first. */
  left?: readonly PanelSpec[];
  /** The main view. It receives the `teamarness-panels__main` class. */
  main: HTMLElement;
  /** Panels right of the main view, innermost first. */
  right?: readonly PanelSpec[];
  /** Remembered state to start from. Unknown ids are ignored; widths are clamped. */
  state?: PanelLayoutState | null;
  /** Called with the whole state after a person changes it. Not called for `restore`. */
  onChange?: (state: PanelLayoutState) => void;
}>;

export type PanelLayout = Readonly<{
  /** The layout's root element (`.teamarness-panels`). */
  element: HTMLElement;
  /** The current state of every panel. */
  state(): PanelLayoutState;
  /** Applies remembered state that arrived after mount, without calling `onChange`. */
  restore(state: PanelLayoutState | null | undefined): void;
  /** Collapses or expands a panel as if the person did, calling `onChange` when it changes. */
  setCollapsed(id: string, collapsed: boolean): void;
  /** Whether expanded side panels currently overlay the main view (a narrow frame). */
  isOverlay(): boolean;
  /** Removes the layout and its listeners. Idempotent. */
  dispose(): void;
}>;

/** How far one arrow key press moves a panel edge. */
export const PANEL_KEY_STEP_PX = 16;
/** Below this frame width, expanded side panels overlay the main view. */
export const PANEL_OVERLAY_BELOW_PX = 760;
/** The panel id grammar. Keep a remembered-state schema's `propertyNames` to the same rule. */
export const PANEL_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const CHEVRON_LEFT = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" '
  + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
  + '<polyline points="15 18 9 12 15 6"/></svg>';
const CHEVRON_RIGHT = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" '
  + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
  + '<polyline points="9 18 15 12 9 6"/></svg>';

let sequence = 0;

type Side = "left" | "right";

type Panel = {
  readonly spec: PanelSpec;
  readonly side: Side;
  readonly section: HTMLElement;
  readonly header: HTMLElement;
  readonly body: HTMLElement;
  readonly chevron: HTMLButtonElement;
  readonly strip: HTMLButtonElement;
  readonly handle: HTMLElement;
  width: number;
  collapsed: boolean;
};

function validWidth(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function checkSpec(spec: PanelSpec, seen: Set<string>): void {
  if (!PANEL_ID_PATTERN.test(spec.id)) throw new Error(`Invalid panel id: ${JSON.stringify(spec.id)}`);
  if (seen.has(spec.id)) throw new Error(`Duplicate panel id: ${spec.id}`);
  seen.add(spec.id);
  const { minWidth, defaultWidth, maxWidth } = spec;
  if (![minWidth, defaultWidth, maxWidth].every(validWidth) || minWidth > defaultWidth || defaultWidth > maxWidth) {
    throw new Error(`Panel ${spec.id} needs 0 < minWidth <= defaultWidth <= maxWidth`);
  }
}

function clamp(panel: Panel | PanelSpec, width: number): number {
  const spec = "spec" in panel ? panel.spec : panel;
  return Math.round(Math.min(spec.maxWidth, Math.max(spec.minWidth, width)));
}

/**
 * Builds the panel layout and appends it to `root`.
 *
 * Each side panel has a header with its title and a collapse chevron. A collapsed panel becomes a
 * 2rem strip with a vertical title; a click anywhere on the strip expands it. A `separator` handle
 * resizes the panel by pointer, by arrow keys (`PANEL_KEY_STEP_PX`), and returns it to its default
 * width on Home or a double-click. Below `PANEL_OVERLAY_BELOW_PX` of layout width, expanded side
 * panels overlay the main view and Escape inside one collapses it.
 */
export function createPanelLayout(options: PanelLayoutOptions): PanelLayout {
  const left = options.left ?? [];
  const right = options.right ?? [];
  const seen = new Set<string>();
  for (const spec of [...left, ...right]) checkSpec(spec, seen);

  const element = document.createElement("div");
  element.className = "teamarness-panels";
  element.dataset.layout = "inline";
  const panels = new Map<string, Panel>();
  const cleanups: (() => void)[] = [];
  let overlay = false;
  let disposed = false;

  const listen = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement, type: K, listener: (event: HTMLElementEventMap[K]) => void,
  ): void => {
    target.addEventListener(type, listener);
    cleanups.push(() => target.removeEventListener(type, listener));
  };

  const snapshot = (): PanelLayoutState => {
    const state: Record<string, PanelLayoutEntry> = {};
    for (const panel of panels.values()) state[panel.spec.id] = Object.freeze({ width: panel.width, collapsed: panel.collapsed });
    return Object.freeze(state);
  };

  const changed = (): void => {
    if (!disposed) options.onChange?.(snapshot());
  };

  const applyWidth = (panel: Panel): void => {
    panel.section.style.setProperty("--teamarness-panel-width", `${panel.width}px`);
    panel.handle.setAttribute("aria-valuenow", String(panel.width));
  };

  const applyCollapsed = (panel: Panel): void => {
    panel.section.dataset.collapsed = String(panel.collapsed);
    panel.header.hidden = panel.collapsed;
    panel.body.hidden = panel.collapsed;
    panel.strip.hidden = !panel.collapsed;
    panel.chevron.setAttribute("aria-expanded", String(!panel.collapsed));
    panel.strip.setAttribute("aria-expanded", String(!panel.collapsed));
    panel.handle.hidden = panel.collapsed || overlay;
  };

  const setWidth = (panel: Panel, width: number, notify: boolean): void => {
    const next = clamp(panel, width);
    if (next === panel.width) return;
    panel.width = next;
    applyWidth(panel);
    if (notify) changed();
  };

  const setCollapsed = (panel: Panel, collapsed: boolean, notify: boolean): void => {
    if (panel.collapsed === collapsed) return;
    panel.collapsed = collapsed;
    applyCollapsed(panel);
    if (notify) changed();
  };

  const build = (spec: PanelSpec, side: Side): Panel => {
    const id = `teamarness-panel-${++sequence}`;
    const section = document.createElement("section");
    section.className = "teamarness-panel-side";
    section.id = id;
    section.dataset.panelId = spec.id;
    section.dataset.side = side;
    section.setAttribute("aria-labelledby", `${id}-title`);

    const header = document.createElement("header");
    header.className = "teamarness-panel-side__header";
    const title = document.createElement("h2");
    title.className = "teamarness-panel-side__title";
    title.id = `${id}-title`;
    title.textContent = spec.title;
    const actions = document.createElement("div");
    actions.className = "teamarness-panel-side__actions";
    actions.append(...(spec.actions ?? []));
    const chevron = document.createElement("button");
    chevron.type = "button";
    chevron.className = "teamarness-panel-chevron";
    chevron.innerHTML = side === "left" ? CHEVRON_LEFT : CHEVRON_RIGHT;
    chevron.setAttribute("aria-label", `Collapse ${spec.title}`);
    chevron.setAttribute("aria-controls", `${id}-body`);
    chevron.title = `Collapse ${spec.title}`;
    header.append(title, actions, chevron);

    const body = document.createElement("div");
    body.className = "teamarness-panel-side__body";
    body.id = `${id}-body`;
    body.append(spec.content);

    const strip = document.createElement("button");
    strip.type = "button";
    strip.className = "teamarness-panel-strip";
    strip.setAttribute("aria-label", `Expand ${spec.title}`);
    strip.setAttribute("aria-controls", `${id}-body`);
    strip.title = `Expand ${spec.title}`;
    const stripIcon = document.createElement("span");
    stripIcon.className = "teamarness-panel-strip__icon";
    stripIcon.innerHTML = side === "left" ? CHEVRON_RIGHT : CHEVRON_LEFT;
    const stripTitle = document.createElement("span");
    stripTitle.className = "teamarness-panel-strip__title";
    stripTitle.textContent = spec.title;
    strip.append(stripIcon, stripTitle);
    section.append(header, body, strip);

    const handle = document.createElement("div");
    handle.className = "teamarness-panel-handle";
    handle.dataset.panelId = spec.id;
    handle.tabIndex = 0;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", `Resize ${spec.title}`);
    handle.setAttribute("aria-controls", id);
    handle.setAttribute("aria-valuemin", String(Math.round(spec.minWidth)));
    handle.setAttribute("aria-valuemax", String(Math.round(spec.maxWidth)));
    handle.title = "Drag or use the arrow keys to resize. Double-click or Home to reset.";

    return {
      spec, side, section, header, body, chevron, strip, handle,
      width: clamp(spec, spec.defaultWidth),
      collapsed: spec.defaultCollapsed === true,
    };
  };

  const wire = (panel: Panel): void => {
    // Moving the edge outward widens a left panel and narrows a right one.
    const direction = panel.side === "left" ? 1 : -1;
    listen(panel.chevron, "click", () => {
      setCollapsed(panel, true, true);
      panel.strip.focus();
    });
    listen(panel.strip, "click", () => {
      setCollapsed(panel, false, true);
      panel.chevron.focus();
    });
    listen(panel.section, "keydown", (event) => {
      if (event.key !== "Escape" || !overlay || panel.collapsed) return;
      event.preventDefault();
      setCollapsed(panel, true, true);
      panel.strip.focus();
    });

    let drag: { pointerId: number; startX: number; startWidth: number } | null = null;
    const end = (event: PointerEvent): void => {
      if (drag === null || event.pointerId !== drag.pointerId) return;
      const { startWidth } = drag;
      drag = null;
      delete panel.handle.dataset.dragging;
      if (panel.handle.hasPointerCapture?.(event.pointerId)) panel.handle.releasePointerCapture(event.pointerId);
      if (panel.width !== startWidth) changed();
    };
    listen(panel.handle, "pointerdown", (event) => {
      if (event.button !== 0 || drag !== null) return;
      event.preventDefault();
      drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: panel.width };
      panel.handle.dataset.dragging = "true";
      panel.handle.setPointerCapture?.(event.pointerId);
    });
    listen(panel.handle, "pointermove", (event) => {
      if (drag === null || event.pointerId !== drag.pointerId) return;
      setWidth(panel, drag.startWidth + (event.clientX - drag.startX) * direction, false);
    });
    listen(panel.handle, "pointerup", end);
    listen(panel.handle, "pointercancel", end);
    listen(panel.handle, "lostpointercapture", end);
    listen(panel.handle, "dblclick", () => setWidth(panel, panel.spec.defaultWidth, true));
    listen(panel.handle, "keydown", (event) => {
      let width: number;
      if (event.key === "ArrowRight") width = panel.width + PANEL_KEY_STEP_PX * direction;
      else if (event.key === "ArrowLeft") width = panel.width - PANEL_KEY_STEP_PX * direction;
      else if (event.key === "Home") width = panel.spec.defaultWidth;
      else return;
      event.preventDefault();
      setWidth(panel, width, true);
    });
  };

  for (const spec of left) {
    const panel = build(spec, "left");
    panels.set(spec.id, panel);
    element.append(panel.section, panel.handle);
  }
  options.main.classList.add("teamarness-panels__main");
  element.append(options.main);
  for (const spec of right) {
    const panel = build(spec, "right");
    panels.set(spec.id, panel);
    element.append(panel.handle, panel.section);
  }

  const restore = (state: PanelLayoutState | null | undefined): void => {
    for (const panel of panels.values()) {
      const entry = state?.[panel.spec.id] as Partial<PanelLayoutEntry> | undefined;
      panel.width = clamp(panel, validWidth(entry?.width) ? entry.width : panel.spec.defaultWidth);
      panel.collapsed = typeof entry?.collapsed === "boolean" ? entry.collapsed : panel.spec.defaultCollapsed === true;
      applyWidth(panel);
      applyCollapsed(panel);
    }
  };

  for (const panel of panels.values()) wire(panel);
  restore(options.state);

  const setOverlay = (next: boolean): void => {
    if (next === overlay) return;
    overlay = next;
    element.dataset.layout = overlay ? "overlay" : "inline";
    for (const panel of panels.values()) applyCollapsed(panel);
  };
  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver((entries) => {
      const width = entries.at(-1)?.contentRect.width;
      if (!disposed && typeof width === "number" && width > 0) setOverlay(width < PANEL_OVERLAY_BELOW_PX);
    });
    observer.observe(element);
  }

  options.root.append(element);

  return Object.freeze({
    element,
    state: snapshot,
    restore(state: PanelLayoutState | null | undefined) {
      if (!disposed) restore(state);
    },
    setCollapsed(id: string, collapsed: boolean) {
      const panel = panels.get(id);
      if (panel === undefined) throw new Error(`Unknown panel id: ${id}`);
      if (!disposed) setCollapsed(panel, collapsed, true);
    },
    isOverlay: () => overlay,
    dispose() {
      if (disposed) return;
      disposed = true;
      observer?.disconnect();
      for (const cleanup of cleanups.splice(0)) cleanup();
      element.remove();
    },
  });
}
