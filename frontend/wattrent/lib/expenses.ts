import { Bill } from '@/types';

export type ExpenseMetric = 'electricity' | 'rent' | 'total';
export interface ExpenseTotals {
  electricity: number;
  rent: number;
  total: number;
  paid: number;
  unpaid: number;
  usage: number;
  count: number;
}
export interface MonthExpense extends ExpenseTotals { month: number; period: string }
export interface RentalExpense extends ExpenseTotals { id: string; name?: string }
export interface ExpenseAnalytics extends ExpenseTotals {
  months: MonthExpense[];
  rentals: RentalExpense[];
  coveredMonths: number;
}

const empty = (): ExpenseTotals => ({ electricity: 0, rent: 0, total: 0, paid: 0, unpaid: 0, usage: 0, count: 0 });
const moneyFields = ['electricity', 'rent', 'total', 'paid', 'unpaid'] as const;

function cents(value: number): number {
  const result = Math.round(value * 100);
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(result)) throw new Error('reports.invalidData');
  return result;
}

export function buildExpenseAnalytics(bills: Bill[], year: number): ExpenseAnalytics {
  const totals = empty();
  const months = Array.from({ length: 12 }, (_unused, index) => ({
    ...empty(), month: index + 1, period: `${year}-${String(index + 1).padStart(2, '0')}`,
  }));
  const rentals = new Map<string, RentalExpense>();
  const seen = new Map<string, string>();
  for (const bill of bills) {
    if (!bill.period.startsWith(`${year}-`)) continue;
    const month = Number(bill.period.slice(5));
    if (!/^\d{4}-\d{2}$/.test(bill.period) || month < 1 || month > 12 || !bill.id ||
        !Number.isFinite(bill.electricityUsage) || bill.electricityUsage < 0) throw new Error('reports.invalidData');
    const key = `${bill.rentalId ?? 'personal'}:${bill.id}`;
    const signature = JSON.stringify([bill.period, bill.electricityCost, bill.rent, bill.totalAmount, bill.electricityUsage, bill.paidAt]);
    if (seen.has(key)) {
      if (seen.get(key) !== signature) throw new Error('reports.invalidData');
      continue;
    }
    seen.set(key, signature);
    const id = bill.rentalId ?? 'personal';
    const rental = rentals.get(id) ?? { ...empty(), id, name: bill.rentalName };
    rentals.set(id, rental);
    const values = { electricity: cents(bill.electricityCost), rent: cents(bill.rent), total: cents(bill.totalAmount) };
    for (const target of [totals, months[month - 1], rental]) {
      target.electricity += values.electricity;
      target.rent += values.rent;
      target.total += values.total;
      target[bill.paidAt ? 'paid' : 'unpaid'] += values.total;
      target.usage += bill.electricityUsage;
      target.count++;
      if (moneyFields.some(field => !Number.isSafeInteger(target[field]))) throw new Error('reports.invalidData');
    }
  }
  for (const target of [totals, ...months, ...rentals.values()]) {
    for (const field of moneyFields) target[field] /= 100;
    target.usage = Math.round(target.usage * 1000) / 1000;
  }
  return { ...totals, months, rentals: [...rentals.values()].sort((left, right) => right.total - left.total),
    coveredMonths: months.filter(month => month.count > 0).length };
}

export function monthlyExpenseChange(current: MonthExpense, previous?: MonthExpense): { amount: number; percentage: number | null } | null {
  if (!current.count || !previous?.count) return null;
  const amount = Math.round((current.electricity - previous.electricity) * 100) / 100;
  return { amount, percentage: previous.electricity > 0 ? amount / previous.electricity * 100 : current.electricity === 0 ? 0 : null };
}