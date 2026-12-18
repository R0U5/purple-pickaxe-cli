// Investigate why "Team Myko Door" isn't showing for myko.
import fs from 'fs';
const TOKEN = fs.readFileSync('.purple-pickaxe/token', 'utf8').trim();
const H = { 'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Authorization': 'OAuth ' + TOKEN, 'Content-Type': 'application/json' };
const GQL = 'https://gql.twitch.tv/gql';
const q = async (query, variables) => (await fetch(GQL, { method: 'POST', headers: H, body: JSON.stringify({ query, variables }) })).json();

const u = await q(`{ user(login: "myko") { id login stream { game { id displayName } } } }`);
const cid = u.data.user.id;
console.log('myko id', cid, 'stream:', u.data.user.stream?.game?.displayName || 'offline');

// 1. channel viewerDropCampaigns - RAW
const dq = `query($channelID: ID!) {
  channel(id: $channelID) {
    viewerDropCampaigns {
      id name status startAt endAt
      allow { isEnabled channels { id } }
      game { id displayName }
      timeBasedDrops { id name requiredMinutesWatched requiredSubs endAt self { currentMinutesWatched isClaimed } benefitEdges { benefit { name } } }
    }
  }
}`;
const d = await q(dq, { channelID: cid });
if (d.errors) console.log('errors:', JSON.stringify(d.errors));
const camps = d?.data?.channel?.viewerDropCampaigns || [];
console.log('viewerDropCampaigns count:', camps.length);
for (const c of camps) console.log('  ', c.name, '| status', c.status, '| drops', c.timeBasedDrops?.length, '| allow', JSON.stringify(c.allow?.channels?.length));

// 2. the sitewide "drops" campaigns list (what the Drops page shows)
const allQ = `query { currentUser { inventory { dropCampaigns { id name status startAt endAt game { id displayName } timeBasedDrops { id name requiredMinutesWatched requiredSubs self { currentMinutesWatched isClaimed } } } } } }`;
const a = await q(allQ);
if (a.errors) console.log('all-campaigns errors:', JSON.stringify(a.errors).slice(0, 300));
const all = a?.data?.currentUser?.inventory?.dropCampaigns || [];
console.log('sitewide dropCampaigns count:', all.length);
for (const c of all) {
  if (/myko|door/i.test(c.name)) console.log('  MATCH:', c.name, c.status, 'game', c.game?.displayName, 'drops', c.timeBasedDrops?.length, JSON.stringify(c.timeBasedDrops?.map(t => t.name + ':' + t.requiredMinutesWatched + 'm/subs' + t.requiredSubs)));
}
