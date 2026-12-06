/**
 * The copy icon every Teamarness copy control shows, and the check mark that replaces it briefly
 * after a successful copy. The Shell and every Package use these, so a copy action looks the same
 * wherever it appears. Both are 24×24 stroke icons drawn in `currentColor`, like the Shell's own.
 */

const ICON_ATTRIBUTES = 'viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';

/** Two overlapping rounded rectangles. */
export const COPY_ICON_SVG = `<svg ${ICON_ATTRIBUTES}><rect x="9" y="9" width="12" height="12" rx="2"/>`
  + '<path d="M15 9V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h4"/></svg>';

/** A check mark, shown in place of the copy icon after a successful copy. */
export const COPIED_ICON_SVG = `<svg ${ICON_ATTRIBUTES}><polyline points="20 6 9 17 4 12"/></svg>`;

/** How long the success icon stays before the copy icon returns. */
export const COPY_SUCCESS_DURATION_MS = 2000;

const ICON_ATTRIBUTE = "data-teamarness-copy-icon";
const COPIED_ATTRIBUTE = "data-teamarness-copied";

/** The kit class of an inline copy link: faint at rest, fully visible on hover, focus and success. */
export const INLINE_COPY_LINK_CLASS = "teamarness-inline-copy-link";
/** Put on a row or heading so hovering or focusing anywhere in it reveals its inline copy link. */
export const INLINE_COPY_HOST_CLASS = "teamarness-inline-copy-host";

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * A copy button's content as markup, for UIs that render with strings: the copy icon, followed by
 * `label` (escaped here) when the action keeps its text. An icon-only button still needs an
 * accessible name and a tooltip from its caller.
 */
export function copyButtonMarkup(label?: string): string {
  const icon = `<span class="teamarness-copy-icon" ${ICON_ATTRIBUTE}="copy">${COPY_ICON_SVG}</span>`;
  if (label === undefined) return icon;
  return `${icon}<span class="teamarness-copy-label">${label.replace(/[&<>"']/g, (character) => ESCAPES[character]!)}</span>`;
}

/** Makes `button` a copy button with the same content as `copyButtonMarkup(label)`. */
export function setCopyButtonContent(button: Element, label?: string): void {
  button.innerHTML = copyButtonMarkup(label);
}

function setIcon(button: Element, copied: boolean): void {
  const icon = button.querySelector<HTMLElement>(`[${ICON_ATTRIBUTE}]`);
  if (icon === null) return;
  icon.setAttribute(ICON_ATTRIBUTE, copied ? "copied" : "copy");
  icon.innerHTML = copied ? COPIED_ICON_SVG : COPY_ICON_SVG;
  // The button carries the state too, so an inline copy link stays fully visible while confirming.
  if (button.classList.contains(INLINE_COPY_LINK_CLASS)) button.toggleAttribute(COPIED_ATTRIBUTE, copied);
}

export type CopySuccessIndicator = Readonly<{
  /**
   * Shows the success icon on `button` for `COPY_SUCCESS_DURATION_MS`, then restores the copy icon.
   * A button already showing success, here or elsewhere, is restored first.
   */
  show(button: Element, key?: string): void;
  /**
   * For a UI that re-creates its buttons: shows the success icon on the replacement for `key` while
   * that confirmation lasts. Any other key leaves the button as it is.
   */
  adopt(button: Element, key?: string): void;
  /** Restores the copy icon now and cancels the pending restore. Call it when a copy starts. */
  cancel(): void;
  /** Cancels the pending restore. Later successes show nothing. */
  dispose(): void;
}>;

/** One success confirmation at a time, for one copy surface. */
export function createCopySuccessIndicator(options?: { onRestore?: () => void }): CopySuccessIndicator {
  let active: { button: Element; key: string | undefined; timer: ReturnType<typeof setTimeout> } | null = null;
  let disposed = false;

  const restore = (): void => {
    if (active === null) return;
    clearTimeout(active.timer);
    setIcon(active.button, false);
    active = null;
    options?.onRestore?.();
  };

  return Object.freeze({
    show(button: Element, key?: string) {
      if (disposed) return;
      restore();
      setIcon(button, true);
      active = { button, key, timer: setTimeout(restore, COPY_SUCCESS_DURATION_MS) };
    },
    adopt(button: Element, key?: string) {
      if (active === null || active.key !== key || active.button === button) return;
      setIcon(active.button, false);
      active.button = button;
      setIcon(button, true);
    },
    cancel: restore,
    dispose() {
      if (disposed) return;
      restore();
      disposed = true;
    },
  });
}

/** What a copy request answers, such as `context.links.copyLink`. Anything but `{ ok: true }` is a failure. */
export type InlineCopyResult = Readonly<{ ok: boolean }> | null | undefined | void;

export type InlineCopyLinkOptions = Readonly<{
  /** The accessible name, such as "Copy message link". */
  label: string;
  /** The tooltip. Default "Copy link". */
  title?: string;
  /** The surface's shared success indicator. */
  indicator: CopySuccessIndicator;
  /** A stable key for the item, so the confirmation follows it when the UI re-creates its buttons. */
  key?: string;
  /** Requests the copy, for example `() => context.links?.copyLink(resource)`. */
  copy: () => InlineCopyResult | Promise<InlineCopyResult>;
  /**
   * The button now shown for this item, for a UI that may re-render before the copy answers.
   * Default: this button.
   */
  current?: () => Element | null;
  /** Called with every answer, so the Package can show failure text. A rejection arrives as `{ ok: false }`. */
  onResult?: (result: Readonly<{ ok: boolean }>) => void;
}>;

/**
 * An inline copy-link button: the shared copy icon, faint at rest and fully visible on hover, on
 * focus, on its host's hover or focus (`INLINE_COPY_HOST_CLASS`), and while showing success.
 *
 * A click cancels any confirmation in progress, asks for the copy, and shows the shared success
 * indicator only when the answer is `{ ok: true }`. Needs the CSS kit.
 */
export function createInlineCopyLink(options: InlineCopyLinkOptions): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = INLINE_COPY_LINK_CLASS;
  setCopyButtonContent(button);
  button.setAttribute("aria-label", options.label);
  button.title = options.title ?? "Copy link";
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    options.indicator.cancel();
    void Promise.resolve()
      .then(() => options.copy())
      .then(
        (result) => ({ ok: result?.ok === true }),
        () => ({ ok: false }),
      )
      .then((result) => {
        options.onResult?.(result);
        if (!result.ok) return;
        const shown = options.current === undefined ? button : options.current();
        if (shown !== null) options.indicator.show(shown, options.key);
      });
  });
  options.indicator.adopt(button, options.key);
  return button;
}
