import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { JsonStore } from '../src/infra/json-store.js';
import { AttendanceService } from '../src/services/attendance-service.js';
import { ExpansionService } from '../src/services/expansion-service.js';
import { RetentionService } from '../src/services/retention-service.js';
import { BotService } from '../src/services/bot-service.js';
import { EvolutionClient } from '../src/integrations/evolution-client.js';
import { directMessagePhone, phonePeerKey } from '../src/domain/phone.js';
import { createHandler } from '../src/app.js';

function fixture(t) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'feedback-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const store=new JsonStore(directory);store.load();
  store.update(s=>{
    s.instances=[{id:'line',name:'line',role:'dispatch',enabled:true,state:'open'},{id:'other',name:'other',role:'support',enabled:true,state:'open'}];
    s.leads=[{id:'lead',name:'Contato sintético',plate:'ABC1D23',phones:['5531999990001'],contactPermission:'approved'}];
    s.campaigns=[{id:'campaign',name:'Remessa sintética',status:'paused',createdAt:'2026-12-18T12:00:00Z'}];
    s.jobs=Array.from({length:45},(_,i)=>({id:'job'+i,campaignId:'campaign',leadId:'lead',phone:'5531999990001',instanceId:'line',status:i<3?'sent':i<12?'failed':'queued',createdAt:'2026-12-18T12:00:00Z',...(i<3?{sentAt:'2026-12-18T13:00:00Z',providerMessageId:'provider'+i}:{}),message:'Texto sintético',error:i>=3&&i<12?'Falha sintética':''}));
    s.attendance={settings:{autoReplyEnabled:false},conversations:[
      {id:'original',instance:'line',phone:'5531999990001',name:'Original',unread:0,messages:[{id:'out',jobId:'job0',externalId:'provider0',direction:'outbound',text:'Texto sintético',at:'2026-12-18T13:00:00Z',status:'sent'}]},
      {id:'reply',instance:'line',phone:'553199990001',name:'Resposta',unread:1,messages:[{id:'in',externalId:'reply-id',direction:'inbound',text:'Resposta sintética',at:'2026-12-18T14:00:00Z',status:'received'}]}
    ]};
  });
  const calls=[];const evolution={configured:()=>true,sendText:async(...args)=>{calls.push(args);return {key:{id:'synthetic'}};}};
  const attendance=new AttendanceService({store,evolution,attendanceEnabled:true});
  const expansion=new ExpansionService({store,clock:()=>new Date('2026-12-20T12:00:00Z')});
  const retention=new RetentionService({store,enabled:true,clock:()=>new Date('2026-12-20T12:00:00Z')});
  return {store,attendance,expansion,retention,calls,evolution};
}

test('responses with and without the ninth digit are attributed once on the original line, including retained receipts',t=>{
  const c=fixture(t);
  assert.equal(phonePeerKey('5531999990001'),phonePeerKey('553199990001'));
  assert.notEqual(phonePeerKey('553139990001'),phonePeerKey('5531939990001'),'landlines are not treated as mobile aliases');
  assert.equal(c.expansion.remittance('campaign').responded,1,'one response goes to one most recent occurrence');
  assert.equal(c.attendance.list().find(row=>row.id==='original').responded,true);
  c.store.update(s=>s.attendance.conversations[1].instance='other');
  assert.equal(c.expansion.remittance('campaign').responded,0,'different line cannot claim a response');
});

test('a reply counted through a mobile alias is visible in either conversation and in paginated history',t=>{
  const c=fixture(t);
  const page=c.attendance.conversationPage('original',{limit:1});
  assert.equal(page.responded,true);assert.equal(page.messagePagination.total,2);
  assert.equal(page.messages[0].direction,'inbound');assert.equal(page.messages[0].text,'Resposta sintética');
  assert.deepEqual(c.attendance.conversation('original').messages.map(m=>m.id),['out','in']);
  assert.deepEqual(c.attendance.conversation('reply').messages.map(m=>m.id),['out','in']);
  assert.equal(c.attendance.list().length,1,'one logical chat is listed for both mobile spellings');
  const older=c.attendance.conversationPage('original',{limit:1,before:page.messages[0].id});assert.equal(older.messages[0].id,'out');
  c.attendance.markRead('original');assert.equal(c.store.state.attendance.conversations[1].unread,0);
  c.store.update(s=>s.attendance.conversations[1].instance='other');
  assert.equal(c.attendance.conversationPage('original').messagePagination.total,1,'different WhatsApp lines remain separate');
});

test('alias history revisions invalidate cached messages and assignments cover the entire chat',async t=>{
  const c=fixture(t);
  c.store.update(s=>s.attendance.conversations[1].historyRevision=2);
  assert.equal(c.attendance.conversationPage('original').historyRevision,2);
  c.attendance.claim('original','operator-a');
  assert.throws(()=>c.attendance.claim('reply','operator-b'),/outra pessoa/);
  await assert.rejects(c.attendance.send('reply',{actorId:'operator-b',requestId:'synthetic:blocked',text:'Blocked'}),/outro atendente/);
  c.attendance.release('reply','operator-a');
  assert.ok(c.store.state.attendance.conversations.every(chat=>!chat.assignment));
  assert.equal(c.calls.length,0);
});

test('dispatch synchronization does not create a second chat for the same mobile alias',t=>{
  const c=fixture(t);c.store.update(s=>{s.attendance.conversations=s.attendance.conversations.slice(1);s.jobs=s.jobs.slice(0,1);});
  c.attendance.syncDispatched();
  assert.equal(c.store.state.attendance.conversations.length,1);assert.equal(c.attendance.conversation('reply').messages.length,2);
});

test('deleting a displayed alias history covers both physical records and blocks webhook replay with either spelling',async t=>{
  const c=fixture(t),context={actorId:'root'};
  const preview=c.retention.previewConversation('original',context);assert.equal(preview.counts.messages,2);
  await c.retention.confirm({planId:preview.planId,scope:'panel_only',conversationId:'original',confirmation:preview.confirmationText},context);
  assert.equal(c.attendance.conversation('original').messages.length,0);
  const result=await c.attendance.receive({event:'messages.upsert',instance:'line',data:{key:{id:'reply-id',fromMe:false,remoteJid:'5531999990001@s.whatsapp.net'},message:{conversation:'Replay sintético'}}});
  assert.equal(result.results[0].removed,true);assert.equal(c.attendance.conversation('original').messages.length,0);
  assert.equal(c.expansion.remittance('campaign').responded,1,'deletion preserves the response receipt');
});

test('recipient filters cover all pages and leave the whole-remittance progress unchanged',t=>{
  const c=fixture(t),before=structuredClone(c.store.state);
  const first=c.expansion.remittance('campaign',{status:'failed',pageSize:5});
  const second=c.expansion.remittance('campaign',{status:'failed',pageSize:5,page:2});
  assert.equal(first.pagination.total,9);assert.equal(first.items.length,5);assert.equal(second.items.length,4);
  assert.ok(first.items.every(row=>row.status==='failed'));assert.ok(!first.items.some(row=>second.items.some(other=>row.id===other.id)));
  assert.equal(first.progress.total,45);assert.equal(first.progress.sent,3);
  assert.equal(c.expansion.remittance('campaign',{status:'pending'}).pagination.total,33);
  assert.equal(c.expansion.remittance('campaign',{status:'sent'}).pagination.total,3);
  assert.equal(c.expansion.remittance('campaign',{status:'sent',search:'ABC1D23'}).pagination.total,3);
  assert.deepEqual(c.store.state,before);
});

test('recipient order stays in the original queue sequence before and after sends and explicit filters',t=>{
  const c=fixture(t);
  c.store.update(s=>{
    s.jobs[0].status='queued';delete s.jobs[0].sentAt;
    s.jobs[10].status='sent';s.jobs[10].sentAt='2026-12-20T11:59:59Z';
  });
  const ids=c.store.state.jobs.map(job=>job.id);
  const first=c.expansion.remittance('campaign',{pageSize:20});
  const second=c.expansion.remittance('campaign',{pageSize:20,page:2});
  assert.deepEqual(first.items.map(row=>row.jobId),ids.slice(0,20));
  assert.deepEqual(second.items.map(row=>row.jobId),ids.slice(20,40));
  assert.equal(first.filters.status,'');assert.equal(first.pagination.total,45);
  const sent=c.expansion.remittance('campaign',{status:'sent'});
  assert.deepEqual(sent.items.map(row=>row.jobId),c.store.state.jobs.filter(job=>job.status==='sent').map(job=>job.id));
  c.store.update(s=>{s.jobs[25].status='sent';s.jobs[25].sentAt='2026-12-20T12:00:00Z';});
  assert.deepEqual(c.expansion.remittance('campaign',{pageSize:20,page:2}).items.map(row=>row.jobId),ids.slice(20,40));
});

test('verified alternate JIDs resolve LID replies, but LID digits, groups and conflicting identities do not',async t=>{
  const c=fixture(t),data={key:{id:'new-reply',remoteJid:'123456789@lid',remoteJidAlt:'5531999990001@s.whatsapp.net'},message:{conversation:'Olá'},messageTimestamp:Date.parse('2026-12-18T15:00:00Z')/1000};
  assert.equal(directMessagePhone(data),'5531999990001');
  assert.equal(directMessagePhone({key:{remoteJid:'5531999990001@lid'}}),'');
  assert.equal(directMessagePhone({...data,senderPn:'5531988880002@s.whatsapp.net'}),'');
  assert.equal(directMessagePhone({...data,key:{...data.key,remoteJid:'1@g.us'}}),'');
  await c.attendance.receive({event:'MESSAGES_UPSERT',instance:'line',data});
  await c.attendance.receive({event:'MESSAGES_UPSERT',instance:'line',data});
  assert.equal(c.store.state.attendance.conversations[0].messages.filter(m=>m.externalId==='new-reply').length,1);
  assert.equal(c.calls.length,0);
});

test('opening a manual conversation permits an enabled dispatch line and never sends by itself',t=>{
  const c=fixture(t),result=c.attendance.startConversation({instance:'line',phone:'5531988880002',name:'Teste'},{limit:50});
  assert.equal(result.messages.length,0);assert.equal(result.instance,'line');assert.equal(c.calls.length,0);
  c.store.state.instances[0].enabled=false;
  assert.throws(()=>c.attendance.startConversation({instance:'line',phone:'5531988880003'}),/habilitada/);
});

test('deleting a single conversation keeps jobs, statistics, other conversations and response receipts',async t=>{
  const c=fixture(t);c.store.update(s=>s.attendance.conversations[0].phone='5531999994444');
  const beforeJobs=structuredClone(c.store.state.jobs),other=structuredClone(c.store.state.attendance.conversations[0]);
  const plan=c.retention.previewConversation('reply',{actorId:'admin'});
  assert.equal(plan.counts.messages,1);
  await assert.rejects(c.retention.confirm({planId:plan.planId,conversationId:'original',scope:'panel_only',confirmation:plan.confirmationText},{actorId:'admin'}),/corresponde/);
  await c.retention.confirm({planId:plan.planId,conversationId:'reply',scope:'panel_only',confirmation:plan.confirmationText},{actorId:'admin'});
  assert.deepEqual(c.store.state.jobs,beforeJobs);assert.deepEqual(c.store.state.attendance.conversations[0],other);
  assert.equal(c.expansion.remittance('campaign').responded,1);
  assert.ok(!c.attendance.list().some(row=>row.id==='reply'));
  assert.equal(c.calls.length,0);
});

test('conversation deletion refuses uncertain sends and protects new messages arriving after the preview',async t=>{
  const c=fixture(t);
  c.store.state.attendance.conversations[1].messages.push({id:'uncertain',direction:'outbound',status:'unknown',at:'2026-12-18T15:00:00Z'});
  assert.throws(()=>c.retention.previewConversation('reply',{actorId:'admin'}),/sem confirmação/);
  c.store.state.attendance.conversations[1].messages.pop();
  const plan=c.retention.previewConversation('reply',{actorId:'admin'});
  c.store.update(s=>s.attendance.conversations[1].messages.push({id:'arrived-later',direction:'inbound',text:'Nova',at:'2026-12-20T12:00:00Z'}));
  await c.retention.confirm({planId:plan.planId,conversationId:'reply',scope:'panel_only',confirmation:plan.confirmationText},{actorId:'admin'});
  assert.equal(c.store.state.attendance.conversations[1].messages[0].id,'arrived-later');
  assert.ok(c.attendance.list().some(row=>row.lastMessage==='Nova'),'the new message remains visible in the unified chat');
});

test('audio integration supplies pure base64 and requests provider conversion instead of a rejected data URL',async()=>{
  let request;
  const evolution=new EvolutionClient({baseUrl:'http://fixture.invalid',apiKey:'synthetic',fetchImpl:async(url,options)=>{
    request={url,body:JSON.parse(options.body)};return new Response(JSON.stringify({key:{id:'accepted'}}),{status:200});
  }});
  const response=await evolution.sendAudio('line','5531999990001','YWJj','audio/webm');
  assert.equal(response.key.id,'accepted');assert.equal(request.body.audio,'YWJj');assert.equal(request.body.encoding,true);
  assert.match(request.url,/sendWhatsAppAudio\/line$/);
});

test('opt-out through a verified mobile alias also blocks queued messages addressed to its original form',t=>{
  const c=fixture(t),bot=new BotService({store:c.store,evolution:c.evolution});
  const event={event:'MESSAGES_UPSERT',instance:'line',data:{key:{id:'opt-out',remoteJid:'553199990001@s.whatsapp.net'},message:{conversation:'SAIR'}}};
  bot.recordWebhook(JSON.stringify(event),event);
  assert.equal(c.store.state.leads[0].contactPermission,'blocked');
  assert.ok(c.store.state.suppressedPhones.includes('5531999990001'));
  assert.equal(c.store.state.jobs.filter(j=>j.status==='queued').length,0);
});

test('HTTP recipient filters, opening a dispatch-line conversation and single-conversation cleanup stay authenticated and never send',async t=>{
  const c=fixture(t),service=new BotService({store:c.store,evolution:c.evolution});
  const server=http.createServer(createHandler({service,attendance:c.attendance,expansion:c.expansion,retention:c.retention,config:{adminToken:'private-fixture-token',bridgeToken:'bridge-fixture'}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const url='http://127.0.0.1:'+server.address().port;
  const request=(route,body,token='private-fixture-token')=>fetch(url+route,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
  assert.equal((await request('/api/expansion/remittances/campaign?status=failed',undefined,'invalid')).status,401);
  const result=await (await request('/api/expansion/remittances/campaign?status=failed&pageSize=5&page=2')).json();
  assert.equal(result.pagination.total,9);assert.equal(result.items.length,4);
  const opened=await request('/api/attendance/conversations?limit=50',{instance:'line',phone:'5531988880002',name:'Abertura sintética'});
  assert.equal(opened.status,201);const conversation=await opened.json();assert.equal(conversation.messages.length,0);
  const plan=await (await request('/api/attendance/conversations/'+conversation.id+'/deletion/preview',{})).json();
  assert.equal(plan.counts.messages,0);
  const deleted=await request('/api/attendance/conversations/'+conversation.id+'/deletion/confirm',{planId:plan.planId,scope:'panel_only',confirmation:plan.confirmationText});
  assert.equal(deleted.status,200);assert.equal(c.attendance.list().some(row=>row.id===conversation.id),false);
  assert.equal(c.calls.length,0);
});
