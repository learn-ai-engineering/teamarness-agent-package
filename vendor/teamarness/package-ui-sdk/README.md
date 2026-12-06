# Teamarness Package UI SDK

This source is generated from the Teamarness checkout that created this project. It is vendored so the project remains buildable without that checkout. There is no supported in-place SDK upgrade yet; regenerate from a compatible Teamarness source when instructed.

`@teamarness/package-ui-sdk` is the TypeScript contract for a Package UI mounted by the Teamarness Shell. It provides the mount, client, and presentation types, the typed Package error, contract-typed requests, Package-owned style adoption, the authoritative theme-token names, an optional framework-neutral CSS kit, a panel layout, a remembered-state helper, copy controls, and a testing entry point. This is version 0.2.0; it describes mount contract 4. The client implementation is Shell-owned and lives in the Package UI Frame; the SDK carries no Shell or Tauri code.

A Package owns everything it renders inside its Shadow Root. The Shell supplies the mount and inherited semantic values; it does not own a Package-owned header, secondary navigation, content hierarchy, dialogs, tables, or domain patterns. The CSS kit styles only classes a Package explicitly applies.

## Theme tokens

`TEAMARNESS_THEME_TOKENS` is the exact frozen token-name authority. `TeamarnessThemeToken` is derived from that constant, and `PackageMountContext.themeTokens` is typed with it. The Shell sends values across the frame bridge and the frame runtime defines them on the Package UI Frame's document root, so changes reach the Shadow Root without a theme event.

| Token | Intended use |
|---|---|
| `--teamarness-color-background` | Main Package surface and input backgrounds |
| `--teamarness-color-panel` | Raised or grouped surfaces |
| `--teamarness-color-text` | Primary text |
| `--teamarness-color-text-muted` | Secondary and help text |
| `--teamarness-color-border` | Dividers and neutral control borders |
| `--teamarness-color-accent` | Primary actions and selected emphasis |
| `--teamarness-color-danger` | Errors, destructive emphasis, and validation |
| `--teamarness-color-focus` | Visible keyboard-focus outlines |
| `--teamarness-font-body` | Shell-compatible body font stack |
| `--teamarness-font-mono` | Values that benefit from monospaced alignment |
| `--teamarness-radius-control` | Controls, inputs, and notices |
| `--teamarness-radius-panel` | Larger grouped surfaces |

Use the semantic purpose rather than assuming a particular light or dark value:

```css
:host {
  color: var(--teamarness-color-text);
  background: var(--teamarness-color-background);
  font-family: var(--teamarness-font-body);
}
```

## Views

`context.view` is the view the mount shows: `"main"`, or `"settings"` for a Package whose manifest declares `"views": ["settings"]` in its `ui` object. A UI that declares no views can ignore it. `PACKAGE_UI_VIEWS` lists both values, and `PACKAGE_UI_HOST_VERSION` is the mount contract version this SDK describes, 4. Version 4 adds actual admission tier and the optional linking interface. Version 3 added optional `context.navigation.openSettings(): void`; version 2 added `context.view`. Earlier UIs keep working (ADRs 0037/0046). In tests, `createTestMountContext` takes an optional `view`, which defaults to `"main"`.

`context.navigation` is offered only on a main mount when the Shell can offer that Package's
own declared settings destination. Feature-detect it; older/unavailable contexts and settings
mounts omit it. Call `context.navigation?.openSettings()` from your settings control. It accepts
no target and returns no promise: it requests Shell-owned Configuration navigation, which may
unmount this UI. Repeated pending intents coalesce. The Shell rechecks the live mount, Workspace,
Instance/generation, settings declaration, lifecycle and update gate; retired mounts cannot
navigate. A disappearing destination gets a Shell-owned unavailable explanation, not About.
Do not use Tauri, URLs or parent DOM access as a fallback. Test the offered case with
`createTestMountContext({ root, client, navigation: { openSettings } })`; by default it is omitted.

## Internal Links (mount contract 4)

An Internal Link identifies a destination in the current Workspace, not a permission or an availability promise. Its canonical form is `teamarness://<package-identity>.<team|personal>/<segments>[#fragment]`. The Package root, `teamarness://<package-identity>.<team|personal>/` with no segments and no fragment, names the Package's main view with no target (ADR 0055). `context.package.tier` is the Host's actual admission tier. Never infer it from `source`: a local Team override is still Team.

`LinkTarget` holds decoded `segments` and an optional decoded `fragment`. `InternalLink` adds `packageIdentity` and `tier`. `CurrentResource` holds a `target` and a plain-text `label`. The Package owns path validation, resource lookup, and presentation. The Shell owns Workspace capture, exact-tier routing, lifecycle checks, and clipboard access. No target data returns to the source Package.

### Address helpers

| Export | Contract |
|---|---|
| `parseInternalLink(href)` | Returns a decoded `InternalLink` or null. Accepts mixed-case scheme but requires lowercase identity and tier. Decodes once without URL dot normalization. |
| `formatInternalLink(link)` | Returns a canonical URI or throws. Encodes UTF-8 with uppercase escapes, leaves only unreserved ASCII literal, never normalizes IDs or shortens an address. |
| `boundedLinkLabel(label)` | Collapses line breaks to spaces, trims, and shortens plain text to at most 512 UTF-8 bytes at a scalar boundary. Rejects empty/invalid text. |
| `formatInternalLinkMarkdown(link, label)` | Returns `[escaped-label](canonical-uri)` using the same bounded-label helper. |
| `isInternalLinkHref(href)` | Recognizes the app scheme, including malformed app addresses, without parsing or lookup. |
| `activateInternalLinkAnchors(root, follow)` | Attaches click and middle-click activation to existing sanitized anchors, removes their `target`, and returns idempotent listener cleanup. Preserves href/text and external anchors. Does not sanitize or preflight. |

`MAX_INTERNAL_LINK_BYTES` is 8192; `MAX_LINK_LABEL_BYTES` is 512 before Markdown escaping. Identity follows the existing reverse-DNS grammar: at least two lowercase labels, each starting with a letter, containing letters, digits or hyphens, never ending with a hyphen, at most 63 bytes each and 128 bytes overall.

The parser accepts the root, a single slash after the authority with nothing after it, as `segments: []`, and `formatInternalLink` with `segments: []` and no fragment formats it. It rejects a root with a fragment, credentials, ports, query delimiters, surrounding whitespace, empty segments/fragments, other trailing slashes, controls, invalid UTF-8/escapes, dot segments, and decoded slash or backslash inside a segment. Encoded percent signs decode once: `%252F` is the literal target text `%2F`, not a slash. A fragment is a nonempty UTF-8 value with no controls. Literal question marks in target data must be encoded. Stored Markdown destinations are not rewritten into canonical form by rendering.

The first segment `_` is reserved to the Shell: `/_/about` and `/_/configuration`. Other reserved paths fail at navigation. The Shell opens a root itself: a navigation handler never receives an empty target, and the frame bridge refuses one from `setCurrentResource` and `copyLink`. The authority `shell` has no dot, so the parser rejects Shell page addresses such as `teamarness://shell/home`; only the Shell handles them. The parser does not validate Package path vocabulary. Stable full IDs, not names or short references, make resource addresses survive renames and moves. Shared path meanings remain compatible across bridge versions.

```ts
formatInternalLinkMarkdown({
	packageIdentity: "org.example.notes",
	tier: "personal",
	segments: ["cards", "full-id"],
}, "Design [draft]");
// [Design \[draft\]](teamarness://org.example.notes.personal/cards/full-id)
```

### Optional `context.links`

Feature-detect `links` even on contract 4. The desktop frame runtime supplies it; hosts without linking support omit it. Existing UIs mount without it; this interface does not replace target-free `navigation.openSettings()`.

| Member | Package obligation |
|---|---|
| `initialTarget: LinkTarget | null` | When non-null, skip remembered-resource restoration. The handler alone opens the explicit target. |
| `onNavigate(handler)` | Register one handler receiving `(target, AbortSignal)`; retain its cleanup. Registration does not synchronously navigate. |
| `setCurrentResource(resourceOrNull)` | Report committed selection and current label; clear during replacement, missing/unsupported selection, or no resource. Never claim another Package's identity. |
| `follow(href): void` | Send an intent, never await navigation that may destroy this frame. |
| `copyLink(resource)` | Request an own-resource Markdown copy. Returns `{ ok: true }` or `{ ok: false, error }`; no arbitrary clipboard text or destination data. |

Initial delivery waits for successful mount completion and registration. Handler completion means a committed presentation, which may be loading, pending, not-found, or unavailable; it does not wait for remote content. New navigation aborts older work. Check the signal or controller generation before asynchronous state commits. One active call and at most one latest pending target are retained. The 10-second deadline produces retry/reload feedback, not a missing-resource claim; an uncooperative handler cannot run concurrently with its replacement.

The runtime delivers a cold target once after `mount()` returns and a handler is registered. Registration may finish later within the 10-second budget. Without a handler, resource navigation reports “This Package does not support resource links.” Shell-owned About and Configuration remain available. Do not await delivery from inside `mount()`, because delivery waits for mount completion.

Copy requests allow one outstanding operation per frame and expire after 10 seconds. Disposal resolves an outstanding request as failure. Follow intents retain only the latest pending destination; neither following nor copying grants clipboard, parent-DOM, or destination-data access. A same-Package main-view link reuses the live frame; ordinary Package selection, from the address bar or Home, still remounts it.

Known metadata may remain linkable while content is pending, but an unconfirmed heading cannot. Preserve existing drafts and edit behavior. Follow/copy authority expires with the live mount, Workspace, and process generation. Clean up handlers and anchor listeners during unmount. For rendered Markdown, attach the anchor helper only after sanitization; keep editor modifier-click policy in the editor adapter. Neither rendering nor registration performs a destination lookup.

In tests, `createTestMountContext` accepts `tier` (default `"team"`) and an optional `links` implementation. By default it advertises no linking support.

## Optional CSS kit

Call `installPackageUiKit(root)` during mount. It constructs one `CSSStyleSheet` and adds it to that Shadow Root's `adoptedStyleSheets`, even when installers overlap. Keep the returned cleanup function and call it during unmount. Each cleanup is idempotent. The sheet remains until every overlapping installer has cleaned up, and cleanup preserves every unrelated adopted sheet.

```ts
import { installPackageUiKit, type PackageMountContext } from "@teamarness/package-ui-sdk";

export function mount(context: PackageMountContext): () => void {
  const cleanupKit = installPackageUiKit(context.root);
  const content = document.createElement("section");
  content.className = "teamarness-panel teamarness-stack";
  context.root.append(content);

  let unmounted = false;
  return () => {
    if (unmounted) return;
    unmounted = true;
    content.remove();
    cleanupKit();
  };
}
```

The kit publishes these opt-in classes:

| Class | Purpose |
|---|---|
| `.teamarness-control` | Common button-like control foundation |
| `.teamarness-control--primary` | Primary-action treatment, used with the control foundation |
| `.teamarness-control--secondary` | Secondary-action treatment, used with the control foundation |
| `.teamarness-field` | Vertical field-label, input, and help flow |
| `.teamarness-input` | Textual input surface |
| `.teamarness-help` | Muted field guidance |
| `.teamarness-validation` | Validation or error text |
| `.teamarness-notice` | Status or informational notice |
| `.teamarness-notice--danger` | Danger treatment, used with the notice foundation |
| `.teamarness-panel` | Grouped Package-owned surface |
| `.teamarness-stack` | Vertical flow with a standard gap |
| `.teamarness-inline` | Wrapping horizontal flow with a standard gap |
| `.teamarness-focus` | Visible `:focus-visible` outline for a custom focusable element |

### Page structure

The kit also publishes opt-in page-structure classes. Their values mirror the Shell's own screens, so a Package page can sit comfortably next to Shell settings without copying Shell CSS. Nothing applies them automatically.

| Class | Purpose |
|---|---|
| `.teamarness-page` | Page padding, with spacing between top-level blocks |
| `.teamarness-page--readable` | Readable maximum width for form and document pages, used with the page foundation |
| `.teamarness-page-header` | Page header block |
| `.teamarness-eyebrow` | Small accent label above a title |
| `.teamarness-page-title` | Page title, usually the `h1` |
| `.teamarness-page-subtitle` | Muted one-sentence summary under the title |
| `.teamarness-section` | Grouped page section surface |
| `.teamarness-section-title` | Section heading, usually an `h2` |

```html
<main class="teamarness-page teamarness-page--readable">
  <header class="teamarness-page-header">
    <h1 class="teamarness-page-title">Milestones</h1>
    <p class="teamarness-page-subtitle">Track what the team is shipping next.</p>
  </header>
  <section class="teamarness-section" aria-labelledby="current-milestone">
    <h2 class="teamarness-section-title" id="current-milestone">Current milestone</h2>
    <!-- Package-owned domain content -->
  </section>
</main>
```

The installer adds only local box sizing outside those classes. It does not select or modify Package content, and it does not install styles in `document`.

The host's `style-src` rejects runtime inline `<style>` elements and `style` attributes. The installer does not bypass that policy. It fails the Package mount if constructed stylesheets or mutable `ShadowRoot.adoptedStyleSheets` are unavailable. Do not add an inline fallback, nonce, hash, `data:` style, or `blob:` style.

## Package-owned styles

Package-owned CSS follows the same `style-src` policy. `adoptPackageStyles(root, css)` constructs one `CSSStyleSheet`, adds it to that Shadow Root's `adoptedStyleSheets`, and returns the idempotent cleanup that removes only that sheet:

```ts
import { adoptPackageStyles } from "@teamarness/package-ui-sdk";

const cleanupStyles = adoptPackageStyles(context.root, PACKAGE_STYLES);
// ... and in the unmount:
cleanupStyles();
```

Keep Package rules in their own sheet, separate from the optional kit, so ownership and cleanup remain clear.

## Package errors

`PackageClient.request` rejects with a `PackageRequestError`: the Teamarness `code`, `namespace`, `stage`, `retryable`, `recovery` and `diagnosticId` that say what Teamarness did with the failure, plus `packageError` — the Package Backend's own `code`, `retryable` and bounded `details`, forwarded unchanged — or `null` when Teamarness owns the failure.

```ts
import { describePackageError, isAbortError, isPackageRequestError, packageErrorCode } from "@teamarness/package-ui-sdk";

try {
  await client.request("example.save", payload);
} catch (error) {
  if (isAbortError(error)) return;                       // the mount went away
  if (packageErrorCode(error) === "example.storage_failed") retryLater();
  else if (isPackageRequestError(error)) show(describePackageError(error));
}
```

`packageErrorCode` returns the Package's own code or `null`; `describePackageError` returns a display sentence and never includes `details`. Treat `details` as the Package's data, not display text.

`subscribe`'s `onTerminated` is called once when a stream ends: with the Package's terminal `PackageRequestError`, or `null` when the Package completed the stream. Neither recovers the Package UI Mount by itself; a Teamarness-owned terminal stream error still does.

## Contract-typed requests

`teamarness-contract-types` generates a `PackageContractShape` from `ui-contract.json`, so the types the UI programs against and the shapes the Host validates come from one file:

```sh
teamarness-contract-types --contract ui-contract.json --out ui/src/contract.generated.ts --type-name PackageContract
```

Commit the generated module and run the same command with `--check` from `typecheck`, so a stale module fails the build. `typedPackageClient<PackageContract>(context.client)` then views the mount's client through those types. It is the same object and adds no runtime work: the Host already validates every request, response and event against the contract it admitted. What it adds is that a UI cannot name an operation, or build a payload, the contract does not describe.

## Testing a Package UI

`@teamarness/package-ui-sdk/testing` is a second entry point, outside the main export list, for a Package UI's own tests: `createTestMountContext` builds a `PackageMountContext` over a real Shadow Root, `createFakePackageClient` answers requests and subscriptions from handlers and records every call as a `RecordedCall`, and `createPackageRequestError` builds the rejection a Host would send, including a `packageError`. The fake client's `emit` delivers one event to every open subscription on an operation, and `terminate` ends them with a Package error or normally, so a UI's `onTerminated` path is testable without a Host.

`createFakePackageClient` requires the Package's own contract, `createFakePackageClient({ contract, requests, subscriptions })` with `import contract from "../../ui-contract.json"`. It checks every scripted reply against the operation's `response` schema and every emitted event against the subscription's `event` schema, as the Host does. A reply that fails, or one for an operation the contract does not describe, rejects the UI's request with `ui_contract_violation` and throws a `PackageContractViolation` that names the operation, so the test fails even when the UI catches the rejection. A test that exercises how a UI handles a malformed answer says so: wrap that handler in `deliberatelyMalformedReply(handler)`, or send the event with `emitDeliberatelyMalformed`. Handler errors are not checked.

A test that needs its own `PackageClient`, for example one that holds replies open, gets the same checks with `withContractValidation(client, contract)`. It wraps the client, refuses invalid replies the same way, and withholds invalid events with the same escalation. A test that resolves held replies itself and counts microtasks uses `createContractValidator(contract)` instead: its `reply(operation, value)` and `event(operation, value)` throw a `PackageContractViolation` synchronously.

## Copy controls

Every copy action, in the Shell and in each Package, shows the same icon. `COPY_ICON_SVG` is two overlapping rounded rectangles and `COPIED_ICON_SVG` is a check mark. Both are 24×24 stroke icons drawn in `currentColor`. `setCopyButtonContent(button, label?)` gives a button the copy icon, followed by `label` when the action keeps its text; `copyButtonMarkup(label?)` returns the same content, escaped, for string rendering. Give an icon-only button an accessible name and a `title`.

`createCopySuccessIndicator()` confirms a completed copy. `show(button, key?)` swaps that button's icon for the check mark for `COPY_SUCCESS_DURATION_MS` (2 seconds) and then restores it. Call `cancel()` when a new copy starts, and `dispose()` when the view goes away; both cancel the pending restore. A UI that re-creates its buttons calls `adopt(newButton, key)` while rendering, so the confirmation stays on the same item. Show it only after the copy succeeded, for example after `context.links.copyLink` resolves `{ ok: true }`, and keep failure text visible.

`createInlineCopyLink({ label, indicator, copy, key?, title?, current?, onResult? })` returns an icon-only copy button for a row or a heading. It needs the CSS kit. It is faint at rest and fully visible on hover, on focus, while confirming success, and when its host row has `INLINE_COPY_HOST_CLASS` and is hovered or holds focus. A click cancels any confirmation in progress, calls `copy()`, and shows the shared indicator only for `{ ok: true }`. `onResult` receives `{ ok }` for every answer, including `{ ok: false }` for a rejection, so the Package can show failure text. For a UI that re-renders before the answer, `current()` returns the button now shown for the item, and the same `key` keeps the confirmation on re-created buttons. The click does not propagate to the host row.

```ts
const copySuccess = createCopySuccessIndicator();
row.classList.add(INLINE_COPY_HOST_CLASS);
row.append(createInlineCopyLink({
  label: "Copy message link",
  indicator: copySuccess,
  key: message.id,
  copy: () => context.links?.copyLink({ target, label }),
}));
```

## Panels

`createPanelLayout` builds the same side panels in every Package (ADR 0056): zero or more left panels, one main view, and zero or more right panels. It needs the CSS kit, so call `installPackageUiKit(context.root)` first. Panels are UI only. They add nothing to the mount contract and the Shell never sees them.

```ts
import { createPanelLayout, installPackageUiKit } from "@teamarness/package-ui-sdk";

const cleanupKit = installPackageUiKit(context.root);
const layout = createPanelLayout({
  root: context.root,
  left: [{ id: "items", title: "Items", content: list, defaultWidth: 260, minWidth: 180, maxWidth: 440 }],
  main: detail,
  right: [{ id: "details", title: "Details", content: info, defaultWidth: 300, minWidth: 220, maxWidth: 480, defaultCollapsed: true }],
  state: null,
  onChange: (state) => remembered.update({ layout: state }),
});
// Later, when the remembered state arrives:
layout.restore(rememberedState?.layout);
// And in the unmount:
layout.dispose();
cleanupKit();
```

Each `PanelSpec` has an `id` (a lowercase letter, then up to 31 of `a-z`, `0-9` and `-`; `PANEL_ID_PATTERN`), a `title`, its `content`, and `defaultWidth`, `minWidth` and `maxWidth` in CSS pixels. `defaultCollapsed` and header `actions` are optional.

- **Header.** Each side panel shows its title, its header actions, and a collapse chevron.
- **Collapsed strip.** A collapsed panel becomes a 2rem strip with a vertical title. A click anywhere on the strip expands it. Focus moves between the chevron and the strip.
- **Resize handle.** A `role="separator"` handle with `aria-valuemin`, `aria-valuemax` and `aria-valuenow`. Drag it with the pointer (the handle captures the pointer). Arrow keys move the edge by `PANEL_KEY_STEP_PX` (16 px). Home or a double-click returns the default width. Widths are clamped to the panel's bounds.
- **Narrow frames.** Below `PANEL_OVERLAY_BELOW_PX` (760 px) of layout width, expanded side panels overlay the main view, resize handles hide, and Escape inside an overlay collapses it. Collapsed strips stay in place. The layout watches its own width with `ResizeObserver`.
- **Theme.** The kit styles panels with theme tokens only.

`PanelLayoutState` is plain JSON: `{ [panelId]: { width, collapsed } }`. `onChange` receives the whole state after a person collapses, expands or resizes a panel; a drag reports once, when it ends. `restore(state)` applies state that arrives after mount without calling `onChange`; unknown ids are ignored and widths are clamped. `state()` returns the current state, `setCollapsed(id, collapsed)` acts as the person would, `isOverlay()` reports the narrow mode, and `dispose()` removes the layout and its listeners. Each call is idempotent after disposal.

The Package remembers its layout in its own remembered-state operation, held in its Backend's memory. There is no host storage. A remembered-state schema for the layout in `ui-contract.json`:

```json
"panelLayout": {
  "type": "object",
  "maxProperties": 16,
  "propertyNames": { "type": "string", "pattern": "^[a-z][a-z0-9-]{0,31}$" },
  "additionalProperties": {
    "type": "object",
    "additionalProperties": false,
    "required": ["width", "collapsed"],
    "properties": {
      "width": { "type": "integer", "minimum": 0, "maximum": 4096 },
      "collapsed": { "type": "boolean" }
    }
  }
}
```

The kit's panel classes are applied by `createPanelLayout`; style Package content inside them with your own classes.

| Class | Purpose |
|---|---|
| `.teamarness-panels` | The layout row; `data-layout` is `inline` or `overlay` |
| `.teamarness-panels__main` | The main view |
| `.teamarness-panel-side` | A side panel; `data-side`, `data-panel-id` and `data-collapsed` describe it |
| `.teamarness-panel-side__header` | Title, actions and chevron |
| `.teamarness-panel-side__title` | The panel title |
| `.teamarness-panel-side__actions` | Package header controls |
| `.teamarness-panel-side__body` | The scrolling panel body |
| `.teamarness-panel-chevron` | The collapse control |
| `.teamarness-panel-strip` | The collapsed strip, with `.teamarness-panel-strip__title` |
| `.teamarness-panel-handle` | The resize separator |

## Remembered state

`createRememberedState({ load, save, debounceMs, maxBytes })` wires a Package's own remembered-state operations to a debounced, size-bounded saver. Remembering is a convenience, so no failure reaches the UI.

```ts
const remembered = createRememberedState<UiState>({
  load: async () => (await client.request("example.ui_state.get", {})).state,
  save: (state) => client.request("example.ui_state.put", { state }),
  maxBytes: 16_384,
});
const state = await remembered.load();       // null when nothing is remembered or the read failed
remembered.update({ layout: layout.state() }); // saved once changes pause
// In the unmount, before the client goes away:
await remembered.close();
```

- `load()` never rejects. It returns `null` for a failure, `null` or `undefined`.
- `update(state)` keeps only the latest state and saves it `debounceMs` after the last update (default `REMEMBERED_STATE_DEBOUNCE_MS`, 300 ms). It returns `false` and keeps the last accepted state pending when the state is larger than `maxBytes` as compact UTF-8 JSON (`rememberedStateBytes`), or after `close()`. Keep `maxBytes` within your Backend's bound.
- Saves run one at a time, in order. A failed save is ignored.
- `flush()` saves a pending state now. `close()` flushes and then ignores later updates.

Selection memory stays the Package's own. A non-null `context.links.initialTarget` still wins over a remembered selection.

## Package-owned composition

Build the Package's information architecture in Package markup. For example, this Package-owned header and secondary navigation use tokens and flow helpers without asking the Shell to interpret Package routes:

```html
<article class="teamarness-panel teamarness-stack">
  <header class="package-header teamarness-stack">
    <p class="teamarness-help">Planning</p>
    <h1>Milestones</h1>
    <nav class="teamarness-inline" aria-label="Milestone sections">
      <button class="teamarness-control teamarness-control--primary" aria-current="page">Board</button>
      <button class="teamarness-control teamarness-control--secondary">Activity</button>
    </nav>
  </header>
  <section aria-labelledby="current-milestone">
    <h2 id="current-milestone">Current milestone</h2>
    <!-- Package-owned domain content -->
  </section>
</article>
```

The Shell continues to own Workspace and Package selection, the right-pane mount, the Package UI Frame and its runtime, delivered token values, and generic mount recovery. Hiding or unmounting this UI does not suspend its Package Backend. Package UI code runs in a sandboxed frame with an opaque origin: the Shell's DOM, Tauri, browser storage, and the network are all unreachable, and `context.client`, optional own-settings navigation, and optional linking are the supported interfaces. A Shadow Root still provides style locality, not a security boundary.

### Bundled path compatibility

The [Package author guide](https://github.com/learn-ai-engineering/teamarness/blob/main/docs/package-author-guide.md#internal-link-author-contract) lists the stable bundled paths. Ticket, Document, and Snapshot IDs are full 64-character lowercase hexadecimal Record IDs; Channel and Message IDs are 32-character lowercase hexadecimal IDs. Only Documents accepts a fragment. Public Port result shapes are unchanged; Provider guides explain construction from existing IDs.

An exact Snapshot address never means latest, a root default, or a local Draft. Reporting a local revision requires its own confirmed history `snapshotId`. Clear uncertain publication and unshared-head selections rather than borrowing an older publication. Following never implicitly restores removed bytes. A legacy UI without a handler still mounts and keeps its Shell-owned About and Configuration links; resource navigation explains unsupported handling.
