import fs from 'fs';
const TOKEN = fs.readFileSync('.purple-pickaxe/token', 'utf8').trim();
const H = { 'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Authorization': 'OAuth ' + TOKEN, 'Content-Type': 'application/json' };
const GQL = 'https://gql.twitch.tv/gql';
const q = async (query, variables) => {
  const r = await fetch(GQL, { method: 'POST', headers: H, body: JSON.stringify({ query, variables }) });
  return r.json();
};

const cid = '476077919'; // myko

// A) channel.dropCampaigns (all campaigns on the channel, vs viewer-available)
const A = await q(`query($id: ID!) { channel(id: $id) { dropCampaigns { id name status game { displayName } allow { isEnabled channels { id } } timeBasedDrops { name requiredMinutesWatched requiredSubs } } } }`, { id: cid });
console.log('A channel.dropCampaigns:', A.errors ? JSON.stringify(A.errors).slice(0, 160) : (A.data?.channel?.dropCampaigns || []).map(c => c.name).join(' | ') || 'none');

// B) viewerDropCampaigns with extra fields (teams / categories / detailsURL)
const B = await q(`query($id: ID!) { channel(id: $id) { viewerDropCampaigns { id name status detailsURL imageURL aboutURL game { displayName } timeBasedDrops { name requiredMinutesWatched requiredSubs } } } }`, { id: cid });
if (B.errors) console.log('B errors:', JSON.stringify(B.errors).slice(0, 200));
else console.log('B viewerDropCampaigns:', (B.data?.channel?.viewerDropCampaigns || []).map(c => c.name + ' (' + c.detailsURL + ')').join(' | ') || 'none');

// C) available campaigns op (drops page "earn" list)
for (const op of ['DropsHighlightService_AvailableCampaigns', 'DropsPage_AvailableCampaigns']) {
  const C = await q(`query { currentUser { dropCampaigns { id name status } } }`);
  break;
}
// D) the "Drops" landing list via ViewerDropsDashboard without currentUser gating
const D = await q(`query { drops { campaigns { id name status game { displayName } timeBasedDrops { name requiredMinutesWatched requiredSubs } } } }`);
console.log('D drops.campaigns:', D.errors ? JSON.stringify(D.errors).slice(0, 160) : JSON.stringify(D.data).slice(0, 200));

// E) currentUser { dropCampaigns } ad-hoc (same op as dashboard but non-persisted)
const E = await q(`query { currentUser { id login } }`);
console.log('E currentUser works:', JSON.stringify(E.data));

// F) try the "DropsToEarn" style: user.channel dropCampaigns
const F = await q(`query($id: ID!) { user(id: $id) { id dropCampaigns { id name status timeBasedDrops { name requiredMinutesWatched } } } }`, { id: cid });
console.log('F user.dropCampaigns:', F.errors ? JSON.stringify(F.errors).slice(0, 160) : JSON.stringify(F.data).slice(0, 200));
