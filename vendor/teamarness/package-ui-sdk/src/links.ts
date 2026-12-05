/** Actual Host admission, independent of bundled/local source (a Team override is Team). */
export type PackageTier = "team" | "personal";

/** Decoded Package-owned path, never a DOM selector or a frame URL. */
export type LinkTarget = Readonly<{ segments: readonly string[]; fragment?: string }>;
export type InternalLink = LinkTarget & Readonly<{ packageIdentity: string; tier: PackageTier }>;
export type CurrentResource = Readonly<{ target: LinkTarget; label: string }>;
export type CopyLinkResult = Readonly<{ ok: true }> | Readonly<{ ok: false; error: string }>;
export type PackageLinks = Readonly<{
  /** Skip remembered selection when non-null. Only the navigation handler opens this target. */
  initialTarget: LinkTarget | null;
  /** One handler. Registration does not synchronously navigate. Complete on committed presentation. */
  onNavigate(handler: (target: LinkTarget, signal: AbortSignal) => void | Promise<void>): () => void;
  setCurrentResource(resource: CurrentResource | null): void;
  /** An intent, not a promise: following can tear down the source mount. */
  follow(href: string): void;
  /** Copy an own-Package Markdown link, with identity/tier supplied by the live Shell mount. */
  copyLink(resource: CurrentResource): Promise<CopyLinkResult>;
}>;

export const MAX_INTERNAL_LINK_BYTES = 8 * 1024;
export const MAX_LINK_LABEL_BYTES = 512;
const encoder = new TextEncoder();
const controls = /\p{Cc}/u;
// In Unicode mode a valid surrogate pair is one scalar outside this range.
const loneSurrogate = /[\uD800-\uDFFF]/u;
const identityLabel = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

function validIdentity(identity: string): boolean {
  const labels = identity.split(".");
  return identity.length <= 128 && labels.length >= 2
    && labels.every((label) => label.length <= 63 && identityLabel.test(label));
}

function validText(text: string): boolean {
  return text.length > 0 && !loneSurrogate.test(text) && !controls.test(text);
}

function validTarget(target: LinkTarget): boolean {
  if (!Array.isArray(target.segments) || target.segments.length > MAX_INTERNAL_LINK_BYTES) return false;
  // The Package root (ADR 0055) is the empty path, and it has no fragment.
  if (target.segments.length === 0) return target.fragment === undefined;
  // Iteration visits holes as undefined; Array.every/map would silently skip them.
  for (const segment of target.segments) {
    if (typeof segment !== "string" || !validText(segment) || segment === "." || segment === ".." || /[/\\]/.test(segment)) return false;
  }
  return target.fragment === undefined || (typeof target.fragment === "string" && validText(target.fragment));
}

/** Recognize even malformed app addresses so they never fall through to browser navigation. */
export function isInternalLinkHref(href: string): boolean {
  return /^teamarness:/i.test(href);
}

/**
 * Decode once, without WHATWG URL dot normalization. Invalid addresses return null. A single
 * trailing slash with no fragment is the Package root, with no segments (ADR 0055).
 */
export function parseInternalLink(href: string): InternalLink | null {
  if (href.length > MAX_INTERNAL_LINK_BYTES || href !== href.trim() || loneSurrogate.test(href) || controls.test(href)
    || encoder.encode(href).length > MAX_INTERNAL_LINK_BYTES) return null;
  const match = /^teamarness:\/\/([^/?#]+)\/(?:([^?#]+)(?:#([^?#]+))?)?$/i.exec(href);
  if (!match) return null;
  const authority = match[1]!;
  const dot = authority.lastIndexOf(".");
  const packageIdentity = authority.slice(0, dot);
  const tier = authority.slice(dot + 1);
  if (!validIdentity(packageIdentity) || (tier !== "team" && tier !== "personal")) return null;
  try {
    const segments = Object.freeze(match[2] === undefined ? [] : match[2].split("/").map((segment) => decodeURIComponent(segment)));
    const fragment = match[3] === undefined ? undefined : decodeURIComponent(match[3]);
    const target = { segments, ...(fragment === undefined ? {} : { fragment }) };
    const link: InternalLink = { packageIdentity, tier, ...target };
    // Bound both incoming spelling and canonical encoding, including the actual authority.
    formatInternalLink(link);
    return Object.freeze(link);
  } catch {
    return null;
  }
}

function encode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Canonical UTF-8 escapes; never normalize IDs or shorten an address. Throws on invalid input. */
export function formatInternalLink(link: InternalLink): string {
  if (!validIdentity(link.packageIdentity) || !["team", "personal"].includes(link.tier) || !validTarget(link)) {
    throw new Error("Invalid Internal Link target");
  }
  const href = `teamarness://${link.packageIdentity}.${link.tier}/${link.segments.map(encode).join("/")}`
    + (link.fragment === undefined ? "" : `#${encode(link.fragment)}`);
  if (encoder.encode(href).length > MAX_INTERNAL_LINK_BYTES) throw new Error("Internal Link exceeds 8 KiB");
  return href;
}

/** Collapse line breaks, trim, and shorten plain text at a Unicode scalar boundary. */
export function boundedLinkLabel(label: string): string {
  const text = label.replace(/(?:\r\n|[\r\n\u2028\u2029])+/g, " ").trim();
  if (!validText(text)) throw new Error("Invalid Internal Link label");
  let bytes = 0;
  let result = "";
  for (const scalar of text) {
    bytes += encoder.encode(scalar).length;
    if (bytes > MAX_LINK_LABEL_BYTES) break;
    result += scalar;
  }
  return result.trimEnd();
}

export function formatInternalLinkMarkdown(link: InternalLink, label: string): string {
  const escaped = boundedLinkLabel(label).replace(/[\\`*_{}[\]()<>#+.!|~=&-]/g, "\\$&");
  return `[${escaped}](${formatInternalLink(link)})`;
}

/**
 * Attach after sanitization to a rendered Markdown subtree. Does not parse or look up destinations.
 * This is not an editor adapter: editors retain their own modifier/selection policy.
 */
export function activateInternalLinkAnchors(root: HTMLElement | ShadowRoot, follow: (href: string) => void): () => void {
  const cleanups: (() => void)[] = [];
  for (const anchor of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = anchor.getAttribute("href")!;
    if (!isInternalLinkHref(href)) continue;
    anchor.removeAttribute("target");
    const activate = (event: MouseEvent): void => {
      if (event.type === "auxclick" && event.button !== 1) return;
      event.preventDefault();
      follow(href);
    };
    anchor.addEventListener("click", activate);
    anchor.addEventListener("auxclick", activate);
    cleanups.push(() => {
      anchor.removeEventListener("click", activate);
      anchor.removeEventListener("auxclick", activate);
    });
  }
  return () => { for (const cleanup of cleanups) cleanup(); };
}
