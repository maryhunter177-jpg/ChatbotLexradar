const values = { hot: 'hot', quente: 'hot', warm: 'warm', morno: 'warm', cold: 'cold', frio: 'cold', unclassified: 'unclassified' };

export function explicitTemperature(value) {
  return values[String(value ?? '').trim().toLocaleLowerCase('pt-BR')] || '';
}

export function sourceTemperature(lead = {}) {
  return explicitTemperature(lead.temperature) || explicitTemperature(lead.classification);
}
