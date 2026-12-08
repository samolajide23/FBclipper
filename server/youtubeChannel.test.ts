import { describe, expect, it } from "vitest";
import { matchesYoutubeChannel } from "./youtubeChannel";

describe("matchesYoutubeChannel", () => {
  it("matches the configured channel among returned YouTube channels", () => {
    expect(matchesYoutubeChannel({
      items: [{ id: "UCanotherChannel" }, { id: "UCBCLUOawbedH9LwPINZ0sGA" }],
    }, "UCBCLUOawbedH9LwPINZ0sGA")).toBe(true);
  });

  it("rejects a different channel or an invalid response", () => {
    expect(matchesYoutubeChannel({ items: [{ id: "UCdifferentChannel" }] }, "UCBCLUOawbedH9LwPINZ0sGA")).toBe(false);
    expect(matchesYoutubeChannel({ items: [{ channelId: "UCBCLUOawbedH9LwPINZ0sGA" }] }, "UCBCLUOawbedH9LwPINZ0sGA")).toBe(false);
    expect(matchesYoutubeChannel(null, "UCBCLUOawbedH9LwPINZ0sGA")).toBe(false);
  });
});
