import { assessMeterReading } from '../meterReading';

describe('assessMeterReading', () => {
  it.each([
    [3920, 39100, 'missingDigits'],
    [39090, 39100, 'belowPrevious'],
    [39200, 39100, null],
    [10000, 9999, null],
    [99999.9, 99990.5, null],
    [Number.NaN, 39100, 'invalid'],
    [Infinity, 39100, 'invalid'],
    [-1, 0, 'invalid'],
    [100, Number.MAX_SAFE_INTEGER + 1, 'invalid'],
  ])('checks %s against %s', (reading, previous, expected) => {
    expect(assessMeterReading(reading as number, previous as number)).toBe(expected);
  });

  it('flags unexpectedly large usage without changing the reading', () => {
    expect(assessMeterReading(41000, 39100, 100)).toBe('unusualUsage');
    expect(assessMeterReading(39400, 39100, 100)).toBeNull();
    expect(assessMeterReading(39700, 39100, 250)).toBeNull();
  });

  it('compares a replacement meter with its explicitly supplied starting reading', () => {
    expect(assessMeterReading(25, 10, null)).toBeNull();
    expect(assessMeterReading(25, 39100, null)).toBe('missingDigits');
  });

  it('still requires review for extreme jumps when historical usage is unavailable', () => {
    expect(assessMeterReading(392000, 39100)).toBe('unusualUsage');
    expect(assessMeterReading(39200, 39100)).toBeNull();
  });
});