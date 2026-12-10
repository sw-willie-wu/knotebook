import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import i18n from "@/i18n";
import { jsonResponse, notificationPage, stubNotificationFetch } from "@/test/notification-fixtures";
import { installFakePush, PUSH_KEY_A, type FakePush } from "@/test/push-fixtures";
import { readPushAnswered } from "@/lib/push-device";
import { NotificationsPanel } from "./NotificationsPanel";
import { PushPromptCard } from "./PushPromptCard";

const SETTINGS = "/api/push/settings";
const PUT = "PUT /api/push/subscription";
const SETTINGS_BODY = { available: true, publicKey: PUSH_KEY_A, agentNotifications: false };

let fake: FakePush;
let requestPermission: ReturnType<typeof vi.fn>;
let calls: { method: string; url: string }[];
let callsAtRequest: number | undefined;

function install(permission: NotificationPermission = "default", routes: Parameters<typeof stubNotificationFetch>[0] = {}) {
  fake = installFakePush({ permission });
  const registration = navigator.serviceWorker.getRegistration("/");
  Object.assign(navigator.serviceWorker, { register: vi.fn(() => Promise.resolve({})), ready: registration });
  requestPermission = vi.fn(() => {
    callsAtRequest = calls.length;
    return Promise.resolve("granted");
  });
  Object.assign(Notification, { requestPermission });
  calls = stubNotificationFetch({
    [SETTINGS]: jsonResponse(SETTINGS_BODY),
    [PUT]: jsonResponse({ bound: true }),
    "/api/notifications?limit=30": jsonResponse(notificationPage([])),
    "POST /api/notifications/seen": jsonResponse(null, 204),
    ...routes,
  });
}

function wrap(children: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

const settled = async () => {
  await import("@/lib/push-runtime");
  await new Promise((resolve) => setTimeout(resolve, 50));
};
const settingsCalls = () => calls.filter((c) => c.url === SETTINGS).length;

beforeEach(async () => {
  localStorage.clear();
  callsAtRequest = undefined;
  await i18n.changeLanguage("en");
});
afterEach(() => {
  fake?.restore();
  vi.unstubAllGlobals();
});

describe("PushPromptCard", () => {
  it("asks the question with both buttons when every condition holds", async () => {
    install();
    render(wrap(<PushPromptCard userId="u-alice" />));
    expect(await screen.findByText("Show notifications in your browser?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "No thanks" })).toBeInTheDocument();
  });

  it("calls requestPermission before any request is sent from the click", async () => {
    install();
    render(wrap(<PushPromptCard userId="u-alice" />));
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect(requestPermission).toHaveBeenCalledTimes(1);
    const before = calls.length;
    expect(callsAtRequest).toBe(before);
    await waitFor(() => expect(calls.some((c) => `${c.method} ${c.url}` === PUT)).toBe(true));
    await waitFor(() => expect(screen.queryByText("Show notifications in your browser?")).not.toBeInTheDocument());
    expect(readPushAnswered("u-alice")).toBe(true);
  });

  it("No thanks hides the card and remembers the answer", async () => {
    install();
    render(wrap(<PushPromptCard userId="u-alice" />));
    fireEvent.click(await screen.findByRole("button", { name: "No thanks" }));
    expect(screen.queryByText("Show notifications in your browser?")).not.toBeInTheDocument();
    expect(readPushAnswered("u-alice")).toBe(true);
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("renders nothing and sends no settings request when permission is not default", async () => {
    install("denied");
    const { container } = render(wrap(<PushPromptCard userId="u-alice" />));
    await settled();
    expect(container).toBeEmptyDOMElement();
    expect(settingsCalls()).toBe(0);
  });

  it("renders nothing when this user already answered", async () => {
    install();
    localStorage.setItem("knotebook:push-answered:u-alice", "1");
    const { container } = render(wrap(<PushPromptCard userId="u-alice" />));
    await settled();
    expect(container).toBeEmptyDOMElement();
    expect(settingsCalls()).toBe(0);
  });

  it("shows the card with the same setup when nothing has been answered", async () => {
    install();
    render(wrap(<PushPromptCard userId="u-alice" />));
    await settled();
    expect(await screen.findByRole("button", { name: "Turn on" })).toBeInTheDocument();
  });

  it("keeps the card on screen with disabled buttons while turning on", async () => {
    let release!: () => void;
    install();
    const gate = new Promise<void>((resolve) => (release = resolve));
    requestPermission.mockImplementation(() => gate.then(() => "granted"));
    render(wrap(<PushPromptCard userId="u-alice" />));
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect(screen.getByRole("button", { name: "Turn on" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "No thanks" })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.queryByText("Show notifications in your browser?")).not.toBeInTheDocument());
  });

  it("keeps the card and shows the failure line when turning on fails", async () => {
    install("default", { [PUT]: jsonResponse({ bound: false }) });
    render(wrap(<PushPromptCard userId="u-alice" />));
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect(await screen.findByText("Notifications couldn't be turned on.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeInTheDocument();
  });
});

describe("NotificationsPanel", () => {
  it.each([true, false])("shows the card in the panel (phone: %s)", async (phone) => {
    install();
    const anchorRef = createRef<HTMLButtonElement>();
    render(wrap(<NotificationsPanel anchorRef={anchorRef} phone={phone} userId="u-alice" onClose={() => {}} />));
    expect(await screen.findByText("Show notifications in your browser?")).toBeInTheDocument();
  });
});
