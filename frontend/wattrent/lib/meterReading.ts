export type ReadingIssue = 'invalid' | 'missingDigits' | 'belowPrevious' | 'unusualUsage';

export function assessMeterReading(
  reading: number,
  previousReading: number,
  previousUsage?: number | null,
): ReadingIssue | null {
  if (!Number.isFinite(reading) || !Number.isFinite(previousReading) ||
      reading < 0 || previousReading < 0 || reading > Number.MAX_SAFE_INTEGER || previousReading > Number.MAX_SAFE_INTEGER) {
    return 'invalid';
  }
  if (reading < previousReading) {
    return Math.trunc(reading).toString().length < Math.trunc(previousReading).toString().length
      ? 'missingDigits'
      : 'belowPrevious';
  }
  const usageThreshold = typeof previousUsage === 'number' && Number.isFinite(previousUsage) && previousUsage >= 0
    ? Math.max(500, previousUsage * 3) : 5000;
  if (reading - previousReading > usageThreshold) {
    return 'unusualUsage';
  }
  return null;
}