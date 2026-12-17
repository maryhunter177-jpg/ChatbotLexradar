import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/infra/json-store.js';
import { BotService } from '../src/services/bot-service.js';

const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1cAAAAASUVORK5CYII=';
async function setup(t) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'qr-flow-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const store=new JsonStore(directory);store.load();let now=Date.parse('2030-01-01T12:00:00Z'),state='close',calls=0,logouts=0;
  const evolution={configured:()=>true,createInstance:async()=>({}),connectionState:async()=>({instance:{state}}),connect:async()=>{calls++;state='connecting';return {base64:image,count:calls};},logout:async()=>{logouts++;}};
  const service=new BotService({store,evolution,clock:()=>new Date(now)});await service.addInstance('line_qr');
  const line=store.state.instances[0];line.enabled=false;line.operationalMode='paused';
  return {store,service,evolution,line,setState:value=>{state=value},advance:ms=>{now+=ms},calls:()=>calls,logouts:()=>logouts};
}

test('fresh QR is polled, detects connection, preserves paused line, and never logs out or sends',async t=>{
  const c=await setup(t);const before=structuredClone({jobs:c.store.state.jobs,campaigns:c.store.state.campaigns,models:c.store.state.messageModels});
  assert.equal((await c.service.qr('line_qr')).base64,image);
  const second=await c.service.qrStatus('line_qr');assert.equal(second.status,'qr');assert.equal(c.calls(),2);
  c.setState('open');assert.equal((await c.service.qrStatus('line_qr')).status,'connected');assert.equal(c.calls(),2);assert.equal(c.logouts(),0);
  assert.equal(c.line.enabled,false);assert.equal(c.line.operationalMode,'paused');assert.equal(c.line.state,'open');
  assert.deepEqual({jobs:c.store.state.jobs,campaigns:c.store.state.campaigns,models:c.store.state.messageModels},before);
});
test('polling without a live operator attempt and after expiry never starts pairing',async t=>{
  const c=await setup(t);assert.equal((await c.service.qrStatus('line_qr')).status,'expired');assert.equal(c.calls(),0);
  await c.service.qr('line_qr');c.advance(180001);assert.equal((await c.service.qrStatus('line_qr')).status,'expired');assert.equal(c.calls(),1);
});
test('provider closing an attempted link stops polling without automatic reconnect or logout',async t=>{
  const c=await setup(t);await c.service.qr('line_qr');c.setState('close');
  assert.equal((await c.service.qrStatus('line_qr')).status,'closed');assert.equal(c.calls(),1);assert.equal(c.logouts(),0);
  assert.equal((await c.service.qrStatus('line_qr')).status,'expired');
});
test('HTTP-success provider error and malicious/non-image QR are rejected without exposing provider details',async t=>{
  const c=await setup(t);c.evolution.connect=async()=>({error:true,message:'private-provider-detail'});
  await assert.rejects(c.service.qr('line_qr'),error=>error.status===502&&!error.message.includes('private-provider-detail'));
  for(const base64 of ['https://remote.invalid/qr.png','data:image/svg+xml;base64,PHN2Zz4=','not-a-qr']){
    c.evolution.connect=async()=>({base64});await assert.rejects(c.service.qr('line_qr'),error=>error.status===502);
  }
});
test('provider not ready is represented as waiting, not a permanent QR generation error',async t=>{
  const c=await setup(t);c.evolution.connect=async()=>({count:0});
  const result=await c.service.qr('line_qr');assert.equal(result.status,'waiting');assert.equal(result.base64,'');
});
test('actual provider health protects a connected line even if the stored state is stale',async t=>{
  const c=await setup(t);c.line.state='close';c.setState('open');
  await assert.rejects(c.service.qr('line_qr'),/já está conectada/);assert.equal(c.calls(),0);assert.equal(c.logouts(),0);
  c.line.state='open';c.setState('close');assert.equal((await c.service.qr('line_qr')).status,'qr');assert.equal(c.calls(),1);
});
test('simultaneous QR requests share one provider operation',async t=>{
  const c=await setup(t);let release;c.evolution.connect=()=>new Promise(resolve=>{release=resolve});
  const first=c.service.qr('line_qr'),second=c.service.qr('line_qr');await new Promise(resolve=>setImmediate(resolve));release({base64:image});
  assert.deepEqual(await first,await second);
});
test('line deleted while provider request is pending cannot reveal its QR',async t=>{
  const c=await setup(t);let release;c.evolution.connect=()=>new Promise(resolve=>{release=resolve});
  const pending=c.service.qr('line_qr');await new Promise(resolve=>setImmediate(resolve));c.line.deletedAt=new Date().toISOString();release({base64:image});
  await assert.rejects(pending,/encontrada/);
});
