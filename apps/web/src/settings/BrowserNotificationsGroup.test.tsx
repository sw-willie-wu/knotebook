import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { jsonResponse, stubNotificationFetch } from "@/test/notification-fixtures";
import { fakeSubscription, installFakePush, PUSH_KEY_A, type FakePush } from "@/test/push-fixtures";
import { readPushEnabled, writePushEnabled } from "@/lib/push-device";
import { BrowserNotificationsGroup } from "./BrowserNotificationsGroup";

const SETTINGS = "/api/push/settings";
const PUT = "PUT /api/push/subscription";
const PATCH = "PATCH /api/push/settings";
const SETTINGS_BODY = { available: true, publicKey: PUSH_KEY_A, agentNotifications: false };
const SWITCH = "Show notifications on this device";
const AGENT_SWITCH = "Also notify me about comments for my agents";

let fake: FakePush;
let requestPermission: ReturnType<typeof vi.fn>;
let calls: { method: string; url: string }[];
let callsAtRequest: number | undefined;
let bodies: { key: string; body: unknown }[];

function install(
  options: { permission?: NotificationPermission; subscription?: ReturnType<typeof fakeSubscription> | null; secure?: boolean } = {},
  routes: Parameters<typeof stubNotificationFetch>[0] = {},
) {
  fake = installFakePush({ permission: options.permission ?? "default", subscription: options.subscription ?? null, secure: options.secure });
  const registration = navigator.serviceWorker.getRegistration("/");
  Object.assign(navigator.serviceWorker, { register: vi.fn(() => Promise.resolve({})), ready: registration });
  requestPermission = vi.fn(() => {
    callsAtRequest = calls.length;
    fake.state.permission = "granted";
    return Promise.resolve("granted");
  });
  Object.assign(Notification, { requestPermission });
  bodies = [];
  const record = (key: string, response: Response) => (init?: RequestInit) => {
    bodies.push({ key, body: JSON.parse(String(init?.body ?? "null")) });
    return response;
  };
  calls = stubNotificationFetch({
    [SETTINGS]: jsonResponse(SETTINGS_BODY),
    [PUT]: record(PUT, jsonResponse({ bound: true })),
    [PATCH]: record(PATCH, jsonResponse({ ...SETTINGS_BODY, agentNotifications: true })),
    ...routes,
  });
}

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <BrowserNotificationsGroup userId="u-alice" />
    </QueryClientProvider>,
  );
}

const settled = async () => {
  await import("@/lib/push-runtime");
  await new Promise((resolve) => setTimeout(resolve, 50));
};
const mainSwitch = () => screen.findByRole("switch", { name: SWITCH });
const enabledSwitch = async () => {
  const sw = await mainSwitch();
  await waitFor(() => expect(sw).not.toBeDisabled());
  return sw;
};

beforeEach(async () => {
  localStorage.clear();
  callsAtRequest = undefined;
  await i18n.changeLanguage("en");
});
afterEach(() => {
  fake?.restore();
  vi.unstubAllGlobals();
});

describe("BrowserNotificationsGroup", () => {
  it("renders an unchecked, operable switch when nothing has been set up", async () => {
    install();
    mount();
    const sw = await mainSwitch();
    expect(sw).toHaveAttribute("aria-checked", "false");
    await waitFor(() => expect(sw).not.toBeDisabled());
  });

  it("turning on calls requestPermission before any request, then subscribes and binds", async () => {
    install();
    mount();
    await waitFor(() => expect(calls.some((c) => c.url === SETTINGS)).toBe(true));
    await settled();
    const before = calls.length;
    fireEvent.click(await enabledSwitch());
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(callsAtRequest).toBe(before);
    await waitFor(() => expect(calls.some((c) => `${c.method} ${c.url}` === PUT)).toBe(true));
    await waitFor(() => expect(screen.getByRole("switch", { name: SWITCH })).toHaveAttribute("aria-checked", "true"));
    expect(readPushEnabled("u-alice")).toBe(true);
  });

  it("shows the failure line in the group when turning on fails", async () => {
    install({}, { [PUT]: jsonResponse({ bound: false }) });
    mount();
    fireEvent.click(await enabledSwitch());
    expect(await screen.findByText("Notifications couldn't be changed.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: SWITCH })).toHaveAttribute("aria-checked", "false");
  });

  it("turning off sends enabled:false and unsubscribes", async () => {
    const sub = fakeSubscription({ key: PUSH_KEY_A });
    install({ permission: "granted", subscription: sub });
    writePushEnabled("u-alice", true);
    mount();
    const sw = await mainSwitch();
    await waitFor(() => expect(sw).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(sw);
    await waitFor(() => expect(sub.unsubscribe).toHaveBeenCalled());
    expect(bodies.some((b) => b.key === PUT && (b.body as { enabled: boolean }).enabled === false)).toBe(true);
    expect(readPushEnabled("u-alice")).toBe(false);
    await waitFor(() => expect(screen.getByRole("switch", { name: SWITCH })).toHaveAttribute("aria-checked", "false"));
  });

  it("denied disables the switch and explains how to re-allow", async () => {
    install({ permission: "denied" });
    mount();
    const sw = await mainSwitch();
    expect(sw).toBeDisabled();
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(await screen.findByText(/Allow them in your browser's site settings/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: SWITCH })).toBeDisabled();
  });

  it("the flag without a subscription shows the re-enable line and stays operable", async () => {
    install({ permission: "granted", subscription: null });
    writePushEnabled("u-alice", true);
    mount();
    const sw = await mainSwitch();
    await waitFor(() => expect(screen.getByText("Notifications were turned off on this device. Turn them on again.")).toBeInTheDocument());
    expect(sw).not.toBeDisabled();
    expect(sw).toHaveAttribute("aria-checked", "false");
  });

  it("an insecure context says it needs HTTPS", async () => {
    install({ secure: false });
    mount();
    await mainSwitch();
    expect(await screen.findByText("Browser notifications need this site to be served over HTTPS.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: SWITCH })).toBeDisabled();
  });

  it("shows no explanation when everything is fine (control for the reason lines)", async () => {
    install();
    mount();
    await mainSwitch();
    await settled();
    for (const text of [/HTTPS/, /Home Screen/, /can't show notifications/, /blocked for this site/, /turned off on this device/]) {
      expect(screen.queryByText(text)).not.toBeInTheDocument();
    }
  });

  it("the agent switch sends the PATCH and does not depend on the device switch", async () => {
    install({ permission: "denied" });
    mount();
    const agent = await screen.findByRole("switch", { name: AGENT_SWITCH });
    expect(agent).not.toBeDisabled();
    expect(screen.getByText("Applies to all your devices.")).toBeInTheDocument();
    fireEvent.click(agent);
    await waitFor(() => expect(bodies).toContainEqual({ key: PATCH, body: { agentNotifications: true } }));
    await waitFor(() => expect(screen.getByRole("switch", { name: AGENT_SWITCH })).toHaveAttribute("aria-checked", "true"));
  });

  it("shows the failure line when the agent switch update fails", async () => {
    install({}, { [PATCH]: jsonResponse({ error: "x" }, 500) });
    mount();
    expect(screen.queryByText("Notifications couldn't be changed.")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("switch", { name: AGENT_SWITCH }));
    expect(await screen.findByText("Notifications couldn't be changed.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: AGENT_SWITCH })).toHaveAttribute("aria-checked", "false");
  });

  it("a failed settings request reads as the site being off, not the browser", async () => {
    install({}, { [SETTINGS]: jsonResponse({ error: "x" }, 500) });
    mount();
    expect(await screen.findByText("Browser notifications aren't available on this site.")).toBeInTheDocument();
    expect(screen.queryByText(/This browser can't/)).not.toBeInTheDocument();
  });

  it("an unsupported browser keeps the browser wording", async () => {
    install();
    Reflect.deleteProperty(globalThis, "PushManager");
    mount();
    expect(await screen.findByText("This browser can't show notifications from knotebook.")).toBeInTheDocument();
    expect(screen.queryByText(/aren't available on this site/)).not.toBeInTheDocument();
  });

  it("does not render the agent switch when the server has no push", async () => {
    install({}, { [SETTINGS]: jsonResponse({ available: false, publicKey: null, agentNotifications: false }) });
    mount();
    // Positive control: the main switch (disabled, server off) proves the runtime and settings have loaded.
    const sw = await mainSwitch();
    await waitFor(() => expect(sw).toBeDisabled());
    expect(await screen.findByText("Browser notifications aren't available on this site.")).toBeInTheDocument();
    expect(screen.queryByText(/This browser can't/)).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: AGENT_SWITCH })).not.toBeInTheDocument();
  });

  it("re-reads the permission on focus", async () => {
    install({ permission: "denied" });
    mount();
    expect(await mainSwitch()).toBeDisabled();
    fake.state.permission = "default";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.getByRole("switch", { name: SWITCH })).not.toBeDisabled());
    expect(screen.queryByText(/blocked for this site/)).not.toBeInTheDocument();
  });

  it("re-reads on visibilitychange", async () => {
    install({ permission: "denied" });
    mount();
    expect(await mainSwitch()).toBeDisabled();
    fake.state.permission = "default";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.getByRole("switch", { name: SWITCH })).not.toBeDisabled());
  });
});
