// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { mobileChatAllowed } from "./host";
import { workspaceTransport } from "./nativeBridge";
import { randomUUID } from "./randomUUID";

const surfaces = ["navigation", "composer", "transcript", "model", "approval", "settings"] as const;
export type NativeSurface = (typeof surfaces)[number];
export interface NativeAction {
  type: string;
  id?: string;
  value?: string;
  detail?: string;
  index?: number;
}
export type NativeHandler = (action: NativeAction) => boolean | Promise<boolean>;
type Transport = NonNullable<ReturnType<typeof workspaceTransport>>;
interface Owner {
  scope: string;
  state: object;
  handle: NativeHandler;
  anchor?: HTMLElement;
  invalid?: boolean;
}
interface Offer {
  owner: Owner;
  token: string;
  last: string;
  geometry: string;
  active: boolean;
}

const subscribers = new Set<() => void>();
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}
function notify() {
  for (const listener of subscribers) listener();
}

const sizeLimit = 2 * 1024 * 1024;
const readyRetryDelays = [250, 750, 2000];
const encoder = new TextEncoder();
const modalSelector = [
  '[role="dialog"][aria-modal="true"]',
  '[data-slot="dialog-content"][data-state="open"]',
  '[role="alertdialog"]',
  "dialog[open]",
  '[data-radix-popper-content-wrapper] > [data-state="open"]:not([hidden])',
  '[role="menu"][data-state="open"]',
].join(",");

function affectsOverlay(change: MutationRecord) {
  if (change.type === "attributes") {
    return change.target instanceof Element && change.target.matches(modalSelector);
  }
  for (const node of change.addedNodes) {
    if (
      node instanceof Element &&
      (node.matches(modalSelector) || node.querySelector(modalSelector))
    )
      return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAction(value: unknown): value is NativeAction {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    value.type.length > 0 &&
    ["id", "value", "detail"].every(
      (k) => value[k] === undefined || typeof value[k] === "string",
    ) &&
    (value.index === undefined || Number.isSafeInteger(value.index))
  );
}

function composerShell(surface: NativeSurface, anchor: HTMLElement) {
  return surface === "composer" ? anchor.closest(".app-shell[data-ios-native]") : null;
}

function measure(surface: NativeSurface, anchor: HTMLElement, active: boolean) {
  if (!anchor.isConnected || window.innerWidth <= 0) return null;
  const { left, top, width, height } = anchor.getBoundingClientRect();
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  if (left + width <= 0 || top + height <= 0 || left >= window.innerWidth) return null;
  // WebKit can shrink before the keyboard viewport reaches the shell. Keep
  // an accepted editor while its anchor still intersects that same layout.
  const shell = composerShell(surface, anchor)?.getBoundingClientRect();
  if (shell) {
    const visible =
      shell.width > 0 &&
      shell.height > 0 &&
      shell.right > 0 &&
      shell.left < window.innerWidth &&
      shell.bottom > 0 &&
      shell.top < window.innerHeight;
    if (!visible || left + width <= shell.left || left >= shell.right) return null;
    if (top + height <= shell.top || top >= shell.bottom) return null;
  }
  if (top >= window.innerHeight && !(active && shell)) return null;
  return { x: left, y: top, width, height, viewportWidth: window.innerWidth };
}

// The active, authenticated React tree owns every callback. The shell can
// address only its current offers, never a URL, a store or an arbitrary API.
class Workspace {
  readonly epoch = randomUUID();
  ready = false;
  readonly owners = new Map<NativeSurface, Set<Owner>>();
  readonly offers = new Map<NativeSurface, Offer>();
  private transport: Transport;
  private unlisten?: () => void;
  private readyTimer?: number;
  private frame = 0;
  private modal = false;
  private suspensions = 0;
  private suspended = false;
  private lastCommand = 0;
  private readonly dirty = new Set<NativeSurface>();
  private observer?: MutationObserver;

  constructor(transport: Transport) {
    this.transport = transport;
  }

  start(viewer?: string) {
    this.unlisten = this.transport.listen(this.receive);
    if (viewer) this.transport.viewer?.(viewer);
    this.requestReady();
    window.addEventListener("resize", this.schedule);
    window.addEventListener("scroll", this.onScroll, true);
    window.visualViewport?.addEventListener("resize", this.schedule);
    this.observer = new MutationObserver((changes) => {
      // Avoid scanning the whole transcript for each token that streams in.
      if (this.modal || changes.some(affectsOverlay)) this.checkModals();
    });
    this.observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-modal", "open", "data-state", "hidden"],
    });
    this.checkModals();
  }

  // Only the handshake is safe to repeat. A bridge can also reply synchronously.
  private requestReady(attempt = 0) {
    if (current !== this || this.ready) return;
    const delay = readyRetryDelays[attempt];
    if (delay !== undefined) {
      this.readyTimer = window.setTimeout(() => this.requestReady(attempt + 1), delay);
    }
    if (attempt === 0 || mobileChatAllowed()) this.post({ kind: "ready" });
  }

  stop() {
    window.clearTimeout(this.readyTimer);
    this.ready = false;
    this.post({ kind: "end" });
    try {
      this.transport.viewer?.(null);
    } catch {
      console.warn("Could not clear the iOS viewer.");
    }
    try {
      this.unlisten?.();
    } catch {
      console.warn("Could not unregister the old iOS workspace.");
    }
    this.observer?.disconnect();
    window.removeEventListener("resize", this.schedule);
    window.removeEventListener("scroll", this.onScroll, true);
    window.visualViewport?.removeEventListener("resize", this.schedule);
    if (this.frame) cancelAnimationFrame(this.frame);
    this.offers.clear();
    this.owners.clear();
    notify();
  }

  private onScroll = (event: Event) => {
    for (const { owner } of this.offers.values()) {
      if (owner.anchor && event.target instanceof Node && event.target.contains(owner.anchor)) {
        this.schedule();
        return;
      }
    }
  };

  private checkModals = () => {
    const modal = Array.from(document.querySelectorAll(modalSelector)).some(
      (node) =>
        !node.closest('[data-state="closed"],[data-native-workspace-fallback]') &&
        node.getClientRects().length > 0,
    );
    if (modal === this.modal) return;
    this.modal = modal;
    this.updateSuspension();
  };

  suspend() {
    this.suspensions++;
    this.updateSuspension();
    return () => {
      this.suspensions--;
      this.updateSuspension();
    };
  }

  private updateSuspension() {
    const next = this.suspensions > 0 || this.modal;
    if (!this.ready || this.suspended === next) return;
    this.suspended = next;
    this.post({ kind: "suspend", suspended: next });
    notify();
    this.schedule();
  }

  update(surface: NativeSurface) {
    this.dirty.add(surface);
    this.schedule();
  }

  schedule = () => {
    if (!this.ready || this.frame || this.suspended) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.suspended) return;
      for (const surface of surfaces) this.publish(surface, this.dirty.delete(surface));
    });
  };

  private post(packet: Record<string, unknown>) {
    return this.write(JSON.stringify({ v: 1, epoch: this.epoch, ...packet }));
  }

  private write(json: string) {
    try {
      if (json.length > sizeLimit || encoder.encode(json).byteLength > sizeLimit) return false;
      this.transport.post(json);
      return true;
    } catch {
      console.warn("Native workspace unavailable. Keeping web controls.");
      return false;
    }
  }

  private withdraw(surface: NativeSurface) {
    const offered = this.offers.get(surface);
    if (!offered) return;
    this.offers.delete(surface);
    this.post({ kind: "remove", surface, token: offered.token });
    if (offered.active) notify();
  }

  bind(surface: NativeSurface, owner: Owner) {
    let current = this.owners.get(surface);
    if (!current) this.owners.set(surface, (current = new Set()));
    current.add(owner);
    if (current.size !== 1) this.withdraw(surface);
    const observer =
      owner.anchor && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(this.schedule)
        : null;
    if (owner.anchor && observer) {
      observer.observe(owner.anchor);
      const shell = composerShell(surface, owner.anchor);
      if (shell) observer.observe(shell);
    }
    this.update(surface);
    return () => {
      observer?.disconnect();
      current.delete(owner);
      if (this.offers.get(surface)?.owner === owner) this.withdraw(surface);
      this.update(surface);
    };
  }

  private publish(surface: NativeSurface, dirty: boolean) {
    const owners = this.owners.get(surface);
    if (owners?.size !== 1) return this.withdraw(surface);
    const owner = owners.values().next().value;
    if (!owner || (!dirty && (!owner.anchor || owner.invalid))) return;
    const previous = this.offers.get(surface);
    const frame = owner.anchor ? measure(surface, owner.anchor, !!previous?.active) : undefined;
    if (frame === null) return this.withdraw(surface);
    const geometry = frame ? JSON.stringify(frame) : "";
    if (!dirty && previous?.geometry === geometry) return;
    const token = previous?.token ?? randomUUID();
    let last: string;
    try {
      last = JSON.stringify({
        v: 1,
        epoch: this.epoch,
        kind: "offer",
        surface,
        scope: owner.scope,
        token,
        state: owner.state,
        frame,
      });
    } catch {
      owner.invalid = true;
      return this.withdraw(surface);
    }
    if (last === previous?.last) return;
    // Install first because an embedded test host can acknowledge synchronously.
    this.offers.set(surface, { owner, token, last, geometry, active: previous?.active ?? false });
    owner.invalid = !this.write(last);
    if (owner.invalid) {
      if (!previous) this.offers.delete(surface);
      else this.withdraw(surface);
    }
  }

  isActive(surface: NativeSurface, owner?: Owner) {
    const offer = this.offers.get(surface);
    return !!offer?.active && (!owner || offer.owner === owner) && !this.suspended;
  }

  async dispatch(surface: NativeSurface, action: NativeAction) {
    const offer = this.offers.get(surface);
    if (!offer || !this.isActive(surface) || !isAction(action)) return false;
    // The foreground permission probe can run while React is still mounted.
    if (action.type !== "dismiss" && !mobileChatAllowed()) return false;
    if (offer.owner.anchor && !measure(surface, offer.owner.anchor, offer.active)) {
      if (surface === "composer") this.withdraw(surface);
      return false;
    }
    try {
      return (await offer.owner.handle(action)) === true;
    } catch {
      console.warn("Could not complete the native workspace action.");
      return false;
    }
  }

  private receive = async (packet: unknown): Promise<boolean> => {
    if (!isRecord(packet) || packet.epoch !== this.epoch || packet.v !== 1 || current !== this)
      return false;
    if (packet.kind === "ready") {
      if (this.ready) return true;
      window.clearTimeout(this.readyTimer);
      this.ready = true;
      this.updateSuspension();
      notify();
      this.schedule();
      return true;
    }
    const surface = packet.surface as NativeSurface;
    const offer = this.offers.get(surface);
    if (!this.ready || !offer || packet.token !== offer.token) return false;
    if (packet.kind === "accept") {
      const active = packet.accepted === true;
      if (offer.active !== active) {
        offer.active = active;
        notify();
      }
      return true;
    }
    if (
      packet.kind !== "action" ||
      typeof packet.serial !== "number" ||
      !Number.isSafeInteger(packet.serial) ||
      packet.serial <= this.lastCommand ||
      !isAction(packet.action)
    )
      return false;
    this.lastCommand = packet.serial;
    return this.dispatch(surface, packet.action);
  };
}

let current: Workspace | undefined;
const getActiveWorkspace = () => (current?.ready ? current : undefined);

export function startNativeWorkspace(viewer?: string) {
  const transport = workspaceTransport();
  if (!transport || current) return;
  let session: Workspace | undefined;
  function disconnect() {
    if (!session) return;
    if (current === session) current = undefined;
    session.stop();
    session = undefined;
  }
  const connect = () => {
    if (current || session) return false;
    try {
      session = new Workspace(transport);
      current = session;
      session.start(viewer);
      return true;
    } catch {
      console.warn("The iOS shell could not start. Keeping web controls.");
    }
    disconnect();
    return false;
  };
  if (!connect()) return;
  const restore = (event: PageTransitionEvent) => {
    if (event.persisted) connect();
  };
  window.addEventListener("pagehide", disconnect);
  window.addEventListener("pageshow", restore);
  return () => {
    window.removeEventListener("pagehide", disconnect);
    window.removeEventListener("pageshow", restore);
    disconnect();
  };
}

function useWorkspace() {
  return useSyncExternalStore(subscribe, getActiveWorkspace, getActiveWorkspace);
}

export function useNativeAvailable() {
  return useWorkspace() !== undefined;
}

export function useNativeActive(surface: NativeSurface) {
  const active = () => current?.isActive(surface) ?? false;
  return useSyncExternalStore(subscribe, active, active);
}

export function useNativeSurface(
  surface: NativeSurface,
  scope: string | null,
  state: object | null,
  handle: NativeHandler,
  anchor?: HTMLElement | null,
) {
  const session = useWorkspace();
  const binding = useRef<Owner | null>(null);
  const enabled = !!(session && scope && state && anchor !== null);
  const active = () =>
    !!(
      enabled &&
      binding.current &&
      binding.current.scope === scope &&
      session?.isActive(surface, binding.current)
    );
  const owned = useSyncExternalStore(subscribe, active, active);
  useLayoutEffect(() => {
    if (!session || !scope || !enabled) return;
    const owner: Owner = { scope, state: {}, handle: () => false, anchor: anchor ?? undefined };
    binding.current = owner;
    const release = session.bind(surface, owner);
    return () => {
      binding.current = null;
      release();
    };
  }, [surface, scope, session, enabled, anchor]);
  useLayoutEffect(() => {
    const owner = binding.current;
    if (!owner || !state) return;
    const changed = owner.state !== state;
    owner.state = state;
    owner.handle = handle;
    if (changed) session?.update(surface);
  });
  return owned;
}

export function useNativeSuspension(suspended: boolean) {
  const session = useWorkspace();
  useLayoutEffect(() => (suspended ? session?.suspend() : undefined), [session, suspended]);
}

export async function dispatchNativeAction(
  surface: NativeSurface,
  action: NativeAction,
): Promise<boolean> {
  return current?.dispatch(surface, action) ?? false;
}
