import { Text, View } from 'react-native';
import { Bill } from '@/types';
import { useTranslation } from '@/hooks/useTranslation';
import { formatMoney } from '@/lib/format';
import { formatPeriod } from '@/lib/period';

export function findPreviousBill(current: Bill, bills: Bill[]): Bill | null {
  const timestamp = Date.parse(current.createdAt);
  return bills.filter(candidate => candidate.id !== current.id &&
    (candidate.rentalId ?? 'personal') === (current.rentalId ?? 'personal') &&
    Date.parse(candidate.createdAt) < timestamp)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0] ?? null;
}

export default function PreviousElectricityCost({ previous, currentCost }: {
  previous: Bill | null | undefined;
  currentCost?: number;
}) {
  const { t, currentLanguage } = useTranslation();
  const currentAvailable = typeof currentCost === 'number' && Number.isFinite(currentCost) && currentCost >= 0;
  const available = previous && Number.isFinite(previous.electricityCost);
  const difference = available && currentAvailable
    ? currentCost - previous.electricityCost : null;
  return (
    <View className="mt-3 gap-2 border-t border-border pt-3">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="flex-1 text-sm font-medium text-foreground">{t('billComparison.current')}</Text>
        <Text className="text-xl font-bold text-primary">
          {currentAvailable ? formatMoney(currentCost, currentLanguage) : t('billComparison.pending')}
        </Text>
      </View>
      <Text className="text-sm text-muted-foreground">
        {available ? t('billComparison.previous', {
          period: formatPeriod(previous.period, currentLanguage),
          amount: formatMoney(previous.electricityCost, currentLanguage),
        }) : t(previous === undefined ? 'billComparison.unavailable' : 'billComparison.noPrevious')}
      </Text>
      {difference !== null && (
        <Text className="text-sm text-muted-foreground">
          {t('billComparison.difference', {
            amount: `${difference > 0 ? '+' : difference < 0 ? '-' : ''}${formatMoney(Math.abs(difference), currentLanguage)}`,
          })}
        </Text>
      )}
    </View>
  );
}