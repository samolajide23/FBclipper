import { getBufferChannels, getBufferOrgs, bufferGraphQL } from "./server/core.ts";

const orgs = await getBufferOrgs();
const channels = await getBufferChannels(orgs[0]?.id ?? "");
const facebook = channels.find((channel) => channel.service === "facebook");
if (!orgs[0] || !facebook) throw new Error("No Facebook Buffer channel is connected.");

const result = await bufferGraphQL(`
  query RecentFacebookPosts($organizationId: OrganizationId!, $channelId: ChannelId!) {
    posts(first: 50, input: {
      organizationId: $organizationId,
      filter: { channelIds: [$channelId] },
      sort: [{ field: createdAt, direction: desc }]
    }) {
      edges { node { id text status dueAt sentAt externalLink error { message } } }
    }
  }
`, { organizationId: orgs[0].id, channelId: facebook.id });

const rows = result.data?.posts as { edges?: { node: Record<string, unknown> }[] } | undefined;
const matches = (rows?.edges ?? []).map(({ node }) => node).filter((post) =>
  typeof post.text === "string" && post.text.includes("TEST ONLY"),
);
console.log(JSON.stringify(matches.map((post) => ({
  text: post.text,
  status: post.status,
  dueAt: post.dueAt,
  sentAt: post.sentAt,
  externalLink: post.externalLink,
  error: post.error,
})), null, 2));
