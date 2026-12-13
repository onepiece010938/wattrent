import { buildExpenseAnalytics, monthlyExpenseChange } from '../expenses';
import { Bill } from '@/types';

const bill = (id: string, period: string, electricityCost = 400, rent = 8000, rentalId?: string): Bill => ({
  id, period, electricityCost, rent, rentalId, totalAmount: electricityCost + rent,
  meterReading: 100, previousReading: 0, electricityUsage: 100, electricityRate: 4, createdAt: `${period}-01T00:00:00Z`,
});

describe('expense analytics', () => {
  it('groups by bill period, separates rent/electricity and distinguishes paid status', () => {
    const data = buildExpenseAnalytics([
      { ...bill('one', '2026-01'), paidAt: '2027-01-01T00:00:00Z' },
      bill('two', '2026-02', 450), bill('old', '2025-12'),
    ], 2026);
    expect(data.total).toBe(16850);
    expect(data.electricity).toBe(850);
    expect(data.rent).toBe(16000);
    expect(data.paid).toBe(8400);
    expect(data.unpaid).toBe(8450);
    expect(data.coveredMonths).toBe(2);
    expect(data.months[2].count).toBe(0);
  });

  it('keeps same bill IDs in separate rental spaces and removes identical duplicates', () => {
    const first = bill('same', '2026-01', 100, 1000, 'room-one');
    const data = buildExpenseAnalytics([first, first, bill('same', '2026-01', 200, 2000, 'room-two')], 2026);
    expect(data.count).toBe(2);
    expect(data.total).toBe(3300);
    expect(data.rentals).toHaveLength(2);
  });

  it('sums financial values in cents instead of accumulating floating point errors', () => {
    const data = buildExpenseAnalytics([bill('one', '2026-01', 0.1, 0), bill('two', '2026-01', 0.2, 0)], 2026);
    expect(data.electricity).toBe(0.3);
    expect(data.total).toBe(0.3);
  });

  it('never invents a month-over-month change for missing data or divides by zero', () => {
    const data = buildExpenseAnalytics([bill('one', '2026-01', 0), bill('two', '2026-02', 50)], 2026);
    expect(monthlyExpenseChange(data.months[2], data.months[1])).toBeNull();
    expect(monthlyExpenseChange(data.months[1], data.months[0])).toEqual({ amount: 50, percentage: null });
  });

  it('rejects invalid amounts and contradictory duplicates instead of showing partial totals', () => {
    expect(() => buildExpenseAnalytics([bill('one', '2026-01', Number.NaN)], 2026)).toThrow('reports.invalidData');
    expect(() => buildExpenseAnalytics([bill('one', '2026-13')], 2026)).toThrow('reports.invalidData');
    expect(() => buildExpenseAnalytics([bill('one', '2026-01'), bill('one', '2026-01', 500)], 2026)).toThrow('reports.invalidData');
  });
});