// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext, useContext, useLayoutEffect, useSyncExternalStore } from "react";
import type { NativeHandler } from "@/lib/nativeWorkspace";

export interface ChatGroup {
  id: string;
  title: string;
  collapsed: boolean;
  ids: string[];
}

interface ChatList {
  groups: ChatGroup[];
  filter: string;
  filters: { value: string; label: string }[];
  loading: boolean;
  more: boolean;
  ready: boolean;
}

interface ChatRow {
  id: string;
  title: string;
  subtitle: string;
  updated?: number;
  selected: boolean;
  pinned: boolean;
  archived: boolean;
  canPin: boolean;
  canArchive: boolean;
  canManage: boolean;
  depth: number;
  expanded?: boolean;
  status?: string;
}

interface Meter {
  label: string;
  percent: number;
  age: string | null;
}

interface Binding<T> {
  state: T;
  handle: NativeHandler;
}

// One per authenticated workbench. Callbacks stay with the mounted React owners.
// Only display changes invalidate the dock's snapshot, never callback identity.
export function createNavigationBindings() {
  let version = 0;
  const listeners = new Set<() => void>();
  return {
    list: new Map<string, Binding<ChatList>>(),
    rows: new Map<string, Binding<ChatRow>>(),
    usage: new Map<string, Binding<{ meters: Meter[]; open: boolean }>>(),
    bell: new Map<string, Binding<{ unread: number; open: boolean }>>(),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => version,
    changed() {
      version++;
      for (const listener of listeners) listener();
    },
  };
}

export type NavigationBindings = ReturnType<typeof createNavigationBindings>;
export const NavigationContext = createContext<NavigationBindings | null>(null);
export const NavigationHeader = createContext(false);

const subscribeNone = () => () => {};
const empty = () => 0;

export function useNavigationBindings() {
  const bindings = useContext(NavigationContext);
  useSyncExternalStore(bindings?.subscribe ?? subscribeNone, bindings?.snapshot ?? empty, empty);
  return bindings;
}

function useRegistration<T>(
  map: Map<string, Binding<T>> | undefined,
  id: string | null,
  state: T,
  handle: NativeHandler,
) {
  const bindings = useContext(NavigationContext);
  useLayoutEffect(() => {
    if (!map || !id || !bindings) return;
    return () => {
      if (map.delete(id)) bindings.changed();
    };
  }, [map, id, bindings]);
  useLayoutEffect(() => {
    if (!map || !id || !bindings) return;
    const previous = map.get(id);
    map.set(id, { state, handle });
    if (!previous || JSON.stringify(previous.state) !== JSON.stringify(state)) bindings.changed();
  });
}

export function useNativeChatList(state: ChatList, handle: NativeHandler) {
  useRegistration(useContext(NavigationContext)?.list, "chats", state, handle);
}

export function useNativeChatRow(state: ChatRow, handle: NativeHandler) {
  useRegistration(useContext(NavigationContext)?.rows, state.id, state, handle);
}

export function useNativeNavigationUsage(
  conversation: string | null,
  meters: Meter[],
  open: boolean,
  show: () => void,
) {
  const bindings = useContext(NavigationContext);
  useRegistration(
    bindings?.usage,
    useContext(NavigationHeader) ? conversation : null,
    {
      meters: bindings ? meters.map(({ label, percent, age }) => ({ label, percent, age })) : [],
      open,
    },
    () => {
      if (!conversation || open) return false;
      show();
      return true;
    },
  );
}

export function useNativeNavigationBell(unread: number, open: boolean, show: () => void) {
  useRegistration(
    useContext(NavigationContext)?.bell,
    useContext(NavigationHeader) ? "bell" : null,
    { unread, open },
    () => {
      if (open) return false;
      show();
      return true;
    },
  );
}
