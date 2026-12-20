import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function panel(handler = async () => ({})) {
  const elements = new Map();
  class Element {
    constructor() { this.value=''; this.dataset={}; this.style={}; this.children=[]; this.listeners={}; this.attributes={};const classes=new Set();this.classList={toggle(name,force){if(force??!classes.has(name))classes.add(name);else classes.delete(name);},add(name){classes.add(name);},remove(name){classes.delete(name);},contains(name){return classes.has(name);}}; }
    replaceChildren(...items){this.children=items;this.value=items.find(item=>item.selected)?.value||items[0]?.value||'';}
    add(item){this.children.push(item);if(item.selected)this.value=item.value;}
    append(item){this.children.push(item);}
    addEventListener(name,callback){this.listeners[name]=callback;}
    setAttribute(name,value){this.attributes[name]=String(value);}
    removeAttribute(name){delete this.attributes[name];}
    getAttribute(name){return this.attributes[name]??null;}
    focus(){}
    dispatchEvent(event){this.listeners[event.type]?.(event);}
    get selectedOptions(){return this.children.filter(item=>item.selected||item.value===this.value);}
  }
  for(const [,id] of html.matchAll(/\bid="([^"]+)"/g))elements.set(id,new Element());
  const requests=[];
  const context=vm.createContext({
    crypto,
    document:{querySelector(selector){return elements.get(selector.slice(1));},createElement(){return new Element();},addEventListener(){},visibilityState:'visible'},
    window:{addEventListener(){}},
    Option:class {constructor(text,value,_default=false,selected=false){Object.assign(this,{text,value,selected});}},
    Event:class{constructor(type){this.type=type;}},
    confirm:()=>true,
    URL,
    URLSearchParams,
    fetch:async(path,options={})=>{
      if(path==='/connector/status')return {ok:false};
      requests.push({path,...options});
      const body=await handler(path,options);
      return {ok:true,json:async()=>body};
    }
  });
  vm.runInContext(script,context);
  vm.runInContext(`connectorMode=true; models=[{id:'m1',name:'Quente',type:'infraction',template:'Olá {{nome}}',version:3}];variables=['nome'];renderModels();fillEditor('m1');$('#campaignModel').value='m1';$('#senderName').value='Maria';`,context);
  return {elements,requests,run:(source)=>vm.runInContext(source,context)};
}

function prepareCampaignForm(ui){ui.run(`state={instances:[{id:'a',name:'Linha A',enabled:true,state:'open',operationalMode:'primary'},{id:'b',name:'Linha B',enabled:true,state:'open'},{id:'c',name:'Linha C',enabled:true,state:'open'},{id:'support',name:'Suporte',role:'support',enabled:true},{id:'paused',name:'Pausada',enabled:true,operationalMode:'paused'}],campaigns:[{id:'campaign',name:'Remessa anterior',status:'paused',routingMode:'round_robin',modelId:'m1',modelVersion:1,template:'Texto antigo',configurationVersion:1,instanceIds:['a'],minDelayMs:30000,maxDelayMs:90000}]};$('#primaryInstance').value='a';$('#routingMode').value='round_robin';$('#campaignAllLines').checked=true;$('#minDelay').value='30';$('#maxDelay').value='90';$('#failoverMode').value='manual';$('#scheduleEnabled').value='true';$('#scheduleStart').value='09:00';$('#scheduleEnd').value='18:00';load=async()=>{};`);}
const pendingCampaignPlan=()=>({pendingCount:22,changedMessages:22,next:{modelName:'Quente',modelVersion:3,instanceIds:['a','b','c'],minDelayMs:30000,maxDelayMs:90000},preview:{message:'Mensagem preenchida para conferir'},reviewToken:'synthetic-review-token',expiresAt:new Date(Date.now()+300000).toISOString()});

test('new round-robin remittances include every enabled dispatch line and the saved model version',async()=>{
  const ui=panel();prepareCampaignForm(ui);
  await ui.run(`$('#createCampaign').onclick()`);
  assert.equal(ui.requests.length,1);const input=JSON.parse(ui.requests[0].body);
  assert.equal(input.modelId,'m1');assert.equal(input.modelVersion,3);assert.deepEqual(input.instanceIds,['a','b','c']);assert.deepEqual(input.fallbackInstanceIds,['b','c']);assert.equal(input.minDelayMs,30000);assert.equal(input.maxDelayMs,90000);
});

test('a single selected line cannot silently create a remittance described as round robin',async()=>{
  const ui=panel();prepareCampaignForm(ui);ui.run(`$('#campaignAllLines').checked=false;`);
  await ui.run(`$('#createCampaign').onclick()`);
  assert.equal(ui.requests.length,0);assert.match(ui.elements.get('notice').textContent,/rodízio precisa de pelo menos duas linhas/);
});

test('line checkboxes let a user leave automatic all-lines mode in one click and keep the choice after refresh',()=>{
  const ui=panel();prepareCampaignForm(ui);ui.run('renderInstances()');
  assert.equal(ui.elements.get('selectCampaignLines').disabled,false);
  assert.match(ui.elements.get('campaignLineChoices').innerHTML,/data-campaign-line="b" checked/);
  ui.run(`$('#campaignLineChoices').onchange({target:{closest:()=>({dataset:{campaignLine:'b'},checked:false})}});`);
  assert.equal(ui.elements.get('campaignAllLines').checked,false);assert.deepEqual(Array.from(ui.run('campaignRouteIds()')),['a','c']);
  ui.run('renderInstances()');assert.deepEqual(Array.from(ui.run('campaignRouteIds()')),['a','c']);
  assert.doesNotMatch(ui.elements.get('campaignLineChoices').innerHTML,/data-campaign-line="b" checked/);
  ui.run(`$('#campaignLineChoices').onchange({target:{closest:()=>({dataset:{campaignLine:'b'},checked:true})}});`);
  assert.deepEqual(Array.from(ui.run('campaignRouteIds()')),['a','b','c']);
});

test('select all restores automatic routing and line selection never mutates an existing campaign',()=>{
  const ui=panel();prepareCampaignForm(ui);ui.run('renderInstances()');const before=ui.run('JSON.stringify(state.campaigns)');
  ui.run(`$('#campaignLineChoices').onchange({target:{closest:()=>({dataset:{campaignLine:'c'},checked:false})}});$('#selectCampaignLines').onclick();`);
  assert.equal(ui.elements.get('campaignAllLines').checked,true);assert.deepEqual(Array.from(ui.run('campaignRouteIds()')),['a','b','c']);
  assert.equal(ui.run('JSON.stringify(state.campaigns)'),before);assert.equal(ui.requests.length,0);
});

test('remittance list exposes the saved model, text, actual lines and interval',()=>{
  const ui=panel();prepareCampaignForm(ui);ui.run('renderCampaigns()');
  const content=ui.elements.get('campaigns').innerHTML;
  assert.match(content,/Texto antigo/);assert.match(content,/30–90 segundos/);assert.match(content,/Rodízio: 1 linha/);assert.match(content,/modelo salvo mudou/);assert.match(content,/Revisar pendentes/);
});

test('campaign exclusion previews counts and requires click confirmation; archived campaigns disappear from operational list',async()=>{
  const ui=panel(async path=>path.endsWith('/preview')?{name:'Campanha anterior',pendingToCancel:22,historicalPreserved:8,reviewToken:'synthetic-token'}:{ok:true});prepareCampaignForm(ui);
  ui.run(`confirm=()=>false;`);await ui.run(`$('#campaigns').onclick({target:{closest:()=>({dataset:{campaignAction:'delete',id:'campaign'}})}})`);assert.equal(ui.requests.length,1);
  ui.run('confirm=()=>true;');await ui.run(`$('#campaigns').onclick({target:{closest:()=>({dataset:{campaignAction:'delete',id:'campaign'}})}})`);assert.equal(ui.requests.length,3);assert.equal(ui.requests[2].method,'DELETE');assert.equal(JSON.parse(ui.requests[2].body).confirmed,true);
  ui.run(`state.campaigns[0].status='archived';state.campaigns[0].deletedAt='2030-11-04T12:00:00Z';renderCampaigns();`);assert.equal(ui.elements.get('campaigns').innerHTML,'Nenhuma campanha criada.');assert.doesNotMatch(ui.elements.get('campaigns').innerHTML,/Remessa anterior/);
});

test('draft revision confirmation shows the proposed message and preserves the remittance name',async()=>{
  const ui=panel();prepareCampaignForm(ui);ui.run(`confirm=message=>{draftConfirmation=message;return false;};`);
  await ui.run(`$('#campaigns').onclick({target:{closest:()=>({dataset:{campaignAction:'update-draft',id:'campaign'}})}})`);
  assert.match(ui.run('draftConfirmation'),/Olá \{\{nome\}\}/);assert.equal(ui.requests.length,0);
});

test('pending review requires a separate confirmation and never activates or resumes the queue',async()=>{
  const ui=panel(async path=>path.endsWith('/preview')?pendingCampaignPlan():{updated:22});prepareCampaignForm(ui);
  await ui.run(`$('#campaigns').onclick({target:{closest:()=>({dataset:{campaignAction:'review-pending',id:'campaign'}})}})`);
  assert.equal(ui.requests.length,1);assert.equal(ui.requests[0].path,'/api/campaigns/campaign/pending/preview');assert.match(ui.elements.get('pendingCampaignMessage').textContent,/Mensagem preenchida/);
  assert.equal(JSON.parse(ui.requests[0].body).name,'Remessa anterior');
  await ui.run(`$('#confirmPendingCampaign').onclick()`);
  assert.equal(ui.requests.length,2);assert.equal(ui.requests[1].path,'/api/campaigns/campaign/pending');const input=JSON.parse(ui.requests[1].body);
  assert.equal(input.confirmed,true);assert.equal(input.reviewToken,'synthetic-review-token');assert.equal(input.expectedConfigurationVersion,1);assert.deepEqual(input.instanceIds,['a']);assert.equal(ui.run('pendingCampaignReview'),null);
});

test('pending review uses the campaign configuration even when Prepare remittance is blank or contains unrelated edits',async()=>{
  const ui=panel(async()=>pendingCampaignPlan());prepareCampaignForm(ui);
  ui.run(`state.campaigns[0].senderName='Atendente salvo';state.campaigns[0].deliverySchedule={enabled:true,weekdays:[1,2,3,4,5],start:'09:00',end:'18:00',timeZone:'America/Sao_Paulo'};$('#senderName').value='';$('#campaignModel').value='';$('#minDelay').value='';$('#primaryInstance').value='';`);
  await ui.run(`$('#campaigns').onclick({target:{closest:()=>({dataset:{campaignAction:'review-pending',id:'campaign'}})}})`);
  assert.equal(ui.requests.length,1);const input=JSON.parse(ui.requests[0].body);
  assert.equal(input.senderName,'Atendente salvo');assert.equal(input.modelId,'m1');assert.equal(input.modelVersion,3);assert.deepEqual(input.instanceIds,['a']);assert.equal(input.minDelayMs,30000);assert.equal(input.deliverySchedule.start,'09:00');
  assert.equal(ui.elements.get('campaignPendingReview').classList.contains('hidden'),false);
});

test('history cleanup needs a preview and click confirmation but no typed phrase',async()=>{
  const ui=panel(async path=>path.endsWith('/preview')?{scope:'panel_only',planId:'cleanup',enabled:true,canConfirm:true,expiresAt:new Date(Date.now()+300000).toISOString(),confirmationText:'APAGAR HISTÓRICO DO PAINEL',counts:{messages:12,media:2,conversations:3}}:{deleted:{messages:12},cleanup:{pending:0}});
  ui.run(`$('#retentionFrom').value='2026-11-01';$('#retentionTo').value='2026-11-04';refreshAfterRetention=async()=>{};`);
  await ui.run(`$('#previewRetention').onclick()`);
  assert.equal(ui.elements.get('retentionConfirmation').value,'');assert.equal(ui.elements.get('confirmRetention').disabled,false);
  ui.run('confirm=()=>false;');await ui.run(`$('#confirmRetention').onclick()`);assert.equal(ui.requests.length,1);
  ui.run('confirm=()=>true;');await ui.run(`$('#confirmRetention').onclick()`);
  assert.equal(ui.requests.length,2);assert.equal(JSON.parse(ui.requests[1].body).confirmation,'APAGAR HISTÓRICO DO PAINEL');assert.equal(ui.run('retentionPlan'),null);
});

test('contact deletion previews selected ids and requires explicit confirmation; file deletion requires one specific file',async()=>{
  const ui=panel(async path=>path.endsWith('/preview')?{planId:'delete',contacts:2,pendingToCancel:1,sourceFile:'Arquivo.pdf'}:{deleted:2,pendingCancelled:1});
  ui.run(`reviewFacets={sources:[],codes:[]};reviewImportStamp='review:synthetic';selectedLeadIds.add('l1');selectedLeadIds.add('l2');load=async()=>{};`);
  await ui.run(`$('#deleteFileLeads').onclick()`);assert.equal(ui.requests.length,0);assert.match(ui.elements.get('notice').textContent,/arquivo específico/);
  ui.run('confirm=()=>false;');await ui.run(`$('#deleteSelectedLeads').onclick()`);assert.equal(ui.requests.length,1);assert.deepEqual(JSON.parse(ui.requests[0].body).ids,['l1','l2']);
  ui.run('confirm=()=>true;');await ui.run(`$('#deleteSelectedLeads').onclick()`);assert.equal(ui.requests.length,3);assert.equal(ui.requests[2].path,'/api/leads/deletion');assert.equal(ui.run('selectedLeadIds.size'),0);
});

test('a changed contact selection invalidates an outstanding deletion preview',async()=>{
  let finish;const ui=panel(()=>new Promise(resolve=>{finish=resolve;}));
  ui.run(`reviewFacets={sources:[],codes:[]};reviewImportStamp='review:synthetic';selectedLeadIds.add('l1');`);
  const pending=ui.run(`$('#deleteSelectedLeads').onclick()`);ui.run(`selectedLeadIds.add('l2');`);finish({planId:'late',contacts:1,pendingToCancel:0});await pending;
  assert.equal(ui.requests.length,1);assert.match(ui.elements.get('notice').textContent,/seleção ou o filtro mudou/);
});

test('starting another pending review immediately invalidates the old save action',async()=>{
  let finish;const ui=panel(async()=>new Promise(resolve=>{finish=resolve;}));prepareCampaignForm(ui);
  ui.run(`pendingCampaignReview={id:'campaign',pendingCount:22,reviewToken:'old'};`);
  const pending=ui.run(`$('#campaigns').onclick({target:{closest:()=>({dataset:{campaignAction:'review-pending',id:'campaign'}})}})`);
  assert.equal(ui.run('pendingCampaignReview'),null);await ui.run(`$('#confirmPendingCampaign').onclick()`);assert.equal(ui.requests.length,1);
  finish(pendingCampaignPlan());await pending;
});

test('editing the message model or cancelling a preview prevents applying the previous pending text',async()=>{
  const ui=panel(async()=>pendingCampaignPlan());prepareCampaignForm(ui);
  await ui.run(`$('#campaigns').onclick({target:{closest:()=>({dataset:{campaignAction:'review-pending',id:'campaign'}})}})`);
  ui.run(`$('#modelText').value='Outro texto';$('#modelText').dispatchEvent(new Event('input'));`);
  await ui.run(`$('#confirmPendingCampaign').onclick()`);assert.equal(ui.requests.length,1);assert.equal(ui.run('pendingCampaignReview'),null);assert.equal(ui.elements.get('pendingCampaignMessage').textContent,'');
});

test('a personal test requires no lead and sends only the reviewed personal recipient once',async()=>{
  const ui=panel(async(path,options)=>path.endsWith('/preview')?{instanceId:'line1',instance:'line',label:'Equipe',phone:'5531999992222',message:'Meu teste'}:{status:'sent'});
  ui.elements.get('testInstance').value='line1';ui.elements.get('testPhone').value='31999992222';ui.elements.get('testMessage').value='Meu teste';
  await ui.run(`$('#previewTestSend').onclick()`);
  assert.match(ui.elements.get('testSendPreview').textContent,/5531999992222/);
  await ui.run(`$('#sendTestMessage').onclick()`);await ui.run(`$('#sendTestMessage').onclick()`);
  assert.deepEqual(ui.requests.map(request=>request.path),['/api/test-messages/preview','/api/test-messages/send']);
  const payload=JSON.parse(ui.requests[1].body);assert.equal(payload.phone,'5531999992222');assert.equal(payload.confirmed,true);assert.equal(payload.leadId,undefined);
  assert.match(ui.elements.get('testSendNotice').textContent,/aceita pelo WhatsApp/);
});

test('test model, source contact and attendant are submitted together and the send uses only rendered text',async()=>{
  const ui=panel(async(path,options)=>path.startsWith('/api/test-messages/contacts')?{items:[{id:'lead1',name:'Ana',plate:'ABC1D23',type:'infraction'}],total:1}:path.endsWith('/preview')?{instanceId:'line1',label:'Equipe',phone:'5531999992222',message:'Olá Ana, sou Edmilson.'}:{status:'sent'});
  ui.run(`$('#testModel').value='m1';$('#testInstance').value='line1';$('#testPhone').value='31999992222';$('#testSenderName').value='Edmilson';`);
  await ui.run(`$('#testModel').onchange()`);ui.run(`$('#testLead').value='lead1';`);
  await ui.run(`$('#previewTestSend').onclick()`);
  const preview=JSON.parse(ui.requests.find(request=>request.path.endsWith('/preview')).body);assert.equal(preview.modelId,'m1');assert.equal(preview.leadId,'lead1');assert.equal(preview.senderName,'Edmilson');
  assert.equal(ui.elements.get('testMessage').value,'Olá Ana, sou Edmilson.');
  await ui.run(`$('#sendTestMessage').onclick()`);
  const sent=JSON.parse(ui.requests.at(-1).body);assert.equal(sent.phone,'5531999992222');assert.equal(sent.message,'Olá Ana, sou Edmilson.');assert.equal(sent.modelId,undefined);assert.equal(sent.leadId,undefined);
});

test('editing a personal test invalidates its preview and cancellation makes no send request',async()=>{
  const ui=panel(async()=>({instanceId:'line1',label:'Equipe',phone:'5531999992222',message:'Meu teste'}));
  ui.run(`$('#testInstance').value='line1';$('#testPhone').value='31999992222';$('#testMessage').value='Meu teste';`);
  await ui.run(`$('#previewTestSend').onclick()`);
  ui.run(`confirm=()=>false;`);await ui.run(`$('#sendTestMessage').onclick()`);assert.equal(ui.requests.length,1);
  ui.run(`$('#testPhone').value='31999993333';$('#testPhone').dispatchEvent(new Event('input'));`);
  await ui.run(`$('#sendTestMessage').onclick()`);assert.equal(ui.requests.length,1);assert.equal(ui.elements.get('sendTestMessage').disabled,true);
});

test('unknown personal test result never triggers an automatic second send',async()=>{
  const ui=panel(async(path)=>path.endsWith('/preview')?{instanceId:'line1',label:'Equipe',phone:'5531999992222',message:'Meu teste'}:{status:'unknown',error:'Confira antes de repetir.'});
  ui.run(`$('#testInstance').value='line1';$('#testPhone').value='31999992222';$('#testMessage').value='Meu teste';`);
  await ui.run(`$('#previewTestSend').onclick()`);await ui.run(`$('#sendTestMessage').onclick()`);await ui.run(`$('#sendTestMessage').onclick()`);
  assert.equal(ui.requests.length,2);assert.equal(ui.elements.get('sendTestMessage').disabled,true);
  assert.match(ui.elements.get('testSendNotice').textContent,/Confira/);
});

test('a personal test response after logout cannot expose the message or recipient',async()=>{
  let finish;const pending=new Promise(resolve=>{finish=resolve;});
  const ui=panel(async()=>pending);ui.run(`$('#testInstance').value='line1';$('#testPhone').value='31999992222';$('#testMessage').value='Mensagem privada';`);
  const request=ui.run(`$('#previewTestSend').onclick()`);
  ui.run('clearAttendanceSession()');finish({label:'Equipe',phone:'5531999992222',message:'Mensagem privada'});await request;
  assert.equal(ui.elements.get('testPhone').value,'');assert.equal(ui.elements.get('testMessage').value,'');
  assert.equal(ui.elements.get('testSendPreview').textContent.includes('Mensagem privada'),false);
});

test('line management shows connected phones and deletion requires a confirmation',async()=>{
  const ui=panel();ui.run(`state={instances:[{id:'line1',name:'linha1',state:'open',phoneNumber:'5531999992222'}]};renderInstances();confirm=()=>false;`);
  assert.match(ui.elements.get('instances').innerHTML,/5531999992222/);assert.match(ui.elements.get('instances').innerHTML,/Excluir linha/);
  const button={dataset:{action:'delete',id:'line1',name:'linha1'}};
  await ui.run(`$('#instances').onclick`)({target:{closest:()=>button}});
  assert.equal(ui.requests.length,0);
});

test('dirty model edits block preview with local error and do not call API',async()=>{
  const ui=panel();
  ui.run(`leads=[{id:'l1',name:'Ana'}];selectedLeadIds.add('l1');editorDirty=true;`);
  await ui.run(`$('#previewMessage').onclick()`);
  assert.equal(ui.requests.length,0);
  assert.match(ui.elements.get('messagePreview').textContent,/Salve as alterações/);
});

test('cancel switching dirty editor restores current model and preserves unsaved text',()=>{
  const ui=panel();
  ui.run(`models.push({id:'m2',name:'Frio',type:'infraction',template:'Outro'});renderModels();fillEditor('m1');$('#modelText').value='Edição não salva';editorDirty=true;confirm=()=>false;$('#modelEditor').value='m2';$('#modelEditor').onchange();`);
  assert.equal(ui.elements.get('modelEditor').value,'m1');
  assert.equal(ui.elements.get('modelText').value,'Edição não salva');
});

test('save submits complete template and optimistic version, then selects saved model',async()=>{
  const ui=panel(async(path,options)=>options.method==='PUT'?{id:'m1'}:[{id:'m1',name:'Quente novo',type:'infraction',template:'Oi {{nome}}',version:4}]);
  ui.run(`$('#modelName').value='Quente novo';$('#modelText').value='Oi {{nome}}';editorDirty=true;`);
  await ui.run(`$('#saveModel').onclick()`);
  assert.equal(ui.requests[0].path,'/api/models/m1');
  assert.deepEqual(JSON.parse(ui.requests[0].body),{name:'Quente novo',type:'infraction',template:'Oi {{nome}}',expectedVersion:3});
  assert.equal(ui.elements.get('campaignModel').value,'m1');
  assert.equal(ui.run('editorDirty'),false);
});

test('saving a model locks the editor and prevents a second in-flight save',async()=>{
  let finish;
  const saved=new Promise(resolve=>{finish=resolve;});
  const ui=panel(async(_path,options)=>options.method==='PUT'?saved:[{id:'m1',name:'Quente',type:'infraction',template:'Texto salvo {{nome}}',version:4}]);
  ui.run(`$('#modelText').value='Texto salvo {{nome}}';editorDirty=true;`);
  const pending=ui.run(`$('#saveModel').onclick()`);
  for(const id of ['saveModel','modelEditor','modelName','modelType','modelText','newModel','deleteModel'])assert.equal(ui.elements.get(id).disabled,true,id);
  assert.equal(ui.elements.get('variableButtons').children[0].disabled,true);
  await ui.run(`$('#saveModel').onclick()`);
  assert.equal(ui.requests.length,1);
  finish({id:'m1'});
  await pending;
  for(const id of ['saveModel','modelEditor','modelName','modelType','modelText','newModel','deleteModel'])assert.equal(ui.elements.get(id).disabled,false,id);
  assert.equal(ui.elements.get('variableButtons').children[0].disabled,false);
  assert.equal(ui.elements.get('modelText').value,'Texto salvo {{nome}}');
  assert.equal(ui.run('editorVersion'),4);
});

test('a failed model save unlocks controls and preserves the unsaved draft',async()=>{
  const ui=panel(async()=>{throw new Error('Não foi possível salvar.');});
  ui.run(`$('#modelText').value='Meu texto ainda não salvo';editorDirty=true;`);
  await ui.run(`$('#saveModel').onclick()`);
  assert.equal(ui.elements.get('modelText').disabled,false);
  assert.equal(ui.elements.get('saveModel').disabled,false);
  assert.equal(ui.elements.get('modelText').value,'Meu texto ainda não salvo');
  assert.equal(ui.run('editorDirty'),true);
  assert.match(ui.elements.get('modelNotice').textContent,/Não foi possível salvar/);
});

test('infraction filter clears hidden selection and select visible chooses only matching code',()=>{
  const ui=panel();
  ui.run(`leads=[{id:'a',infractionCode:'100-00'},{id:'b',infractionCode:'200-00'}];selectedLeadIds.add('b');$('#infractionFilter').value='100-00';$('#infractionFilter').onchange();$('#selectAll').onclick();`);
  assert.equal(ui.run(`JSON.stringify([...selectedLeadIds])`),'["a"]');
});

test('equivalent full infraction codes share one formatted filter and selection',()=>{
  const ui=panel();
  ui.run(`leads=[{id:'a',infractionCode:'50100'},{id:'b',infractionCode:'501-00'}];renderLeads();`);
  assert.equal(ui.elements.get('infractionFilter').children[1].text,'501-00');
  assert.equal(ui.elements.get('infractionFilter').children[1].value,'501-00');
  assert.equal(ui.elements.get('infractionFilter').children.length,2);
  ui.run(`$('#infractionFilter').value='501-00';$('#selectAll').onclick();`);
  assert.equal(ui.run('selectedLeadIds.size'),2);
  assert.match(ui.elements.get('leads').innerHTML,/501-00/);
});

test('preview request uses saved model and stale response cannot replace cleared preview',async()=>{
  let finish;
  const response=new Promise(resolve=>{finish=resolve;});
  const ui=panel(()=>response);
  ui.run(`leads=[{id:'l1',name:'Ana'}];selectedLeadIds.add('l1');`);
  const pending=ui.run(`$('#previewMessage').onclick()`);
  assert.deepEqual(JSON.parse(ui.requests[0].body),{leadId:'l1',senderName:'Maria',modelId:'m1',modelVersion:3});
  ui.run(`$('#senderName').value='Novo';resetPreview();`);
  finish({message:'Mensagem antiga'});
  await pending;
  assert.match(ui.elements.get('messagePreview').textContent,/Selecione exatamente/);
});

test('source file and infraction filters combine and discard hidden selections',()=>{
  const ui=panel();
  ui.run(`leads=[{id:'a',sourceFile:'edital-a.pdf',infractionCode:'50100'},{id:'b',sourceFile:'edital-b.pdf',infractionCode:'50100'},{id:'c',sourceFile:'edital-a.pdf',infractionCode:'20000'}];selectedLeadIds.add('b');$('#sourceFileFilter').value='edital-a.pdf';$('#sourceFileFilter').onchange();$('#infractionFilter').value='501-00';$('#infractionFilter').onchange();$('#selectAll').onclick();`);
  assert.equal(ui.run(`JSON.stringify([...selectedLeadIds])`),'["a"]');
});

test('refresh discards selections that moved outside the current source file filter',()=>{
  const ui=panel();
  ui.run(`leads=[{id:'a',sourceFile:'edital-a.pdf',infractionCode:'50100'},{id:'b',sourceFile:'edital-a.pdf',infractionCode:'50100'}];$('#sourceFileFilter').value='edital-a.pdf';selectedLeadIds.add('a');renderLeads();leads[0].sourceFile='edital-b.pdf';renderLeads();`);
  assert.equal(ui.run('selectedLeadIds.size'),0);
  assert.equal(ui.elements.get('sourceFileFilter').value,'edital-a.pdf');
  assert.doesNotMatch(ui.elements.get('leads').innerHTML,/data-lead-id="a"/);
  assert.equal(ui.elements.get('selectionInfo').textContent,'Nenhum lead selecionado.');
});

test('central send guard refuses messages when attendance is disabled',async()=>{
  const ui=panel();
  ui.run(`activeConversation={id:'c1',instance:'line-a'};attendanceSettings={attendanceEnabled:false};$('#attendanceText').value='Oi';`);
  await ui.run('sendAttendance()');
  assert.equal(ui.requests.length,0);
  assert.match(ui.elements.get('attendanceNotice').textContent,/desligados/);
});

test('central renders incoming content safely and preserves line identity',()=>{
  const ui=panel();
  ui.run(`activeConversation={id:'c1',name:'Ana',instance:'linha-a',messages:[{id:'msg1',direction:'inbound',type:'text',text:'<img src=x onerror=alert(1)>',at:'2026-10-13T12:00:00Z'}]};renderConversation();`);
  assert.match(ui.elements.get('conversationOrigin').textContent,/linha-a/);
  assert.match(ui.elements.get('conversationMessages').innerHTML,/&lt;img/);
  assert.doesNotMatch(ui.elements.get('conversationMessages').innerHTML,/<img/);
});

test('support and attendance lines are excluded from campaign dropdowns',()=>{
  const ui=panel();
  ui.run(`state={instances:[{id:'d',name:'disparo',role:'dispatch'},{id:'a',name:'atendimento',role:'attendance'},{id:'s',name:'suporte',role:'support'}]};renderInstances();`);
  assert.deepEqual(ui.elements.get('primaryInstance').children.map(item=>item.value),['d']);
  assert.deepEqual(ui.elements.get('fallbackInstances').children.map(item=>item.value),['d']);
});

test('dashboard requests selected period and temperature and preserves real zero counts',async()=>{
  const ui=panel(async()=>({totals:{contactsApproached:2,responded:0,withoutResponse:2,hotLeads:0,responseRate:0},temperatures:{cold:0,warm:0,hot:0,unclassified:2},series:[]}));
  ui.run(`$('#dashboardPeriod').value='7';$('#dashboardTemperature').value='unclassified';`);
  await ui.run('loadDashboard()');
  assert.equal(ui.requests[0].path,'/api/expansion/dashboard?periodDays=7&temperature=unclassified');
  assert.match(ui.elements.get('dashboardMetrics').innerHTML,/<strong>0<\/strong>/);
  assert.match(ui.elements.get('temperatureDistribution').innerHTML,/Não classificado/);
  assert.match(ui.elements.get('responseChart').innerHTML,/Nenhum envio confirmado/);
});

test('late dashboard responses cannot overwrite a newer filter result',async()=>{
  let finishFirst;
  const first=new Promise(resolve=>{finishFirst=resolve;});
  let calls=0;
  const ui=panel(async()=>++calls===1?first:{totals:{contactsApproached:3},series:[]});
  const pending=ui.run('loadDashboard()');
  ui.run(`$('#dashboardTemperature').value='warm';`);
  await ui.run('loadDashboard()');
  const latest=ui.elements.get('dashboardMetrics').innerHTML;
  finishFirst({totals:{contactsApproached:999},series:[]});await pending;
  assert.equal(ui.elements.get('dashboardMetrics').innerHTML,latest);
  assert.doesNotMatch(latest,/>999</);
});

test('remittance details do not reappear after the user closes a pending request',async()=>{
  let finish;
  const response=new Promise(resolve=>{finish=resolve;});
  const ui=panel(()=>response);
  const pending=ui.run(`loadRemittanceDetail('remittance-1')`);
  ui.run(`$('#closeRemittanceDetail').onclick()`);
  finish({name:'Resultado atrasado',items:[{displayName:'Contato'}]});await pending;
  assert.notEqual(ui.elements.get('remittanceDetailTitle').textContent,'Resultado atrasado');
  assert.equal(ui.run('currentRemittanceId'),'');
});

test('delivery read does not become replied or a temperature inferred from a model name',()=>{
  const ui=panel();
  const markup=ui.run(`recipientRowsHtml([{displayName:'<script>nome</script>',status:'sent',deliveryStatus:'read',responded:false,temperature:'Quente',message:'<img src=x>'}],true)`);
  assert.match(markup,/Lido/);
  assert.match(markup,/Sem resposta/);
  assert.match(markup,/&lt;script&gt;nome/);
  assert.doesNotMatch(markup,/<script>/);
  assert.match(ui.run(`temperatureBadge('Quente')`),/Não classificado/);
});

test('temperature settings load without writes and a new rule requires explicit criteria',async()=>{
  const ui=panel(async()=>({enabled:false,version:1,rules:[]}));
  await ui.run('loadTemperatureSettings()');
  assert.equal(ui.requests.length,1);assert.equal(ui.requests[0].path,'/api/temperature/settings');
  assert.equal(ui.requests[0].method,undefined);
  assert.equal(ui.elements.get('temperatureEnabled').checked,false);
  ui.run(`$('#addTemperatureRule').onclick()`);
  assert.equal(ui.run('temperatureDraft.rules[0].temperature'),'');
  assert.equal(ui.run('temperatureDraft.rules[0].conditions[0].value'),'');
  assert.equal(ui.run('temperatureDraft.enabled'),false);
  assert.equal(ui.requests.length,1);
});

test('saving inactive temperature criteria uses expected version without enabling classification',async()=>{
  const ui=panel(async(_path,options)=>options.method==='PUT'?{...JSON.parse(options.body),version:2}:{enabled:false,version:1,rules:[]});
  await ui.run('loadTemperatureSettings()');
  ui.run(`temperatureDraft.rules=[{name:'Critério aprovado',temperature:'warm',conditions:[{field:'type',operator:'equals',value:'process'}]}];temperatureDirty=true;`);
  await ui.run(`$('#saveTemperatureRules').onclick()`);
  const payload=JSON.parse(ui.requests[1].body);
  assert.equal(payload.enabled,false);assert.equal(payload.expectedVersion,1);
  assert.equal(ui.run('temperatureDirty'),false);assert.equal(ui.run('temperatureConfig.version'),2);
  assert.equal(ui.elements.get('temperatureControls').disabled,false);
});

test('retention preview shows counts but cannot confirm while the scope is disabled',async()=>{
  const ui=panel(async()=>({scope:'panel_only',planId:'preview-only',enabled:false,canConfirm:false,expiresAt:new Date(Date.now()+300000).toISOString(),confirmationText:'APAGAR HISTÓRICO DO PAINEL',counts:{messages:12,media:2,conversations:3}}));
  ui.run(`$('#retentionFrom').value='2026-11-01';$('#retentionTo').value='2026-11-04';`);
  await ui.run(`$('#previewRetention').onclick()`);
  assert.equal(ui.requests.length,1);assert.equal(ui.requests[0].path,'/api/retention/preview');
  assert.equal(ui.elements.get('retentionConfirmationControls').disabled,true);
  ui.run(`$('#retentionConfirmation').value='APAGAR HISTÓRICO DO PAINEL';`);
  await ui.run(`$('#confirmRetention').onclick()`);
  assert.equal(ui.requests.length,1);
  assert.equal(ui.run('retentionCanConfirm()'),false);
  assert.match(ui.elements.get('retentionNotice').textContent,/não está habilitada/);
});

test('changing cleanup dates invalidates a pending retention preview',async()=>{
  let finish;
  const response=new Promise(resolve=>{finish=resolve;});
  const ui=panel(()=>response);
  ui.run(`$('#retentionFrom').value='2026-11-01';$('#retentionTo').value='2026-11-04';`);
  const pending=ui.run(`$('#previewRetention').onclick()`);
  ui.run(`$('#retentionFrom').value='2026-11-03';$('#retentionFrom').dispatchEvent(new Event('input'));`);
  finish({scope:'panel_only',planId:'stale-plan',enabled:true,canConfirm:true,expiresAt:new Date(Date.now()+300000).toISOString(),counts:{messages:12}});
  await pending;
  assert.equal(ui.run('retentionPlan'),null);
  assert.equal(ui.elements.get('confirmRetention').disabled,true);
});

test('paged review keeps selected ids from other pages and counts the whole selection',()=>{
  const ui=panel();
  ui.run(`leads=[{id:'page-2',name:'Contato desta página'}];reviewFacets={sources:[],codes:[]};reviewPagination={page:2,pageSize:50,total:1000,totalPages:20};selectedLeadIds.add('page-1');selectedLeadIds.add('page-2');renderLeads();`);
  assert.equal(ui.run('selectedLeadIds.size'),2);
  assert.equal(ui.elements.get('selectionInfo').textContent,'2 lead(s) selecionado(s).');
  assert.match(ui.elements.get('reviewPage').textContent,/Página 2 de 20/);
});

test('select all filtered review uses ids only and includes unloaded pages',async()=>{
  const ids=Array.from({length:1000},(_,index)=>'lead-'+index);
  const ui=panel(async()=>({ids,total:ids.length}));
  ui.run(`leads=[{id:'lead-0',name:'Primeiro'}];reviewFacets={sources:[],codes:[]};reviewPagination={page:1,pageSize:50,total:1000,totalPages:20};`);
  await ui.run(`$('#selectFiltered').onclick()`);
  assert.equal(ui.requests.length,1);assert.match(ui.requests[0].path,/^\/api\/review\/selection\?/);
  assert.equal(ui.run('selectedLeadIds.size'),1000);
  assert.equal(ui.elements.get('selectionInfo').textContent,'1000 lead(s) selecionado(s).');
});

test('bulk selection cannot preview only the one selected row loaded on the current page',async()=>{
  const ui=panel();
  ui.run(`leads=[{id:'visible',name:'Contato'}];selectedLeadIds.add('visible');selectedLeadIds.add('another-page');`);
  await ui.run(`$('#previewMessage').onclick()`);
  assert.equal(ui.requests.length,0);
  assert.match(ui.elements.get('messagePreview').textContent,/Selecione exatamente um lead desta página/);
  assert.match(ui.elements.get('messagePreview').textContent,/Leads → Revisar contatos para a próxima remessa/);
});

test('import revision changes revalidate bulk ids against the current file filter',async()=>{
  const ui=panel(async()=>({ids:['still-in-file'],total:1}));
  ui.run(`reviewGeneration=3;reviewImportStamp='previous-import';selectedLeadIds.add('moved-to-other-file');selectedLeadIds.add('still-in-file');`);
  await ui.run(`applyReviewData({importRevision:'new-import',items:[{id:'still-in-file'}],facets:{sources:[],codes:[]},pagination:{page:1,total:1,totalPages:1}},3)`);
  assert.equal(ui.run(`JSON.stringify([...selectedLeadIds])`),'["still-in-file"]');
  assert.match(ui.requests[0].path,/\/api\/review\/selection\?/);
  assert.equal(ui.run('reviewImportStamp'),'new-import');
});

test('newest conversation refresh preserves older loaded messages and deduplicates ids',()=>{
  const ui=panel();
  const merged=ui.run(`activeConversation={id:'c1',messages:[{id:'old',at:'2026-11-04T10:00:00Z'},{id:'same',at:'2026-11-04T11:00:00Z',status:'sent'}],messagePagination:{total:100,pageSize:50,hasMore:true,nextBefore:'old'}};mergeConversation({id:'c1',messages:[{id:'same',at:'2026-11-04T11:00:00Z',status:'read'},{id:'new',at:'2026-11-04T12:00:00Z'}],messagePagination:{total:101,pageSize:50,hasMore:true,nextBefore:'same'}})`);
  assert.deepEqual(Array.from(merged.messages,message=>message.id),['old','same','new']);
  assert.equal(merged.messages[1].status,'read');assert.equal(merged.messagePagination.nextBefore,'old');assert.equal(merged.messagePagination.total,101);
});

test('a burst without overlap adopts the new cursor so skipped messages remain reachable',()=>{
  const ui=panel();
  const merged=ui.run(`activeConversation={id:'c1',messages:[{id:'old',at:'2026-11-04T10:00:00Z'}],messagePagination:{total:50,pageSize:50,hasMore:false,nextBefore:''}};mergeConversation({id:'c1',messages:[{id:'burst-last-window',at:'2026-11-04T12:00:00Z'}],messagePagination:{total:200,pageSize:50,hasMore:true,nextBefore:'burst-last-window'}})`);
  assert.equal(merged.messages.length,2);assert.equal(merged.messagePagination.hasMore,true);assert.equal(merged.messagePagination.nextBefore,'burst-last-window');
});

test('history cleanup followed by new arrivals invalidates cached messages even when the total stays equal',()=>{
  const ui=panel();
  const merged=ui.run(`activeConversation={id:'c1',historyRevision:0,messages:[{id:'deleted',text:'Apagada'}],messagePagination:{total:1,pageSize:50,hasMore:false}};mergeConversation({id:'c1',historyRevision:1,messages:[{id:'new',text:'Nova'}],messagePagination:{total:1,pageSize:50,hasMore:false}})`);
  assert.deepEqual(Array.from(merged.messages,message=>message.id),['new']);
});

test('an empty server history clears a previously cached unpaginated conversation',()=>{
  const ui=panel();
  const merged=ui.run(`activeConversation={id:'c1',messages:[{id:'deleted',text:'Apagada'}]};mergeConversation({id:'c1',messages:[],messagePagination:{total:0,pageSize:50,hasMore:false}})`);
  assert.equal(merged.messages.length,0);
});

test('a delayed history page from before cleanup cannot restore a purged message',()=>{
  const ui=panel();
  const merged=ui.run(`activeConversation={id:'c1',historyRevision:2,messages:[{id:'new'}]};mergeConversation({id:'c1',historyRevision:1,messages:[{id:'deleted'}]},{older:true})`);
  assert.deepEqual(Array.from(merged.messages,message=>message.id),['new']);
});

test('a purged selected conversation clears the chat and recipient while keeping empty new chats open',()=>{
  const ui=panel();
  ui.run(`conversations=[];renderConversation=()=>{};activeConversation={id:'c1',messages:[{id:'deleted'}]};claimedConversation='c1';$('#attendanceText').value='Rascunho';`);
  assert.equal(ui.run(`clearPurgedSelection({id:'c1',messages:[]})`),false);
  assert.equal(ui.run(`clearPurgedSelection({id:'c1',historyClearedAt:'2026-11-07T16:44:15Z',messages:[]})`),true);
  assert.equal(ui.run('activeConversation'),null);
  assert.equal(ui.run('claimedConversation'),'');
  assert.equal(ui.elements.get('attendanceText').value,'');
});

test('prepending pages retains stable order for equal timestamps and uses the earlier cursor',()=>{
  const ui=panel();
  const merged=ui.run(`activeConversation={id:'c1',messages:[{id:'later',at:'2026-11-04T10:00:00Z'}],messagePagination:{total:100,pageSize:50,hasMore:true,nextBefore:'later'}};mergeConversation({id:'c1',messages:[{id:'earlier',at:'2026-11-04T10:00:00Z'}],messagePagination:{total:100,pageSize:50,hasMore:true,nextBefore:'earlier'}},{older:true})`);
  assert.deepEqual(Array.from(merged.messages,message=>message.id),['earlier','later']);assert.equal(merged.messagePagination.nextBefore,'earlier');
});

test('server-filtered attendance pages preserve matches from indexed fields absent in summaries',()=>{
  const ui=panel();
  ui.run(`conversations=[{id:'c1',name:'Ana',phone:'5551999990001',instance:'line-a',lastMessage:'Mensagem'}];attendancePagination={page:1,pageSize:50,total:1,totalPages:1};$('#conversationSearch').value='ABC1D23';renderConversations();`);
  assert.match(ui.elements.get('conversationList').innerHTML,/data-conversation="c1"/);
  assert.match(ui.elements.get('conversationList').innerHTML,/Ana/);
});

test('a failed cursor recovery preserves loaded messages and draft and reports the network error',async()=>{
  let calls=0;
  const ui=panel(async()=>{if(++calls===1){const error=new Error('Cursor removido');error.status=409;throw error;}throw new Error('Rede indisponível');});
  ui.run(`activeConversation={id:'c1',messages:[{id:'kept'}],messagePagination:{total:100,pageSize:50,hasMore:true,nextBefore:'removed'}};$('#attendanceText').value='Rascunho preservado';`);
  await ui.run(`$('#olderConversationMessages').onclick()`);
  assert.equal(ui.requests.length,2);
  assert.equal(ui.elements.get('attendanceText').value,'Rascunho preservado');
  assert.equal(ui.run('activeConversation.messages[0].id'),'kept');
  assert.match(ui.elements.get('attendanceNotice').textContent,/Rede indisponível/);
  assert.equal(ui.run('loadingOlderMessages'),false);
  assert.equal(ui.elements.get('olderConversationMessages').disabled,false);
});

test('a number changed by QR cannot reassign the sender of an earlier remittance',()=>{
  const ui=panel();
  ui.run(`state={instances:[{name:'same-line',phoneNumber:'5511988880001'}]};historicalRecipient={displayName:'Destinatário',phone:'5511977770000',instanceName:'same-line',senderPhone:'5511988880001',status:'sent'};`);
  const before=ui.run(`recipientRowsHtml([historicalRecipient],true)`);
  ui.run(`state.instances[0].phoneNumber='5511966660002';`);
  const after=ui.run(`recipientRowsHtml([historicalRecipient],true)`);
  assert.equal(after,before);
  assert.match(after,/Linha: same-line · Número que envia: 5511988880001/);
  assert.doesNotMatch(after,/5511966660002/);
  const legacy=ui.run(`recipientRowsHtml([{...historicalRecipient,senderPhone:''}],true)`);
  assert.match(legacy,/Número que envia: Número não registrado/);
  assert.doesNotMatch(legacy,/5511988880001|5511966660002/);
  const untrusted=ui.run(`recipientRowsHtml([{...historicalRecipient,senderPhone:'<img src=x onerror=alert(1)>'}],true)`);
  assert.match(untrusted,/&lt;img/);assert.doesNotMatch(untrusted,/<img/);
});

test('an event received late shows the message time rather than the ingestion time',()=>{
  const ui=panel();
  ui.run(`conversations=[{id:'delayed',name:'Mensagem atrasada',instance:'same-line',lastMessage:'Recebida com atraso',lastMessageAt:'2026-11-04T12:00:00Z',updatedAt:'2026-11-05T19:00:00Z'}];renderConversations();`);
  const markup=ui.elements.get('conversationList').innerHTML;
  assert.match(markup,/04\/11\/2026, 09:00:00/);
  assert.doesNotMatch(markup,/05\/11\/2026|16:00:00/);
  ui.run(`conversations[0].lastMessageAt='';conversations[0].lastMessage={text:'Evento legado',originalAt:'2026-11-04T11:00:00Z',at:'2026-11-05T19:00:00Z'};renderConversations();`);
  assert.match(ui.elements.get('conversationList').innerHTML,/04\/11\/2026, 08:00:00/);
  assert.doesNotMatch(ui.elements.get('conversationList').innerHTML,/05\/11\/2026/);
  ui.run(`conversations[0].lastMessage='Sem horário de mensagem';renderConversations();`);
  assert.match(ui.elements.get('conversationList').innerHTML,/Horário indisponível/);
  assert.doesNotMatch(ui.elements.get('conversationList').innerHTML,/05\/11\/2026/);
});

test('an external visitor sees an accessible login before authenticating',()=>{
  const ui=panel();
  ui.run(`connectorMode=false;state=null;teamToken='';renderAccessState();`);
  assert.equal(ui.elements.get('teamLogin').classList.contains('hidden'),false);
  assert.equal(ui.elements.get('teamAccessDetails').open,true);
  assert.equal(ui.elements.get('teamUsername').classList.contains('hidden'),false);
  assert.equal(ui.elements.get('teamAccessToggle').getAttribute('aria-expanded'),'true');
  assert.equal(ui.elements.get('teamLogout').classList.contains('hidden'),true);
});

test('a recognized connector keeps login out of the dashboard and offers the external team address',()=>{
  const ui=panel();
  ui.run(`connectorMode=true;renderAccessState();`);
  assert.equal(ui.elements.get('teamLogin').classList.contains('hidden'),true);
  assert.equal(ui.elements.get('teamAccessDetails').open,false);
  ui.run(`$('#teamAccessToggle').onclick()`);
  assert.equal(ui.elements.get('teamLogin').classList.contains('hidden'),false);
  assert.equal(ui.elements.get('teamUsername').classList.contains('hidden'),true);
  assert.equal(ui.elements.get('teamAccessOnline').classList.contains('hidden'),false);
  assert.match(ui.elements.get('teamAccessHint').textContent,/acesso protegido do conector/);
  assert.equal(ui.requests.length,0);
});

test('the compact authenticated account exposes logout and restores login after the session ends',()=>{
  const ui=panel();
  ui.run(`connectorMode=false;teamToken='session';teamPrincipal={role:'admin'};teamView=true;renderAccessState();`);
  assert.equal(ui.elements.get('teamLogin').classList.contains('hidden'),true);
  ui.run(`$('#teamAccessToggle').onclick()`);
  assert.equal(ui.elements.get('teamLogout').classList.contains('hidden'),false);
  assert.equal(ui.elements.get('teamPassword').classList.contains('hidden'),true);
  ui.run(`teamToken='';teamPrincipal=null;teamAccessOpen=false;state={dispatchEnabled:false};attendanceLoggedOut=true;renderAccessState();`);
  assert.equal(ui.elements.get('teamLogin').classList.contains('hidden'),false);
  assert.equal(ui.elements.get('teamLoginButton').classList.contains('hidden'),false);
  assert.equal(ui.elements.get('teamLogout').classList.contains('hidden'),true);
});

test('a stale approval keeps 16 selections, refreshes valid ids explicitly and never repeats the approval',async()=>{
  const ids=Array.from({length:16},(_,index)=>'lead-'+index),valid=ids.slice(0,15);
  const ui=panel(async(path,options)=>{
    if(options.method==='POST'){const error=new Error('A base foi atualizada depois da seleção.');error.status=409;throw error;}
    if(path.startsWith('/api/review/selection?'))return {ids:valid,total:valid.length};
    if(path.startsWith('/api/review/leads?'))return {importRevision:'review-new',items:valid.map(id=>({id})),facets:{sources:[],codes:[]},pagination:{page:1,pageSize:50,total:15,totalPages:1}};
    throw new Error('Unexpected request');
  });
  ui.run(`reviewFacets={sources:[],codes:[]};reviewImportStamp='review-old';leads=${JSON.stringify(ids.map(id=>({id})))};leads.forEach(lead=>selectedLeadIds.add(lead.id));`);
  await ui.run(`$('#approveLeads').onclick()`);
  assert.equal(ui.run('selectedLeadIds.size'),16);
  assert.equal(ui.run('reviewImportStamp'),'review-old');
  assert.match(ui.elements.get('reviewNotice').textContent,/Atualizar seleção/);
  assert.equal(ui.elements.get('approveLeads').disabled,true);
  await ui.run(`$('#approveLeads').onclick()`);
  assert.equal(ui.requests.length,1,'a blocked retry must not send another POST');
  await ui.run(`$('#refreshReviewSelection').onclick()`);
  assert.equal(ui.requests.filter(request=>request.method==='POST').length,1);
  assert.equal(ui.requests.filter(request=>request.path.startsWith('/api/review/')).length,2);
  assert.deepEqual(Array.from(ui.run('[...selectedLeadIds]')),valid);
  assert.equal(ui.run('reviewImportStamp'),'review-new');
  assert.equal(ui.elements.get('approveLeads').disabled,false);
  assert.match(ui.elements.get('reviewNotice').textContent,/1 contato\(s\) que saíram do filtro/);
  assert.match(ui.elements.get('reviewNotice').textContent,/Nenhuma aprovação ou ativação foi repetida/);
});

test('a stale campaign activation reports the selection conflict without automatic queue retry',async()=>{
  const ui=panel(async()=>{const error=new Error('Há contatos que não pertencem mais ao filtro escolhido.');error.status=409;throw error;});
  ui.run(`state={campaigns:[{id:'campaign',status:'draft',configurationVersion:1,instanceIds:[],template:'Texto revisado'}]};reviewFacets={sources:[],codes:[]};reviewImportStamp='review-old';selectedLeadIds.add('chosen');activationButton={dataset:{campaignAction:'activate',id:'campaign'},disabled:false};`);
  await ui.run(`$('#campaigns').onclick({target:{closest:()=>activationButton}})`);
  assert.equal(ui.requests.length,1);assert.equal(ui.requests[0].path,'/api/campaigns/campaign/activate');
  assert.equal(ui.run('selectedLeadIds.size'),1);
  assert.match(ui.elements.get('reviewNotice').textContent,/não pertencem mais ao filtro/);
  assert.match(ui.elements.get('reviewNotice').textContent,/Nenhuma ação será repetida automaticamente/);
  await ui.run(`$('#campaigns').onclick({target:{closest:()=>activationButton}})`);
  assert.equal(ui.requests.length,1);
});

test('refresh data in Leads refreshes the review and revalidates the whole selected set for managers',async()=>{
  const ui=panel(async path=>{
    if(path.startsWith('/api/expansion/leads?'))return {items:[],pagination:{page:1,total:0,totalPages:0}};
    if(path.startsWith('/api/review/selection?'))return {ids:['chosen'],total:1};
    if(path.startsWith('/api/review/leads?'))return {importRevision:'same-revision',items:[{id:'chosen'}],facets:{sources:[],codes:[]},pagination:{page:1,pageSize:50,total:1,totalPages:1}};
    throw new Error('Unexpected request');
  });
  ui.run(`activeArea='leads';reviewFacets={sources:[],codes:[]};reviewImportStamp='same-revision';selectedLeadIds.add('chosen');selectedLeadIds.add('removed');`);
  await ui.run(`$('#pageRefresh').onclick()`);
  assert.equal(ui.requests.length,3);
  assert.equal(ui.requests.every(request=>!request.method),true);
  assert.equal(ui.requests.some(request=>request.path.startsWith('/api/expansion/leads?')),true);
  assert.equal(ui.run(`JSON.stringify([...selectedLeadIds])`),'["chosen"]');
});

test('a failed membership refresh preserves selected ids and keeps confirmation blocked',async()=>{
  const ui=panel(async path=>{
    if(path.startsWith('/api/review/leads?'))return {importRevision:'new',items:[{id:'chosen'}],facets:{sources:[],codes:[]},pagination:{page:1,pageSize:50,total:1,totalPages:1}};
    throw new Error('Falha de rede ao conferir os contatos');
  });
  ui.run(`reviewFacets={sources:[],codes:[]};reviewImportStamp='old';reviewNeedsRefresh=true;selectedLeadIds.add('chosen');`);
  await ui.run(`$('#refreshReviewSelection').onclick()`);
  assert.equal(ui.run('selectedLeadIds.size'),1);
  assert.equal(ui.run('reviewImportStamp'),'old');
  assert.equal(ui.elements.get('approveLeads').disabled,true);
  assert.match(ui.elements.get('reviewNotice').textContent,/Falha de rede/);
  assert.equal(ui.requests.every(request=>!request.method),true);
});

test('the team access link follows the current HTTPS host instead of the previous VPS',()=>{
  const ui=panel();
  ui.run(`connectorMode=false;window.location={protocol:'https:',origin:'https://nova-equipe.example:8443'};renderAccessState();`);
  assert.equal(ui.elements.get('teamAccessOnline').href,'https://nova-equipe.example:8443/');
  ui.run(`window.location={protocol:'https:',origin:'https://outro-painel.example'};renderAccessState();`);
  assert.equal(ui.elements.get('teamAccessOnline').href,'https://outro-painel.example/');
  assert.doesNotMatch(html,/href="https:\/\/srv2036112\.hstgr\.cloud\//);
});

test('a connector uses a safe HTTPS upstream and rejects executable or credential-bearing links',()=>{
  const ui=panel();
  ui.run(`connectorMode=true;connector={upstreamHttpsURL:'https://equipe.example'};window.location={protocol:'http:',origin:'http://127.0.0.1:3100'};renderAccessState();`);
  assert.equal(ui.elements.get('teamAccessOnline').href,'https://equipe.example/');
  for(const candidate of ['javascript:alert(1)','data:text/html,unsafe','http://equipe.example','https://usuario:senha@equipe.example','https://equipe.example/?token=private']){
    ui.run(`connector.upstreamHttpsURL=${JSON.stringify(candidate)};renderAccessState();`);
    assert.equal(ui.elements.get('teamAccessOnline').href,'https://srv2131161.hstgr.cloud/');
  }
  ui.run(`connector={};renderAccessState();`);
  assert.equal(ui.elements.get('teamAccessOnline').href,'https://srv2131161.hstgr.cloud/');
  assert.equal(ui.requests.length,0);
});

test('my access is available to both team roles and never to shared or connector credentials',()=>{
  const ui=panel();
  for(const role of ['operator','admin']){
    ui.run(`connectorMode=false;teamToken='session';teamPrincipal={id:'user-${role}',username:'conta-${role}',role:'${role}'};renderAccessState();`);
    assert.equal(ui.elements.get('teamAccount').classList.contains('hidden'),false);
    assert.equal(ui.elements.get('teamAccount').disabled,false);
    assert.equal(ui.elements.get('accountUsername').value,'conta-'+role);
  }
  ui.run(`teamToken='';teamPrincipal=null;$('#token').value='shared-token';renderAccessState();`);
  assert.equal(ui.elements.get('teamAccount').classList.contains('hidden'),true);
  assert.equal(ui.elements.get('teamAccount').disabled,true);
  ui.run(`connectorMode=true;renderAccessState();`);
  assert.equal(ui.elements.get('teamAccount').classList.contains('hidden'),true);
  assert.equal(ui.requests.length,0);
});

test('a mismatched new password is rejected locally without changing the current session',async()=>{
  const ui=panel();
  ui.run(`connectorMode=false;teamToken='session';teamPrincipal={id:'u1',username:'usuario',role:'operator'};renderAccessState();$('#accountCurrentPassword').value='fixture-current';$('#accountNewPassword').value='fixture-new-password';$('#accountConfirmPassword').value='different-fixture';`);
  await ui.run(`$('#saveTeamAccount').onclick()`);
  assert.equal(ui.requests.length,0);
  assert.equal(ui.run('teamToken'),'session');
  assert.match(ui.elements.get('teamAccountNotice').textContent,/confirmação.*não confere/);
  assert.doesNotMatch(ui.elements.get('teamAccountNotice').textContent,/fixture/);
});

test('my access validates username, current password and new password length before requesting',async()=>{
  for(const [username,currentPassword,newPassword] of [['bad username','current',''],['valid-user','',''],['valid-user','current','short'],['valid-user','current','x'.repeat(257)]]){
    const ui=panel();
    ui.run(`connectorMode=false;teamToken='session';teamPrincipal={id:'u1',username:'usuario',role:'admin'};renderAccessState();$('#accountUsername').value=${JSON.stringify(username)};$('#accountCurrentPassword').value=${JSON.stringify(currentPassword)};$('#accountNewPassword').value=${JSON.stringify(newPassword)};$('#accountConfirmPassword').value=${JSON.stringify(newPassword)};`);
    await ui.run(`$('#saveTeamAccount').onclick()`);
    assert.equal(ui.requests.length,0);assert.equal(ui.run('teamToken'),'session');
    assert.ok(ui.elements.get('teamAccountNotice').textContent);
  }
});

test('saving my access uses the team token once, clears credentials and private views and requests a fresh login',async()=>{
  const ui=panel(async()=>({principal:{id:'u1',username:'novo.usuario',role:'operator'},reauthenticate:true}));
  ui.run(`connectorMode=false;teamToken='fixture-session';teamPrincipal={id:'u1',username:'usuario',role:'operator'};teamView=true;renderAccessState();$('#accountUsername').value=' Novo.Usuario ';$('#accountCurrentPassword').value='fixture-current';$('#accountNewPassword').value='fixture-new-password';$('#accountConfirmPassword').value='fixture-new-password';$('#teamPassword').value='fixture-login';$('#dashboardMetrics').innerHTML='Private indicators';activeConversation={id:'private-conversation',messages:[]};$('#attendanceText').value='Private draft';`);
  await ui.run(`$('#saveTeamAccount').onclick()`);
  assert.equal(ui.requests.length,1);assert.equal(ui.requests[0].path,'/api/team/account');assert.equal(ui.requests[0].method,'PUT');
  assert.equal(ui.requests[0].headers.authorization,'Bearer fixture-session');
  assert.deepEqual(JSON.parse(ui.requests[0].body),{username:'novo.usuario',currentPassword:'fixture-current',newPassword:'fixture-new-password'});
  assert.equal(ui.run('teamToken'),'');assert.equal(ui.run('teamPrincipal'),null);assert.equal(ui.run('activeConversation'),null);
  for(const id of ['accountCurrentPassword','accountNewPassword','accountConfirmPassword','teamPassword'])assert.equal(ui.elements.get(id).value,'');
  assert.equal(ui.elements.get('teamUsername').value,'novo.usuario');
  assert.equal(ui.elements.get('dashboardMetrics').innerHTML,'');assert.equal(ui.elements.get('attendanceText').value,'');
  assert.equal(ui.elements.get('teamLoginButton').classList.contains('hidden'),false);
  assert.equal(ui.elements.get('teamAccount').classList.contains('hidden'),true);
  assert.match(ui.elements.get('teamLoginNotice').textContent,/Todas as sessões.*encerradas.*Entre novamente/);
});

test('updating only the username submits an empty optional new password and still requires login again',async()=>{
  const ui=panel(async()=>({principal:{id:'u1',username:'novo-login',role:'admin'},reauthenticate:true}));
  ui.run(`connectorMode=false;teamToken='session';teamPrincipal={id:'u1',username:'usuario',role:'admin'};renderAccessState();$('#accountUsername').value='novo-login';$('#accountCurrentPassword').value='fixture-current';`);
  await ui.run(`$('#saveTeamAccount').onclick()`);
  assert.equal(JSON.parse(ui.requests[0].body).newPassword,'');
  assert.equal(ui.elements.get('teamUsername').value,'novo-login');assert.equal(ui.run('teamToken'),'');
});

test('a rejected account change preserves the session and enables correction without leaking the password',async()=>{
  const ui=panel(async()=>{const error=new Error('Usuário já cadastrado.');error.status=409;throw error;});
  ui.run(`connectorMode=false;teamToken='session';teamPrincipal={id:'u1',username:'usuario',role:'admin'};renderAccessState();$('#accountUsername').value='outro-login';$('#accountCurrentPassword').value='fixture-current';`);
  await ui.run(`$('#saveTeamAccount').onclick()`);
  assert.equal(ui.requests.length,1);assert.equal(ui.run('teamToken'),'session');assert.equal(ui.run('teamPrincipal.username'),'usuario');
  assert.equal(ui.elements.get('accountUsername').value,'outro-login');
  assert.equal(ui.elements.get('teamAccount').disabled,false);assert.equal(ui.elements.get('saveTeamAccount').disabled,false);
  assert.match(ui.elements.get('teamAccountNotice').textContent,/Usuário já cadastrado/);
  assert.doesNotMatch(ui.elements.get('teamAccountNotice').textContent,/fixture-current/);
});

test('an in-flight account change cannot duplicate writes or terminate a different session after it completes',async()=>{
  let finish;const pending=new Promise(resolve=>{finish=resolve;});const ui=panel(()=>pending);
  ui.run(`connectorMode=false;teamToken='session-a';teamPrincipal={id:'u1',username:'usuario',role:'operator'};renderAccessState();$('#accountCurrentPassword').value='fixture-current';`);
  const save=ui.run(`$('#saveTeamAccount').onclick()`);
  assert.equal(ui.elements.get('teamAccount').disabled,true);assert.equal(ui.elements.get('teamLogout').disabled,true);
  await ui.run(`$('#saveTeamAccount').onclick()`);assert.equal(ui.requests.length,1);
  ui.run(`teamToken='session-b';teamPrincipal={id:'u2',username:'outra-conta',role:'admin'};renderAccessState();`);
  finish({principal:{id:'u1',username:'usuario',role:'operator'},reauthenticate:true});await save;
  assert.equal(ui.run('teamToken'),'session-b');assert.equal(ui.run('teamPrincipal.id'),'u2');
  assert.equal(ui.elements.get('accountUsername').value,'outra-conta');assert.equal(ui.elements.get('saveTeamAccount').disabled,false);
});

test('ordinary logout clears fields from my access and restores the login form',async()=>{
  const ui=panel();
  ui.run(`connectorMode=false;teamToken='session';teamPrincipal={id:'u1',username:'usuario',role:'operator'};teamView=true;renderAccessState();$('#accountCurrentPassword').value='fixture-current';$('#accountNewPassword').value='fixture-new-password';`);
  await ui.run(`$('#teamLogout').onclick()`);
  assert.equal(ui.requests[0].path,'/api/team/logout');
  for(const id of ['accountUsername','accountCurrentPassword','accountNewPassword','accountConfirmPassword'])assert.equal(ui.elements.get(id).value,'');
  assert.equal(ui.elements.get('teamAccount').classList.contains('hidden'),true);
  assert.equal(ui.elements.get('teamLoginButton').classList.contains('hidden'),false);
});
