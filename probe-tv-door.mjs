import fs from 'fs';
const TV = fs.readFileSync('.purple-pickaxe/token-tv', 'utf8').trim();
const H = {
  'Client-Id': 'ue6666qo983tsx6so1t0vnawi233wa',
  'Authorization': 'OAuth ' + TV,
  'Content-Type': 'application/json',
  'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 16; SM-S911B Build/TP1A.220624.014) tv.twitch.android.app/31.8.0/3108006',
};
const GQL = 'https://gql.twitch.tv/gql';
const q = async (query, variables) => (await fetch(GQL, { method: 'POST', headers: H, body: JSON.stringify({ query, variables }) })).json();

const cid = '476077919';

// 1. currentUser.dropCampaigns via TV client (the dashboard op that's integrity-gated for web)
const a = await q(`query { currentUser { dropCampaigns { id name status game { displayName } timeBasedDrops { name requiredMinutesWatched requiredSubs self { currentMinutesWatched isClaimed } } } } }`);
if (a.errors) console.log('TV currentUser.dropCampaigns errors:', JSON.stringify(a.errors).slice(0, 250));
const camps = a?.data?.currentUser?.dropCampaigns || [];
console.log('TV currentUser.dropCampaigns:', camps.length);
for (const c of camps) console.log('  -', c.name, '|', c.game?.displayName, '|', (c.timeBasedDrops || []).map(t => `${t.name}:${t.requiredMinutesWatched}m/self${t.self?.currentMinutesWatched || 0}`).join(', '));

// 2. myko viewerDropCampaigns via TV client (does the team campaign show here?)
const b = await q(`query($id: ID!) { channel(id: $id) { viewerDropCampaigns { id name status game { displayName } timeBasedDrops { name requiredMinutesWatched requiredSubs } } } }`, { id: cid });
if (b.errors) console.log('TV myko viewerDropCampaigns errors:', JSON.stringify(b.errors).slice(0, 250));
console.log('TV myko viewerDropCampaigns:', (b?.data?.channel?.viewerDropCampaigns || []).map(c => c.name).join(' | ') || 'none');

// 3. myko channel.dropCampaigns via TV client, filtered for myko/door
const c = await q(`query($id: ID!) { channel(id: $id) { dropCampaigns { id name status game { displayName } } } }`, { id: cid });
const all = c?.data?.channel?.dropCampaigns || [];
const hits = all.filter(x => /myko|door/i.test(x.name));
console.log('myko channel.dropCampaigns count:', all.length, '| myko/door matches:', hits.map(h => h.name).join(', ') || 'none');
