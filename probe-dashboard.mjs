import fs from 'fs';
const TOKEN = fs.readFileSync('.purple-pickaxe/token', 'utf8').trim();
const H = { 'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Authorization': 'OAuth ' + TOKEN, 'Content-Type': 'application/json' };
const GQL = 'https://gql.twitch.tv/gql';
const q = async (query, variables) => (await fetch(GQL, { method: 'POST', headers: H, body: JSON.stringify({ query, variables }) })).json();

// ViewerDropsDashboard: the drops page campaigns (includes team-gated campaigns)
const dq = `query ViewerDropsDashboard {
  currentUser {
    dropCampaigns {
      id name status startAt endAt detailsURL
      game { id displayName }
      allow { isEnabled channels { id } }
      timeBasedDrops { id name requiredMinutesWatched requiredSubs endAt self { currentMinutesWatched isClaimed } benefitEdges { benefit { name } } }
    }
  }
}`;
const d = await q(dq);
if (d.errors) console.log('errors:', JSON.stringify(d.errors).slice(0, 400));
const camps = d?.data?.currentUser?.dropCampaigns || [];
console.log('total campaigns:', camps.length);
for (const c of camps) {
  const drops = (c.timeBasedDrops || []).map(t => `${t.name}:${t.requiredMinutesWatched}m/subs${t.requiredSubs}/self${t.self?.currentMinutesWatched || 0}/claimed${t.self?.isClaimed}`);
  console.log('-', c.name, '|', c.game?.displayName, '| status', c.status, '| allowChannels', c.allow?.channels?.length ?? 'none');
  drops.forEach(x => console.log('    ', x));
}
