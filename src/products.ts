import { createApiError } from './middleware/errorHandler.js';

/** Six separate offerings. Precast and Hybrid stay distinct estimation engines. */
export const PRODUCT_IDS = [
  'warehouse',
  'modular',
  'pods',
  'lgs',
  'precast-hybrid',
  'facade',
] as const;

export type ProductId = (typeof PRODUCT_IDS)[number];

const PRODUCT_SET = new Set<string>(PRODUCT_IDS);

export function parseProduct(value: unknown, required = false): ProductId | null {
  const raw = String(value ?? '').trim();
  if (!raw) {
    if (required) throw createApiError('Select a product', 400);
    return null;
  }
  if (!PRODUCT_SET.has(raw)) throw createApiError('Unknown product', 400);
  return raw as ProductId;
}

export function storedProduct(value: unknown): ProductId | null {
  const raw = String(value ?? '').trim();
  return PRODUCT_SET.has(raw) ? (raw as ProductId) : null;
}

/** Build system is only set when the offering maps to one existing engine without guessing. */
export function buildSystemForProduct(product: ProductId | null): 'LGS' | 'PRECAST' | 'HYBRID' | undefined {
  if (product === 'lgs') return 'LGS';
  return undefined;
}
