// Modified for Triune.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getNotificationPermission,
  isNotificationSupported,
  requestNotificationPermission,
  showCompletionNotification,
  showNotification,
} from "./browserNotifications";

// A controllable stand-in for the global Notification constructor.
// `instances` captures each created notification so tests can assert on
// title/options and fire the onclick handler.
interface FakeNotification {
  title: string;
  options?: NotificationOptions;
  onclick: (() => void) | null;
  close: () => void;
}

let instances: FakeNotification[] = [];

function installNotification(
  permission: NotificationPermission,
  requestImpl?: typeof Notification.requestPermission,
): void {
  const ctor = vi.fn(function (
    this: FakeNotification,
    title: string,
    options?: NotificationOptions,
  ) {
    this.title = title;
    this.options = options;
    this.onclick = null;
    this.close = vi.fn();
    instances.push(this);
  }) as unknown as typeof Notification;
  (ctor as unknown as { permission: NotificationPermission }).permission = permission;
  (ctor as unknown as { requestPermission: unknown }).requestPermission =
    requestImpl ?? vi.fn().mockResolvedValue(permission);
  vi.stubGlobal("Notification", ctor);
}

beforeEach(() => {
  instances = [];
});

describe("showCompletionNotification", () => {
  // TRIUNE-FULL-AUDIT-e5c4f65c2985d9
  it.skip.each(["granted", "denied"] as const)(
    "reports the result with %s site permission",
    async (permission) => {
      installNotification(permission);
      await expect(showCompletionNotification({ title: "Done" })).resolves.toBe(
        permission === "granted",
      );
    },
  );

  // TRIUNE-FULL-AUDIT-4698beaf269588
  it.skip.each([true, false])("returns the native delivery result (%s)", async (shown) => {
    installNotification("granted");
    const notify = vi.fn().mockResolvedValue(shown);
    vi.stubGlobal("omnigentDesktop", { kind: "electron", notify });
    await expect(showCompletionNotification({ title: "Done", navigatePath: "/c/a" })).resolves.toBe(
      shown,
    );
    expect(notify).toHaveBeenCalledWith({ title: "Done", navigatePath: "/c/a", completion: true });
    expect(instances).toHaveLength(0);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("isNotificationSupported", () => {
  // TRIUNE-FULL-AUDIT-48dcffd24c97fb
  it.skip("returns true when the Notification API is present", () => {
    installNotification("default");
    expect(isNotificationSupported()).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-fdc8fe4a152921
  it.skip("returns false when the Notification API is absent", () => {
    vi.stubGlobal("Notification", undefined);
    expect(isNotificationSupported()).toBe(false);
  });
});

describe("getNotificationPermission", () => {
  // TRIUNE-FULL-AUDIT-2a5720e11c4160
  it.skip("returns the current permission when supported", () => {
    installNotification("granted");
    expect(getNotificationPermission()).toBe("granted");
  });

  // TRIUNE-FULL-AUDIT-4ba0d42d231a27
  it.skip("returns null when unsupported", () => {
    vi.stubGlobal("Notification", undefined);
    expect(getNotificationPermission()).toBeNull();
  });
});

describe("requestNotificationPermission", () => {
  // TRIUNE-FULL-AUDIT-6bebe5381f0dbf
  it.skip("returns null when unsupported", async () => {
    vi.stubGlobal("Notification", undefined);
    expect(await requestNotificationPermission()).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-427e16420365a3
  it.skip("uses the promise form when requestPermission takes no args", async () => {
    const promiseForm = vi.fn().mockResolvedValue("granted");
    installNotification("default", promiseForm as unknown as typeof Notification.requestPermission);
    expect(await requestNotificationPermission()).toBe("granted");
    expect(promiseForm).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-c84ffc2df5e797
  it.skip("adapts the legacy callback form (Safari) to a promise", async () => {
    // A one-arg requestPermission signals the callback form.
    const callbackForm = vi.fn((cb: (p: NotificationPermission) => void) => cb("denied"));
    installNotification(
      "default",
      callbackForm as unknown as typeof Notification.requestPermission,
    );
    expect(await requestNotificationPermission()).toBe("denied");
  });
});

describe("showNotification", () => {
  // TRIUNE-FULL-AUDIT-b8a3d19607ee68
  it.skip("creates a notification with title, body, and tag when granted", () => {
    installNotification("granted");
    const result = showNotification({ title: "My Session", body: "Done", tag: "t1" });
    expect(result).not.toBeNull();
    expect(instances).toHaveLength(1);
    expect(instances[0].title).toBe("My Session");
    expect(instances[0].options).toMatchObject({ body: "Done", tag: "t1" });
  });

  // TRIUNE-FULL-AUDIT-ed0bd5017e07bc
  it.skip("returns null and shows nothing when permission is not granted", () => {
    installNotification("default");
    expect(showNotification({ title: "X" })).toBeNull();
    expect(instances).toHaveLength(0);
  });

  // TRIUNE-FULL-AUDIT-f452bb606e1b2e
  it.skip("returns null when unsupported", () => {
    vi.stubGlobal("Notification", undefined);
    expect(showNotification({ title: "X" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-81277cc4ee8d56
  it.skip("returns null (no throw) when the constructor is illegal on this platform", () => {
    // Mobile Chrome / Android expose `Notification` as a function and report
    // permission "granted", yet `new Notification()` throws "Illegal
    // constructor" (the API is service-worker-only there). showNotification is
    // called from a React effect, so a rethrow would trip the page's error
    // boundary — it must degrade to a no-op instead.
    const throwingCtor = vi.fn(() => {
      throw new TypeError("Failed to construct 'Notification': Illegal constructor.");
    }) as unknown as typeof Notification;
    (throwingCtor as unknown as { permission: NotificationPermission }).permission = "granted";
    vi.stubGlobal("Notification", throwingCtor);
    let result: Notification | null = null;
    expect(() => {
      result = showNotification({ title: "X", body: "done" });
    }).not.toThrow();
    expect(result).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-8b4f0fb70cad29
  it.skip("focuses, runs onClick, and closes when clicked", () => {
    installNotification("granted");
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const onClick = vi.fn();
    showNotification({ title: "X", onClick });
    instances[0].onclick?.();
    expect(focus).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledOnce();
    expect(instances[0].close).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-247f3c86f282c4
  it.skip("hands off to the native shell (with navigatePath) instead of a web toast", () => {
    // Under the Electron shell, showNotification routes to the OS notification
    // and forwards navigatePath (not the onClick closure, which can't cross
    // IPC) so the shell can open the conversation on click. No web toast.
    installNotification("granted");
    const electronNotify = vi.fn().mockResolvedValue(true);
    (window as unknown as Record<string, unknown>).omnigentDesktop = {
      kind: "electron",
      setBadgeCount: vi.fn(),
      notify: electronNotify,
    };
    try {
      const result = showNotification({ title: "X", body: "done", navigatePath: "/c/a" });
      expect(result).toBeNull();
      expect(instances).toHaveLength(0);
      expect(electronNotify).toHaveBeenCalledWith({
        title: "X",
        body: "done",
        navigatePath: "/c/a",
      });
    } finally {
      delete (window as unknown as Record<string, unknown>).omnigentDesktop;
    }
  });
});
