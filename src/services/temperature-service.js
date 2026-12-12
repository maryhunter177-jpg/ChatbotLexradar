import crypto from 'node:crypto';
import { auditLog } from '../repositories/audit-log.js';

const FIELDS = ['type', 'classification', 'infractionCode', 'processType', 'sourceFile'];
const OPERATORS = ['equals', 'contains', 'startsWith'];
const TEMPERATURES = ['cold', 'warm', 'hot'];
const fail = (text, status = 400) => { throw Object.assign(new Error(text), { status }); };
const normalize = value => String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim().toLocaleLowerCase('pt-BR');
function comparable(field, value) {
  const text = normalize(value);
  if (field === 'infractionCode') return text.replace(/\D/g, '');
  if (field !== 'type') return text;
  if (['processo', 'processo administrativo', 'process'].includes(text)) return 'process';
  if (['multa', 'infracao', 'multa / recurso', 'infraction'].includes(text)) return 'infraction';
  return text;
}

/** Rules are explicitly configured by the owner. No business classification is
 * inferred from model names, response text or missing source data. */
export class TemperatureService {
  constructor({ store, clock = () => new Date() }) { this.store = store; this.clock = clock; }
  settings() {
    return structuredClone(this.store.state.temperatureSettings || { enabled: false, version: 1, rules: [], updatedAt: '', updatedBy: '' });
  }
  configure(input, actorId = 'root') {
    const current = this.settings();
    const expected = input?.expectedVersion ?? input?.version;
    if (expected !== undefined && expected !== current.version) fail('As regras foram alteradas. Atualize antes de salvar.', 409);
    if (typeof input?.enabled !== 'boolean' || !Array.isArray(input?.rules) || input.rules.length > 50) fail('Informe a ativação e até 50 regras.');
    if (input.enabled && !input.rules.length) fail('Configure ao menos uma regra antes de ativar a classificação.');
    const ids = new Set();
    const rules = input.rules.map(rule => {
      const id = rule.id || crypto.randomUUID();
      const name = String(rule.name || '').trim();
      if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id) || ids.has(id)) fail('Identificador de regra inválido ou repetido.');
      ids.add(id);
      if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name) || !TEMPERATURES.includes(rule.temperature)) fail('Informe nome e temperatura de cada regra.');
      if (!Array.isArray(rule.conditions) || !rule.conditions.length || rule.conditions.length > 8) fail('Cada regra deve ter de uma a oito condições.');
      const conditions = rule.conditions.map(condition => {
        if (!FIELDS.includes(condition.field) || !OPERATORS.includes(condition.operator)) fail('Campo ou comparação inválidos na regra.');
        if (typeof condition.value !== 'string' || !condition.value.trim() || condition.value.length > 500 || /[\x00-\x1f\x7f]/.test(condition.value)) fail('Informe o valor de cada condição.');
        if (condition.field === 'infractionCode' && !comparable(condition.field, condition.value)) fail('Informe um código de infração válido.');
        return { field: condition.field, operator: condition.operator, value: condition.value.trim() };
      });
      return { id, name, temperature: rule.temperature, conditions };
    });
    const result = { enabled: input.enabled, version: current.version + 1, rules, updatedAt: this.clock().toISOString(), updatedBy: String(actorId).slice(0, 120) };
    this.store.update(state => {
      state.temperatureSettings = result;
      auditLog.append(state, { id: crypto.randomUUID(), at: result.updatedAt, action: 'temperature.rules-configured', actorId: result.updatedBy, version: result.version, rules: rules.length, enabled: result.enabled });
    });
    return this.settings();
  }
  evaluate(lead) {
    const settings = this.settings();
    if (!settings.enabled) return null;
    const matches = settings.rules.filter(rule => rule.conditions.every(condition => {
      const actual = comparable(condition.field, lead[condition.field]);
      const expected = comparable(condition.field, condition.value);
      if (!actual) return false;
      return condition.operator === 'equals' ? actual === expected : condition.operator === 'contains' ? actual.includes(expected) : actual.startsWith(expected);
    }));
    if (new Set(matches.map(rule => rule.temperature)).size > 1) fail('Regras conflitantes atribuem temperaturas diferentes ao mesmo contato. Revise as condições antes de preparar a remessa.', 409);
    return { temperature: matches[0]?.temperature || 'unclassified', ruleVersion: settings.version, ruleIds: matches.map(rule => rule.id), ruleNames: matches.map(rule => rule.name), classifiedAt: this.clock().toISOString(), status: matches.length ? 'matched' : 'unmatched' };
  }
}
