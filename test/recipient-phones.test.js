import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {JsonStore} from '../src/infra/json-store.js';
import {SQLiteStore} from '../src/infra/sqlite-store.js';
import {BotService} from '../src/services/bot-service.js';
import {EvolutionClient} from '../src/integrations/evolution-client.js';
import {ExpansionService} from '../src/services/expansion-service.js';
import {recipientPhoneConfiguration} from '../src/domain/recipient-phones.js';

const phones=['5511999991000','5511999992000','5511999993000','5511999994000'];
const rejection=()=>Object.assign(new Error('Destinatário rejeitado'),{status:400,permanent:true,recipientRejected:true});
async function fixture(t,{Store=JsonStore,policy='fallback_three',extraLead=false}={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'recipient-phones-'));
  const stores=[];t.after(()=>{for(const store of stores)try{store.close?.();}catch{}fs.rmSync(directory,{recursive:true,force:true});});
  const store=new Store(directory);stores.push(store);store.load();let time=Date.parse('2030-11-04T12:00:00Z');
  const calls=[],responses=[];
  const evolution={configured:()=>true,createInstance:async()=>({}),sendText:async(line,phone,message)=>{
    calls.push({line,phone,message,at:time});const response=responses.shift();if(response instanceof Error)throw response;return response||{key:{id:'provider-'+calls.length}};
  }};
  const clock=()=>new Date(time),service=new BotService({store,evolution,dispatchEnabled:true,clock});
  for(const name of ['line0','line1','line2'])await service.addInstance(name);
  for(const line of store.state.instances)line.state='open';
  service.importLeads([{schemaVersion:1,dataMode:'live',sourceId:'contact',name:'Contato sintético',phones,plate:'ABC1D23',infractionDescription:'Infração sintética'},...(extraLead?[{schemaVersion:1,dataMode:'live',sourceId:'other',name:'Outro contato',phones:[phones[1]],plate:'XYZ1A23',infractionDescription:'Infração sintética'}]:[])]);
  service.setLeadPermission(store.state.leads.map(lead=>lead.id),'approved','Fixture sem rede');
  const model=service.saveModel({name:'Modelo sintético',type:'infraction',template:'Olá {{nome}}, placa {{placa}}.'});
  const input={name:'Remessa sintética',modelId:model.id,modelVersion:model.version,senderName:'Equipe',instanceIds:store.state.instances.map(line=>line.id),routingMode:'round_robin',minDelayMs:1000,maxDelayMs:1000,recipientPhonePolicy:policy};
  const campaign=service.createCampaign(input);service.activateCampaign(campaign.id,store.state.leads.map(lead=>lead.id));
  return {store,service,campaign,input,calls,responses,evolution,clock,advance:(ms=1000)=>{time+=ms;},directory,stores};
}

test('a rejected recipient advances through at most three frozen phones with intervals, line rotation and one contact result',async t=>{
  const c=await fixture(t),job=c.store.state.jobs[0],originalId=job.id,key=job.idempotencyKey;
  c.responses.push(rejection(),rejection());
  assert.deepEqual(job.recipientPhones,phones.slice(0,3));
  assert.equal(await c.service.tick(),true);assert.equal(job.status,'queued');assert.equal(job.phone,phones[1]);
  assert.equal(await c.service.tick(),false);c.advance(999);assert.equal(await c.service.tick(),false);c.advance(1);
  assert.equal(await c.service.tick(),true);assert.equal(job.phone,phones[2]);c.advance();
  assert.equal(await c.service.tick(),true);assert.equal(job.status,'sent');
  c.advance(10000);assert.equal(await c.service.tick(),false);
  assert.deepEqual(c.calls.map(call=>call.phone),phones.slice(0,3));assert.deepEqual(c.calls.map(call=>call.line),['line0','line1','line2']);
  assert.equal(job.id,originalId);assert.equal(job.idempotencyKey,key);assert.equal(c.store.state.jobs.length,1);
  assert.deepEqual(job.recipientPhoneAttempts.map(item=>item.status),['recipient_rejected','recipient_rejected','sent']);
  const report=new ExpansionService({store:c.store,clock:c.clock}).remittance(c.campaign.id);
  assert.equal(report.progress.total,1);assert.equal(report.progress.sent,1);assert.equal(report.progress.failed,0);
  assert.equal(report.items[0].phone,phones[2]);assert.equal(report.items[0].recipientPhoneAttempts.length,3);
});

test('the first confirmed send ends the attempts and three definitive rejections never reach a fourth phone',async t=>{
  const success=await fixture(t);await success.service.tick();success.advance(100000);await success.service.tick();assert.equal(success.calls.length,1);
  const failed=await fixture(t);failed.responses.push(rejection(),rejection(),rejection());
  for(let i=0;i<3;i++){await failed.service.tick();failed.advance();}
  assert.equal(failed.store.state.jobs[0].status,'failed');assert.equal(failed.calls.length,3);
  assert.equal(await failed.service.tick(),false);assert.ok(!failed.calls.some(call=>call.phone===phones[3]));
});

for(const [name,error,status] of [
  ['generic validation',Object.assign(new Error('HTTP 400'),{status:400,permanent:true}),'failed'],
  ['credentials',Object.assign(new Error('HTTP 401'),{status:401,permanent:true}),'failed'],
  ['timeout',new Error('timeout'),'unknown'],
  ['server failure',Object.assign(new Error('HTTP 500'),{status:500}),'unknown']
])test(name+' does not authorize using another recipient phone',async t=>{
  const c=await fixture(t);c.responses.push(error);await c.service.tick();c.advance(100000);await c.service.tick();
  assert.equal(c.store.state.jobs[0].status,status);assert.equal(c.store.state.jobs[0].phone,phones[0]);assert.equal(c.calls.length,1);
});

test('rate limiting retries the same phone and never switches recipients because of a provider limit',async t=>{
  const c=await fixture(t);c.responses.push(...Array.from({length:3},()=>Object.assign(new Error('rate limit'),{status:429})));
  for(let i=0;i<3;i++){await c.service.tick();c.advance(120000);}
  assert.equal(c.store.state.jobs[0].status,'failed');assert.deepEqual(c.calls.map(call=>call.phone),[phones[0],phones[0],phones[0]]);
});

test('legacy first-phone policy remains first-only and alternate phones are capped and deduplicated by mobile identity',async t=>{
  const c=await fixture(t,{policy:'first'});c.responses.push(rejection());await c.service.tick();c.advance(10000);
  assert.equal(await c.service.tick(),false);assert.equal(c.store.state.jobs[0].recipientPhones,undefined);
  assert.equal(c.store.state.jobs[0].status,'failed');
  assert.throws(()=>c.service.createCampaign({...c.input,recipientPhonePolicy:'all'}),/três/);
});

test('suppression, changed registration and other contacts sharing a number prevent duplicate or unauthorized fallback',async t=>{
  const c=await fixture(t,{extraLead:true});c.responses.push(rejection());await c.service.tick();
  assert.equal(c.store.state.jobs[0].phone,phones[2],'phone two belongs to another queued contact');
  const blocked=await fixture(t);blocked.store.update(s=>{s.suppressedPhones.push(phones[1]);s.leads[0].phones=s.leads[0].phones.filter(phone=>phone!==phones[2]);});
  blocked.responses.push(rejection());await blocked.service.tick();assert.equal(blocked.store.state.jobs[0].status,'failed');assert.equal(blocked.calls.length,1);
});

for(const Store of [JsonStore,SQLiteStore])test(Store.name+': pending fallback survives restart and is never replayed on the rejected phone',async t=>{
  const c=await fixture(t,{Store});c.responses.push(rejection());await c.service.tick();c.store.close?.();
  const restored=new Store(c.directory);c.stores.push(restored);restored.load();
  const service=new BotService({store:restored,evolution:c.evolution,dispatchEnabled:true,clock:c.clock});
  assert.equal(restored.state.jobs[0].phone,phones[1]);assert.equal(await service.tick(),false);
  c.advance();await service.tick();assert.deepEqual(c.calls.map(call=>call.phone),phones.slice(0,2));assert.equal(restored.state.jobs[0].status,'sent');
});

test('pending review freezes the alternate list and rejects a stale confirmation when those phones change',async t=>{
  const c=await fixture(t,{policy:'first'});c.service.pauseCampaign(c.campaign.id);
  const input={...c.input,recipientPhonePolicy:'fallback_three',expectedConfigurationVersion:1};
  const preview=c.service.previewPendingCampaign(c.campaign.id,input);
  c.store.update(s=>s.leads[0].phones[1]='5511988882222');
  assert.throws(()=>c.service.updatePendingCampaign(c.campaign.id,{...input,confirmed:true,reviewToken:preview.reviewToken}),/mudaram/);
  const next=c.service.previewPendingCampaign(c.campaign.id,input);
  c.service.updatePendingCampaign(c.campaign.id,{...input,confirmed:true,reviewToken:next.reviewToken});
  assert.deepEqual(c.store.state.jobs[0].recipientPhones,[phones[0],'5511988882222',phones[2]]);assert.equal(c.campaign.status,'paused');assert.equal(c.calls.length,0);
});

test('explicit resend of a failed contact freezes up to three phones and preserves the original failure',async t=>{
  const c=await fixture(t,{policy:'first'});c.store.update(s=>{s.jobs[0].status='failed';s.jobs[0].attempts=1;});c.service.pauseCampaign(c.campaign.id);
  const original=structuredClone(c.store.state.jobs[0]);
  const input={...c.input,name:'Reenvio sintético',recipientPhonePolicy:'fallback_three',sourceJobIds:[original.id],expectedConfigurationVersion:1};
  const plan=c.service.previewCampaignResend(c.campaign.id,input);assert.equal(plan.recipients[0].recipientPhoneCount,3);
  const resend=c.service.createCampaignResend(c.campaign.id,{...input,confirmed:true,reviewToken:plan.reviewToken});
  const job=c.store.state.jobs.find(j=>j.campaignId===resend.campaign.id);assert.deepEqual(job.recipientPhones,phones.slice(0,3));
  assert.deepEqual(c.store.state.jobs[0],original);assert.equal(resend.campaign.status,'paused');assert.equal(c.calls.length,0);
});

test('only a provider rejection that identifies the attempted phone authorizes advancing',async()=>{
  for(const [payload,status,expected] of [
    [{response:{message:[{exists:false,number:phones[0]}]}},400,true],
    [{response:{message:[{exists:false,jid:phones[0]+'@s.whatsapp.net'}]}},400,true],
    [{response:{message:[{exists:false,number:phones[1]}]}},400,false],
    [{response:{message:[{exists:'false',number:phones[0]}]}},400,false],
    [{response:{message:'validation failed'}},400,false],
    [{response:{message:[{exists:false,number:phones[0]}]}},401,false]
  ]){
    const client=new EvolutionClient({baseUrl:'http://fixture.invalid',apiKey:'synthetic',fetchImpl:async()=>new Response(JSON.stringify(payload),{status})});
    await assert.rejects(client.sendText('line',phones[0],'Synthetic'),error=>Boolean(error.recipientRejected)===expected);
  }
});

test('phone candidates exclude duplicate representations of a Brazilian mobile and stay capped at three',()=>{
  const result=recipientPhoneConfiguration('fallback_three',phones[0],[phones[0],phones[0].slice(0,4)+phones[0].slice(5),...phones.slice(1)]);
  assert.deepEqual(result.recipientPhones,phones.slice(0,3));
});

test('pausing while a recipient rejection is pending keeps the alternate queued until an explicit resume',async t=>{
  const c=await fixture(t);let reject;
  c.evolution.sendText=()=>new Promise((_resolve,fail)=>{reject=fail;});
  const sending=c.service.tick();await new Promise(resolve=>setImmediate(resolve));
  c.service.pauseCampaign(c.campaign.id);reject(rejection());await sending;
  assert.equal(c.store.state.jobs[0].status,'queued');assert.equal(c.store.state.jobs[0].phone,phones[1]);
  c.advance(100000);assert.equal(await c.service.tick(),false);assert.equal(c.campaign.status,'paused');
});

test('loss of permission while a provider rejection is pending prevents an alternate attempt',async t=>{
  const c=await fixture(t);let reject;
  c.evolution.sendText=()=>new Promise((_resolve,fail)=>{reject=fail;});
  const sending=c.service.tick();await new Promise(resolve=>setImmediate(resolve));
  c.store.update(s=>s.leads[0].contactPermission='blocked');reject(rejection());await sending;
  assert.equal(c.store.state.jobs[0].status,'failed');assert.equal(c.store.state.jobs[0].phone,phones[0]);
});

test('all-three sends independently after the first success, stops at three, and keeps intervals and line rotation',async t=>{
  const c=await fixture(t,{policy:'all_three'});
  assert.equal(c.store.state.jobs.length,3);
  assert.deepEqual(c.store.state.jobs.map(j=>j.phone),phones.slice(0,3));
  assert.ok(c.store.state.jobs.every(j=>!j.recipientPhones&&j.recipientPhonePolicy==='all_three'));
  for(let i=0;i<3;i++){
    assert.equal(await c.service.tick(),true);
    assert.equal(await c.service.tick(),false);
    c.advance();
  }
  assert.deepEqual(c.calls.map(call=>call.phone),phones.slice(0,3));
  assert.deepEqual(c.calls.map(call=>call.line),['line0','line1','line2']);
  assert.ok(c.store.state.jobs.every(j=>j.status==='sent'));
  assert.equal(await c.service.tick(),false);
  const report=new ExpansionService({store:c.store,clock:c.clock}).remittance(c.campaign.id);
  assert.equal(report.progress.sent,3);
  assert.deepEqual(report.items.map(row=>row.recipientPhonePosition),[1,2,3]);
  assert.ok(report.items.every(row=>row.recipientPhonePolicy==='all_three'));
});

test('all-three keeps each rejection and uncertainty separate and never retries an uncertain phone',async t=>{
  const c=await fixture(t,{policy:'all_three'});c.responses.push(rejection(),new Error('timeout'));
  for(let i=0;i<3;i++){await c.service.tick();c.advance(120000);}
  assert.deepEqual(c.store.state.jobs.map(j=>j.status),['failed','unknown','sent']);
  c.advance(120000);assert.equal(await c.service.tick(),false);assert.equal(c.calls.length,3);
});

test('all-three deduplicates shared phones and respects recipient suppression and revoked permission',async t=>{
  const c=await fixture(t,{policy:'all_three',extraLead:true});
  assert.equal(c.store.state.jobs.length,3,'the shared phone is queued only once');
  c.store.update(s=>s.suppressedPhones.push(phones[1]));
  for(let i=0;i<4;i++){await c.service.tick();c.advance(120000);}
  assert.ok(!c.calls.some(call=>call.phone===phones[1]));
  const revoked=await fixture(t,{policy:'all_three'});
  await revoked.service.tick();revoked.store.update(s=>s.leads[0].contactPermission='blocked');revoked.advance(120000);
  await revoked.service.tick();revoked.advance(120000);await revoked.service.tick();assert.equal(revoked.calls.length,1);
});

for(const Store of [JsonStore,SQLiteStore])test(Store.name+': all-three remaining phones survive restart without repeating the successful phone',async t=>{
  const c=await fixture(t,{Store,policy:'all_three'});await c.service.tick();c.store.close?.();
  const restored=new Store(c.directory);c.stores.push(restored);restored.load();
  const service=new BotService({store:restored,evolution:c.evolution,dispatchEnabled:true,clock:c.clock});
  for(let i=0;i<2;i++){c.advance();await service.tick();}
  assert.deepEqual(c.calls.map(call=>call.phone),phones.slice(0,3));
  assert.ok(restored.state.jobs.every(job=>job.status==='sent'));
});

test('all-three resend expands a signed preview, is idempotent, and leaves original jobs unchanged',async t=>{
  const c=await fixture(t,{policy:'first'});c.responses.push(rejection());await c.service.tick();
  const original=structuredClone(c.store.state.jobs[0]);
  const input={...c.input,recipientPhonePolicy:'all_three',sourceJobIds:[original.id],expectedConfigurationVersion:1};
  const plan=c.service.previewCampaignResend(c.campaign.id,input);assert.equal(plan.count,3);
  assert.equal(new Set(plan.recipients.map(r=>r.phone)).size,3);
  const confirmed={...input,confirmed:true,reviewToken:plan.reviewToken};
  const result=c.service.createCampaignResend(c.campaign.id,confirmed);assert.equal(result.created,3);assert.equal(result.campaign.status,'paused');
  assert.equal(c.service.createCampaignResend(c.campaign.id,confirmed).alreadyCreated,true);
  assert.deepEqual(c.store.state.jobs[0],original);assert.equal(c.calls.length,1);
  assert.throws(()=>c.service.previewCampaignResend(c.campaign.id,input),/pendente/);
});

test('all-three skips an already successful identical message and signs changes to alternate phones',async t=>{
  const c=await fixture(t,{policy:'first'});await c.service.tick();
  const input={...c.input,recipientPhonePolicy:'all_three',sourceJobIds:[c.store.state.jobs[0].id],expectedConfigurationVersion:1};
  const plan=c.service.previewCampaignResend(c.campaign.id,input);assert.equal(plan.count,2);
  c.store.update(s=>s.leads[0].phones[2]='5511999995555');
  assert.throws(()=>c.service.createCampaignResend(c.campaign.id,{...input,confirmed:true,reviewToken:plan.reviewToken}),/mudaram/);
  const next=c.service.previewCampaignResend(c.campaign.id,input);
  const result=c.service.createCampaignResend(c.campaign.id,{...input,confirmed:true,reviewToken:next.reviewToken});
  assert.equal(result.created,2);assert.ok(c.store.state.jobs.filter(j=>j.campaignId===result.campaign.id).every(j=>j.phone!==phones[0]));
});

test('pending review cannot silently change the number of independently queued recipients',async t=>{
  const c=await fixture(t,{policy:'fallback_three'});c.service.pauseCampaign(c.campaign.id);
  assert.throws(()=>c.service.previewPendingCampaign(c.campaign.id,{...c.input,recipientPhonePolicy:'all_three',expectedConfigurationVersion:1}),/novo reenvio/);
  assert.equal(c.store.state.jobs.length,1);
  const all=await fixture(t,{policy:'all_three'});all.service.pauseCampaign(all.campaign.id);
  assert.throws(()=>all.service.previewPendingCampaign(all.campaign.id,{...all.input,recipientPhonePolicy:'first',expectedConfigurationVersion:1}),/novo reenvio/);
  const preview=all.service.previewPendingCampaign(all.campaign.id,{...all.input,expectedConfigurationVersion:1});
  assert.equal(preview.pendingCount,3);
});
