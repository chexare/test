const BASE = 'http://localhost:4000';

async function login(email, pass){
  const r = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ email, password: pass }) });
  return r.json();
}

async function run(){
  console.log('Logging in as admin...');
  const admin = await login('admin@example.com', 'adminpass');
  if(!admin.token) return console.error('Admin login failed', admin);
  const headers = { 'content-type':'application/json', 'authorization': `Bearer ${admin.token}` };

  console.log('Creating availability for Court 1...');
  const now = new Date();
  const start = new Date(now.getTime() + 48*3600*1000).toISOString();
  const end = new Date(now.getTime() + 50*3600*1000).toISOString();
  let r = await fetch(`${BASE}/admin/availability`, { method: 'POST', headers, body: JSON.stringify({ courtId: 1, start, end }) });
  console.log('Availability create status:', r.status, await r.text());

  console.log('Logging in as coach...');
  const coach = await login('coach@example.com', 'coachpass');
  if(!coach.token) return console.error('Coach login failed', coach);
  const ch = { 'content-type':'application/json', 'authorization': `Bearer ${coach.token}` };

  console.log('Creating reservation for coach inside availability...');
  r = await fetch(`${BASE}/reservations`, { method: 'POST', headers: ch, body: JSON.stringify({ courtId:1, start, end }) });
  console.log('Reservation create status:', r.status, await r.text());

  console.log('Attempting cancel within 24 hours check: should fail if start <24h (we used 48h so should allow)');
  // Try cancel
  const resBody = await r.json().catch(()=>null);
  if(resBody && resBody.id){
    const del = await fetch(`${BASE}/reservations/${resBody.id}`, { method: 'DELETE', headers: ch });
    console.log('Cancel status:', del.status, await del.text());
  }
}

run().catch(e=> console.error(e));
