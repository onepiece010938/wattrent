let activeSelection = 'personal';

export function getRentalSelection(): string {
  return activeSelection;
}

export function setRentalSelection(selection: string): void {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(selection)) throw new Error('errors.rental.select_one');
  activeSelection = selection;
}

export function scopedEndpoint(endpoint: string, override?: string): string {
  if (!/^\/(bills|settings|ocr|uploads)(\/|\?|$)/.test(endpoint)) return endpoint;
  const selection = override ?? activeSelection;
  if (selection === 'personal' || !selection) return endpoint;
  if (selection === 'all') throw new Error('errors.rental.select_one');
  return `${endpoint}${endpoint.includes('?') ? '&' : '?'}rentalId=${encodeURIComponent(selection)}`;
}