export function matchesYoutubeChannel(response: unknown, channelId: string): boolean {
  if (typeof response !== "object" || response === null || !("items" in response)) return false;
  if (!Array.isArray(response.items)) return false;

  return response.items.some((item: unknown) =>
    typeof item === "object" && item !== null && "id" in item && item.id === channelId,
  );
}
