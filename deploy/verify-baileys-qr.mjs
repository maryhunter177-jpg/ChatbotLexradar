import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { patchPairingSource } from './patch-baileys-qr.mjs';

const directory = process.argv[2] || '/evolution/node_modules/baileys/lib/Socket';
let socket = fs.readFileSync(`${directory}/socket.js`, 'utf8');
let receive = fs.readFileSync(`${directory}/messages-recv.js`, 'utf8');
if (process.argv.includes('--apply-in-memory')) ({socket,receive} = patchPairingSource(socket, receive));
const from = socket.indexOf("    ws.on('CB:iq,type:set,pair-device'");
const until = socket.indexOf('    // device paired for the first time', from);
assert.ok(from > 0 && until > from);
const ws = new EventEmitter();ws.isOpen = true;
const updates = [], persisted = [], outgoing = [], timers = [];
const logger = {warn(){},info(){},debug(){}};
const getBinaryNodeChildren = (node, tag) => (node.content || []).filter(child => child.tag === tag);
const getBinaryNodeChild = (node, tag) => getBinaryNodeChildren(node,tag)[0];
const creds = {noiseKey:{public:Buffer.alloc(32,1)},signedIdentityKey:{public:Buffer.alloc(32,2)},advSecretKey:Buffer.alloc(32,3).toString('base64')};
const context=vm.createContext({ws,creds,Buffer,randomBytes,logger,getBinaryNodeChild,getBinaryNodeChildren,S_WHATSAPP_NET:'s.whatsapp.net',qrTimeout:undefined,sendNode:async node=>outgoing.push(node),end:()=>{},Boom:Error,DisconnectReason:{timedOut:408},setTimeout:fn=>{timers.push(fn);return timers.length},ev:{emit:(event,data)=>{if(event==='connection.update'&&data.qr)updates.push(data.qr);if(event==='creds.update')persisted.push(data);}}});
vm.runInContext('let qrTimer;let refreshPairingQR;\n'+socket.slice(from,until),context);
const deliver=async(event,node)=>{for(const listener of ws.listeners(event))await listener(node)};
await deliver('CB:iq,type:set,pair-device',{tag:'iq',attrs:{id:'synthetic-pair'},content:[{tag:'pair-device',content:['ref-one','ref-two'].map(ref=>({tag:'ref',content:Buffer.from(ref)}))}]});
assert.equal(updates.length,1);assert.equal(updates[0].split(',')[0],'ref-one');assert.equal(timers.length,1);
for(const child of ['companion_reg_refresh','pair-device-rotate-qr']){
  const old=creds.advSecretKey,previous=updates.length;
  await deliver('CB:notification,type:companion_reg_refresh',{tag:'notification',attrs:{id:'synthetic-refresh',type:'companion_reg_refresh'},content:[{tag:child}]});
  assert.notEqual(creds.advSecretKey,old);assert.equal(Buffer.from(creds.advSecretKey,'base64').length,32);
  assert.equal(updates.length,previous+1);assert.equal(updates.at(-1).split(',')[0],'ref-one');assert.equal(updates.at(-1).split(',')[3],creds.advSecretKey);assert.equal(persisted.at(-1).advSecretKey,creds.advSecretKey);assert.equal(timers.length,1);
}
let old=creds.advSecretKey;
await deliver('CB:notification,type:companion_reg_refresh',{attrs:{},content:[{tag:'unrelated'}]});assert.equal(creds.advSecretKey,old);
creds.me={id:'synthetic-owner@s.whatsapp.net'};
await deliver('CB:notification,type:companion_reg_refresh',{attrs:{},content:[{tag:'companion_reg_refresh'}]});assert.equal(creds.advSecretKey,old);
delete creds.me;ws.isOpen=false;
const qrsWhileClosed=updates.length;await deliver('CB:notification,type:companion_reg_refresh',{attrs:{},content:[{tag:'companion_reg_refresh'}]});assert.equal(updates.length,qrsWhileClosed);
vm.runInContext('refreshPairingQR=undefined;',context);ws.isOpen=true;old=creds.advSecretKey;
await deliver('CB:notification,type:companion_reg_refresh',{attrs:{},content:[{tag:'companion_reg_refresh'}]});assert.equal(creds.advSecretKey,old);
assert.match(socket.slice(socket.indexOf('    const end ='),socket.indexOf('    const end =')+1000),/clearTimeout\(qrTimer\);\s+refreshPairingQR = undefined;/);

// Exercise the actual receive-side ack with no paired owner; do not connect to
// WhatsApp or mount any session data in this verification process.
const ackStart=receive.indexOf('    const sendMessageAck =');
const ackEnd=receive.indexOf('    const rejectCall =',ackStart);assert.ok(ackStart>0&&ackEnd>ackStart);
const acks=[];const ackContext=vm.createContext({authState:{creds:{}},logger,getBinaryNodeChild,sendNode:async stanza=>acks.push(stanza)});
vm.runInContext(receive.slice(ackStart,ackEnd)+'\nglobalThis.ack=sendMessageAck;',ackContext);
await ackContext.ack({tag:'notification',attrs:{id:'synthetic-refresh',from:'s.whatsapp.net',type:'companion_reg_refresh'},content:[{tag:'companion_reg_refresh'}]});
assert.equal(acks.length,1);assert.equal(acks[0].tag,'ack');assert.equal(acks[0].attrs.class,'notification');assert.equal(acks[0].attrs.type,'companion_reg_refresh');assert.equal(acks[0].attrs.from,undefined);
assert.throws(()=>patchPairingSource('unreviewed source',receive),/Unreviewed provider code/);
console.log(JSON.stringify({ok:true,synthetic:true,sameQrReference:true,registrationSecretRotates:true,secretPersistenceEvent:true,notificationAckBeforePairing:true,registeredSessionUnchanged:true,unexpectedRefreshIgnored:true,closedConnectionStopsRefresh:true,unreviewedSourceRejected:true,network:false,realSessions:false,realSends:0}));
