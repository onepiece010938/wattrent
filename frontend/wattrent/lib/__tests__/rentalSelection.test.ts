import { getRentalSelection, scopedEndpoint, setRentalSelection } from '../rentalSelection';

describe('rental request selection', () => {
  afterEach(() => setRentalSelection('personal'));

  it('keeps existing personal endpoints backward compatible', () => {
    expect(scopedEndpoint('/bills')).toBe('/bills');
  });

  it('scopes every record endpoint but never account deletion or rental management', () => {
    setRentalSelection('room-one');
    for (const endpoint of ['/bills', '/bills/id/payment', '/settings', '/ocr/process', '/uploads/sign']) {
      expect(scopedEndpoint(endpoint)).toContain('rentalId=room-one');
    }
    expect(scopedEndpoint('/users/me')).toBe('/users/me');
    expect(scopedEndpoint('/rentals')).toBe('/rentals');
  });

  it('keeps a detail operation pinned to its bill instead of the current selection', () => {
    setRentalSelection('room-two');
    expect(scopedEndpoint('/bills/id/payment', 'room-one')).toContain('rentalId=room-one');
    expect(scopedEndpoint('/bills/id', 'personal')).toBe('/bills/id');
  });

  it('does not turn all spaces into a writable record scope', () => {
    setRentalSelection('all');
    expect(getRentalSelection()).toBe('all');
    expect(() => scopedEndpoint('/bills')).toThrow('errors.rental.select_one');
    expect(scopedEndpoint('/reports/expenses?year=2026&rentalId=all')).toContain('rentalId=all');
  });

  it('rejects invalid selection identifiers', () => {
    expect(() => setRentalSelection('../other')).toThrow();
  });
});