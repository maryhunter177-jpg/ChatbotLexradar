import crypto from 'node:crypto';
import { auditLog } from '../repositories/audit-log.js';

const fail=(message,status=409)=>{throw Object.assign(new Error(message),{status});};
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const deletedLeadSourceKey=sourceKey=>digest(['deleted-lead-source',sourceKey]);

/** Removes the live contact record, retaining immutable dispatch history and
 * hashed import tombstones so the connector cannot silently recreate it. */
export class LeadDeletionService {
  constructor({store,review,clock=()=>new Date()}){this.store=store;this.review=review;this.clock=clock;this.plans=new Map();}

  prepare(input={}){
    if(!['selection','file'].includes(input.scope))fail('Escolha os contatos selecionados ou um arquivo especifico.',400);
    if(typeof input.importRevision!=='string'||input.importRevision!==this.review.index().importRevision)fail('A base mudou. Atualize os contatos e confira a exclusao novamente.');
    let ids,sourceFile='';
    if(input.scope==='file'){
      if(!input.sourceKey||input.sourceKey==='all')fail('Selecione um arquivo especifico para excluir.',400);
      const matched=this.review.matching({sourceKey:input.sourceKey});
      ids=matched.entries.map(entry=>entry.lead.id);sourceFile=matched.entries[0]?.lead.sourceFile||'Arquivo sem nome';
    }else{
      if(!Array.isArray(input.ids)||!input.ids.length||input.ids.length>10000||input.ids.some(id=>typeof id!=='string')||new Set(input.ids).size!==input.ids.length)fail('Selecione de 1 a 10000 contatos distintos.',400);
      const allowed=new Set(this.review.selection({sourceKey:input.sourceKey||'all',infractionCode:input.infractionCode||''}).ids);
      if(input.ids.some(id=>!allowed.has(id)))fail('A selecao nao corresponde ao filtro atual. Atualize os contatos.');
      ids=[...input.ids];
    }
    if(!ids.length||ids.length>10000)fail('O filtro deve conter de 1 a 10000 contatos.',400);
    const selected=new Set(ids),state=this.store.state,leads=state.leads.filter(lead=>selected.has(lead.id));
    if(leads.length!==ids.length)fail('Um contato foi alterado ou removido. Confira a exclusao novamente.');
    const jobs=state.jobs.filter(job=>selected.has(job.leadId));
    if(jobs.some(job=>['sending','unknown'].includes(job.status)))fail('Ha um envio em andamento ou sem confirmacao para estes contatos. Confira o resultado antes de excluir.');
    const queued=jobs.filter(job=>job.status==='queued');
    if(queued.some(job=>state.campaigns.find(campaign=>campaign.id===job.campaignId)?.status==='active'))fail('Pause as campanhas destes contatos antes de excluir.');
    const historical=jobs.filter(job=>job.status!=='queued').length;
    const fingerprint=digest({input,ids,revision:this.review.index().importRevision,leads:leads.map(({updatedAt,sourceUpdatedAt,...lead})=>lead),jobs});
    return {ids,fingerprint,summary:{scope:input.scope,sourceFile,contacts:leads.length,pendingToCancel:queued.length,historicalPreserved:historical,preventsAutomaticReimport:true}};
  }

  preview(input={},context={}){
    if(!context.actorId)fail('Usuario autenticado obrigatorio.',401);
    const now=Number(this.clock());for(const[id,plan]of this.plans)if(plan.expires<=now)this.plans.delete(id);
    if(this.plans.size>=32)fail('Ha muitas previas abertas. Aguarde alguns minutos.',429);
    const prepared=this.prepare(input),planId=crypto.randomBytes(32).toString('hex'),expires=now+300000;
    this.plans.set(planId,{input:structuredClone(input),actorId:context.actorId,fingerprint:prepared.fingerprint,expires});
    return {planId,expiresAt:new Date(expires).toISOString(),...prepared.summary};
  }

  confirm(input={},context={}){
    if(!context.actorId)fail('Usuario autenticado obrigatorio.',401);
    if(input.confirmed!==true)fail('Confirme a exclusao apos conferir as quantidades.');
    const plan=this.plans.get(input.planId);
    if(!plan||plan.expires<=Number(this.clock())){this.plans.delete(input.planId);fail('Previa expirada ou ja utilizada. Confira a exclusao novamente.',410);}
    if(plan.actorId!==context.actorId)fail('A previa pertence a outro usuario.',403);
    const prepared=this.prepare(plan.input);if(prepared.fingerprint!==plan.fingerprint)fail('Os contatos ou as filas mudaram. Confira a exclusao novamente.');
    const selected=new Set(prepared.ids),at=new Date(Number(this.clock())).toISOString();
    this.store.update(state=>{
      state.leadDeletionTombstones||=[];const tombstones=new Set(state.leadDeletionTombstones.map(item=>item.id));
      for(const lead of state.leads)if(selected.has(lead.id)&&lead.sourceKey){const id=deletedLeadSourceKey(lead.sourceKey);if(!tombstones.has(id)){state.leadDeletionTombstones.push({id,at});tombstones.add(id);}}
      state.leads=state.leads.filter(lead=>!selected.has(lead.id));
      for(const job of state.jobs)if(selected.has(job.leadId)&&job.status==='queued'){job.status='cancelled';job.error='Contato excluido do cadastro do bot.';job.cancelledAt=at;}
      auditLog.append(state, {id:crypto.randomUUID(),at,action:'leads.deleted',actorId:context.actorId,scope:plan.input.scope,contacts:prepared.summary.contacts,pendingCancelled:prepared.summary.pendingToCancel,historicalPreserved:prepared.summary.historicalPreserved});
    });
    this.plans.delete(input.planId);
    return {ok:true,deleted:prepared.summary.contacts,pendingCancelled:prepared.summary.pendingToCancel,historicalPreserved:prepared.summary.historicalPreserved,preventsAutomaticReimport:true};
  }
}
