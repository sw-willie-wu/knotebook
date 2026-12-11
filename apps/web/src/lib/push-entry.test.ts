import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { PUSH_SW_OPEN_MESSAGE } from "@knotebook/shared";
import { installFakePush, type FakePush } from "@/test/push-fixtures";

const navigate = vi.fn();
vi.mock("react-router", () => ({ useNavigate: () => navigate }));

import { pushCapable, useNotificationClickNavigation } from "./push-entry";

describe("push-entry", () => {
  let fake: FakePush;
  beforeEach(() => {
    navigate.mockClear();
  });
  afterEach(() => {
    fake?.restore();
  });

  it("is not capable in an insecure context", () => {
    fake = installFakePush({ secure: false });
    expect(pushCapable()).toBe(false);
  });

  it("is capable in a secure context with a service worker", () => {
    fake = installFakePush();
    expect(pushCapable()).toBe(true);
  });

  it("navigates once to a same-origin path sent by the service worker", () => {
    fake = installFakePush();
    renderHook(() => useNotificationClickNavigation());
    fake.emitMessage({ type: PUSH_SW_OPEN_MESSAGE, url: "/notes/a?comment=b" });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/notes/a?comment=b");
  });

  it("ignores foreign urls and other message types", () => {
    fake = installFakePush();
    renderHook(() => useNotificationClickNavigation());
    fake.emitMessage({ type: PUSH_SW_OPEN_MESSAGE, url: "//evil.test" });
    fake.emitMessage({ type: PUSH_SW_OPEN_MESSAGE, url: "/\\evil.test" });
    fake.emitMessage({ type: PUSH_SW_OPEN_MESSAGE, url: "/\t/evil.test" });
    fake.emitMessage({ type: PUSH_SW_OPEN_MESSAGE, url: "https://evil.test" });
    fake.emitMessage({ type: "something-else", url: "/notes/a" });
    fake.emitMessage(null);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("stops listening on unmount", () => {
    fake = installFakePush();
    const { unmount } = renderHook(() => useNotificationClickNavigation());
    unmount();
    fake.emitMessage({ type: PUSH_SW_OPEN_MESSAGE, url: "/notes/a" });
    expect(navigate).not.toHaveBeenCalled();
  });
});
