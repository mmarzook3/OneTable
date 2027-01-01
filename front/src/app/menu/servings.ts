import type { Product } from '../services/api.service';

const measure = /\s+\((125ml|175ml|250ml|Bottle|Pint|Half)\)$/i;

export function servingGroups(products: Product[]) {
  const groups = new Map<string, Product[]>();
  for (const p of products) {
    const size = p.name.match(measure)?.[1].toLowerCase();
    const key = size ? JSON.stringify([p._source, p.category, p.subcategory,
      p.name.replace(measure, ''), ['pint', 'half'].includes(size) ? 'draught' : 'wine'])
      : JSON.stringify([p._source, p.id]);
    const options = groups.get(key) ?? [];
    options.push(p);
    groups.set(key, options);
  }
  return Array.from(groups.values(), options => {
    options.sort((a,b) => a.price_cents - b.price_cents);
    const first = options[0];
    const name = options.length > 1 ? first.name.replace(measure, '') : first.name;
    return { name, first, options };
  });
}
