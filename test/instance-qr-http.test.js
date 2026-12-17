import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler } from '../src/app.js';

test('QR status requires administrator access and never starts pairing for unauthenticated or operator requests',async t=>{
  let starts=0,polls=0;
  const service={qr:async()=>{starts++;return {status:'qr',base64:'synthetic'};},qrStatus:async()=>{polls++;return {status:'connected',state:'open',base64:''};}};
  const team={authenticate:token=>token==='operator-token'?{id:'operator',role:'operator'}:token==='admin-token'?{id:'administrator',role:'admin'}:null};
  const server=http.createServer(createHandler({service,team,config:{adminToken:'private-root',bridgeToken:'private-bridge'}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const base=`http://127.0.0.1:${server.address().port}`;
  for(const route of ['/api/instances/line/qr','/api/instances/line/qr/status']){
    assert.equal((await fetch(base+route)).status,401);
    assert.equal((await fetch(base+route,{headers:{authorization:'Bearer operator-token'}})).status,401);
  }
  assert.equal(starts,0);assert.equal(polls,0);
  const result=await fetch(base+'/api/instances/line/qr/status',{headers:{authorization:'Bearer admin-token'}});
  assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');assert.equal((await result.json()).status,'connected');assert.equal(starts,0);assert.equal(polls,1);
});
