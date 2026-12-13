import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Image,
  Alert,
  ActivityIndicator,
  Switch,
  Platform,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import apiService from '@/services/api';
import settingsService from '@/services/settings';
import { Bill } from '@/types';
import { useColorScheme } from '~/lib/useColorScheme';
import { useTranslation } from '@/hooks/useTranslation';
import { useToast } from '@/components/Toast';
import { formatPeriod } from '~/lib/period';
import { formatAmount, formatMoney } from '~/lib/format';
import { getDefaultTemplate, renderBillMessage } from '~/lib/billMessage';
import AdBanner from '@/components/AdBanner';
import PreviousElectricityCost, { findPreviousBill } from '@/components/PreviousElectricityCost';
import BillShareText, { BillShareTextHandle, releaseBillTextImage } from '@/components/BillShareText';
import { useAuth } from '@/lib/auth';
import { useRentals } from '@/lib/rentals';
import {
  BillImageKind, BillImages, clearBillImages, copyBillText, downloadMeterImage,
  getBillImages, keepBillImage, removeBillImage, shareBillImages,
} from '@/lib/billMedia';

export default function BillDetailScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ id: string; rentalId?: string }>();
  const billRentalId = params.rentalId ?? 'personal';
  const attachmentId = billRentalId === 'personal' ? params.id : `${billRentalId}:${params.id}`;
  const { isDarkColorScheme } = useColorScheme();
  const { t, currentLanguage } = useTranslation();
  const { showToast } = useToast();
  const { user } = useAuth();
  const { rentals } = useRentals();
  const space = rentals.find(rental => rental.id === billRentalId);
  const readOnly = billRentalId !== 'personal' && (!space || space.role === 'viewer' || Boolean(space.archivedAt || space.deleting));
  const [paymentBusy, setPaymentBusy] = useState(false);

  const [bill, setBill] = useState<Bill | null>(null);
  const [previousBill, setPreviousBill] = useState<Bill | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [images, setImages] = useState<BillImages>({});
  const [includeMeter, setIncludeMeter] = useState(true);
  const [includeReceipt, setIncludeReceipt] = useState(true);
  const [mediaBusy, setMediaBusy] = useState(false);
  const loadSequence = useRef(0);
  const textImageRef = useRef<BillShareTextHandle>(null);

  const load = useCallback(async () => {
    if (!params.id) return;
    const sequence = ++loadSequence.current;
    setLoading(true);
    setLoadError(null);
    setImages({});
    try {
      const [b, history, localImages] = await Promise.all([
        apiService.getBill(params.id, billRentalId),
        apiService.getBills(billRentalId).catch(() => undefined),
        user?.uid ? getBillImages(user.uid, attachmentId).catch(() => ({})) : Promise.resolve({}),
      ]);
      if (sequence !== loadSequence.current) return;
      setBill(b);
      setImages(localImages);
      setIncludeMeter(true);
      setIncludeReceipt(true);
      setPreviousBill(history ? findPreviousBill(b, history) : undefined);
    } catch (err) {
      if (sequence === loadSequence.current) setLoadError(err instanceof Error ? err.message : t('bill.notFound'));
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, [params.id, t, user?.uid, billRentalId, attachmentId]);

  useFocusEffect(
    useCallback(() => {
      load();
      return () => { loadSequence.current += 1; };
    }, [load]),
  );

  const togglePaid = async () => {
    if (!bill || readOnly || paymentBusy) return;
    setPaymentBusy(true);
    try {
      const updated = await apiService.setPaymentStatus(bill.id, !bill.paidAt, billRentalId);
      // The payment-update response doesn't sign a fresh imageViewUrl (only the
      // detail GET does), so keep the current one to stop the photo flashing
      // away after marking paid.
      setBill({ ...updated, imageViewUrl: updated.imageViewUrl ?? bill.imageViewUrl });
      showToast({
        kind: 'success',
        message: updated.paidAt ? t('history.markAsPaid') : t('history.markAsUnpaid'),
      });
    } catch (err) {
      Alert.alert(t('common.error'), t('history.cannotUpdatePaymentStatus'));
      void err;
    } finally {
      setPaymentBusy(false);
    }
  };

  const confirmPayment = () => {
    if (!bill || readOnly || paymentBusy) return;
    const title = bill.paidAt ? t('history.markAsUnpaid') : t('rentals.paymentConfirm', { name: user?.displayName || user?.email });
    if (Platform.OS === 'web') { if (globalThis.confirm(title)) void togglePaid(); }
    else Alert.alert(title, undefined, [
      { text: t('common.cancel'), style: 'cancel' }, { text: t('common.confirm'), onPress: () => { void togglePaid(); } },
    ]);
  };

  const remove = () => {
    if (!bill || readOnly) return;
    Alert.alert(t('history.confirmDelete'), t('history.confirmDeleteMessage'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('common.delete'),
        style: 'destructive',
        onPress: async () => {
          try {
            await apiService.deleteBill(bill.id, billRentalId);
            if (user?.uid) {
              await clearBillImages(user.uid, attachmentId).catch(() =>
                Alert.alert(t('common.error'), t('billMedia.cleanupFailed')));
            }
            showToast({ kind: 'success', message: t('history.billDeleted') });
            router.back();
          } catch {
            Alert.alert(t('common.error'), t('history.cannotDeleteBill'));
          }
        },
      },
    ]);
  };

  const makeMessage = async (): Promise<string> => {
    if (!bill) return '';
    let template = getDefaultTemplate(currentLanguage);
    let landlordName = '';
    try {
      const settings = await settingsService.getSettings(billRentalId);
      const saved = settings.messageTemplate?.trim();
      if (saved) template = saved;
      landlordName = settings.landlordName ?? '';
    } catch {
      // fall back to the default template
    }
    const message = renderBillMessage(template, {
      landlordName,
      period: bill.period,
      meterReading: bill.meterReading,
      previousReading: bill.previousReading,
      electricityUsage: bill.electricityUsage,
      electricityRate: bill.electricityRate,
      electricityCost: bill.electricityCost,
      rent: bill.rent,
      totalAmount: bill.totalAmount,
    });
    return billRentalId === 'personal' ? message : `${bill.rentalName || space?.name || ''}\n${message}`;
  };

  const shareMessage = async (withImages = false) => {
    if (!bill || mediaBusy) return;
    setMediaBusy(true);
    let textImage: string | undefined;
    try {
      const attachments: string[] = [];
      if (withImages && includeMeter && (images.meter || bill.imageUrl)) {
        let meter = images.meter;
        if (!meter) {
          if (!user?.uid) throw new Error('billMedia.unavailable');
          const fresh = await apiService.getBill(bill.id, billRentalId);
          if (!fresh.imageViewUrl) throw new Error('billMedia.photoUnavailable');
          meter = await downloadMeterImage(user.uid, attachmentId, fresh.imageViewUrl);
          setImages(current => ({ ...current, meter }));
        }
        attachments.push(meter);
      }
      if (withImages && includeReceipt && images.receipt) attachments.push(images.receipt);
      if (withImages && !attachments.length) throw new Error('billMedia.noAttachments');
      const message = await makeMessage();
      if (withImages) {
        if (!textImageRef.current) throw new Error('billMedia.shareFailed');
        textImage = await textImageRef.current.capture(message);
      }
      await shareBillImages(message, attachments, t('bill.detailTitle'),
        user?.uid ? { userId: user.uid, billId: attachmentId, textImage } : undefined);
      if (withImages) showToast({ kind: 'info', message: t('billMedia.textCopied') });
    } catch (error) {
      const key = error instanceof Error && error.message.startsWith('billMedia.')
        ? error.message : 'history.cannotShareMessage';
      Alert.alert(t('common.error'), t(key));
    } finally {
      if (textImage) releaseBillTextImage(textImage);
      setMediaBusy(false);
    }
  };

  const copyMessage = async () => {
    if (mediaBusy) return;
    setMediaBusy(true);
    try {
      await copyBillText(await makeMessage());
      showToast({ kind: 'success', message: t('bill.messageCopied') });
    } catch {
      Alert.alert(t('common.error'), t('history.cannotShareMessage'));
    } finally {
      setMediaBusy(false);
    }
  };

  const pickAttachment = async (kind: BillImageKind) => {
    if (!bill || !user?.uid || mediaBusy) return;
    setMediaBusy(true);
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'], quality: 1, allowsEditing: false,
      });
      if (!result.canceled && result.assets[0]) {
        const uri = await keepBillImage(user.uid, attachmentId, kind, result.assets[0].uri);
        setImages(current => ({ ...current, [kind]: uri }));
        if (kind === 'meter') setIncludeMeter(true);
        else setIncludeReceipt(true);
      }
    } catch {
      Alert.alert(t('common.error'), t('billMedia.saveFailed'));
    } finally {
      setMediaBusy(false);
    }
  };

  const removeReceipt = async () => {
    if (!bill || !user?.uid || mediaBusy) return;
    setMediaBusy(true);
    try {
      await removeBillImage(user.uid, attachmentId, 'receipt');
      setImages(current => ({ meter: current.meter }));
    } catch {
      Alert.alert(t('common.error'), t('billMedia.removeFailed'));
    } finally {
      setMediaBusy(false);
    }
  };

  if (loading) {
    return (
      <SafeAreaView className="flex-1 bg-background justify-center items-center" edges={['top', 'bottom']}>
        <ActivityIndicator size="large" color={isDarkColorScheme ? '#60A5FA' : '#2563EB'} />
      </SafeAreaView>
    );
  }

  if (loadError || !bill) {
    return (
      <SafeAreaView className="flex-1 bg-background" edges={['top']}>
        <View className="flex-1 justify-center items-center px-6">
          <Ionicons name="alert-circle-outline" size={64} color={isDarkColorScheme ? '#F87171' : '#DC2626'} />
          <Text className="text-foreground text-base mt-4 text-center">
            {loadError || t('bill.notFound')}
          </Text>
          <TouchableOpacity
            className="mt-6 bg-primary rounded-lg px-6 py-3 flex-row items-center"
            onPress={() => router.back()}
          >
            <Ionicons name="arrow-back" size={18} color="#FFFFFF" />
            <Text className="text-primary-foreground font-semibold ml-2">{t('common.cancel')}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-background" edges={['top']}>
      <BillShareText ref={textImageRef} />
      <View className="flex-row items-center justify-between px-5 pt-3 pb-2">
        <TouchableOpacity onPress={() => router.back()} className="p-2">
          <Ionicons name="arrow-back" size={24} color={isDarkColorScheme ? '#F3F4F6' : '#111827'} />
        </TouchableOpacity>
        <Text className="text-lg font-semibold text-foreground">{t('bill.detailTitle')}</Text>
        <TouchableOpacity onPress={remove} disabled={readOnly || Boolean(bill.paidAt)} className={`p-2 ${readOnly || bill.paidAt ? 'opacity-30' : ''}`}>
          <Ionicons name="trash-outline" size={22} color={isDarkColorScheme ? '#F87171' : '#DC2626'} />
        </TouchableOpacity>
      </View>

      <ScrollView className="flex-1" contentContainerStyle={{ paddingBottom: 32 }}>
        <View className="px-5">
          {/* Period + status */}
          <View className="bg-card rounded-2xl p-5 mb-4 border border-border">
            <Text className="text-sm text-muted-foreground">
              {formatPeriod(bill.period, currentLanguage)}
            </Text>
            <Text className="text-xs text-primary mt-1">{bill.rentalName || space?.name || t('rentals.personal')}</Text>
            <Text className="text-xs text-muted-foreground mt-3">{t('history.totalAmount')}</Text>
            <Text className="text-3xl font-bold text-primary mt-1">
              {formatMoney(bill.totalAmount, currentLanguage)}
            </Text>
            <View className="mt-3 flex-row items-center">
              {bill.paidAt ? (
                <View className="flex-row items-center bg-emerald-100 dark:bg-emerald-900/40 px-3 py-1 rounded-full">
                  <Ionicons name="checkmark-circle" size={14} color="#10B981" />
                  <Text className="text-emerald-700 dark:text-emerald-300 text-xs ml-1">
                    {t('history.paid')}
                  </Text>
                </View>
              ) : (
                <View className="flex-row items-center bg-amber-100 dark:bg-amber-900/40 px-3 py-1 rounded-full">
                  <Ionicons name="time" size={14} color="#F59E0B" />
                  <Text className="text-amber-700 dark:text-amber-300 text-xs ml-1">
                    {t('history.pendingPayment')}
                  </Text>
                </View>
              )}
            </View>
            {bill.paidAt && <Text className="text-sm text-muted-foreground mt-3">
              {bill.paidBy ? t('rentals.recordedBy', { name: bill.paidBy.name || bill.paidBy.email }) : t('rentals.legacyPayer')}
            </Text>}
            {readOnly && <Text className="text-xs text-muted-foreground mt-2">{t('rentals.readOnly')}</Text>}
          </View>

          {/* Photo */}
          <View className="bg-card rounded-2xl p-4 mb-4 border border-border">
            <Text className="text-sm font-semibold text-muted-foreground mb-2">
              {t('bill.photo')}
            </Text>
            {(images.meter || bill.imageViewUrl) ? (
              <Image
                source={{ uri: images.meter || bill.imageViewUrl }}
                className="w-full h-56 rounded-xl"
                resizeMode="cover"
              />
            ) : (
              <View className="w-full h-32 rounded-xl bg-muted items-center justify-center">
                <Ionicons
                  name="image-outline"
                  size={32}
                  color={isDarkColorScheme ? '#6B7280' : '#9CA3AF'}
                />
                <Text className="text-muted-foreground text-sm mt-2">{t('bill.noPhoto')}</Text>
              </View>
            )}
          </View>

          {/* Breakdown */}
          <View className="bg-card rounded-2xl p-5 mb-4 border border-border">
            <Text className="text-sm font-semibold text-muted-foreground mb-3">
              {t('bill.breakdown')}
            </Text>
            <View className="space-y-2">
              <View className="flex-row justify-between">
                <Text className="text-sm text-muted-foreground">{t('history.meterReading')}</Text>
                <Text className="text-sm text-card-foreground font-medium">
                  {formatAmount(bill.meterReading)} {t('history.unit')}
                </Text>
              </View>
              <View className="flex-row justify-between">
                <Text className="text-sm text-muted-foreground">{t('history.electricityUsage')}</Text>
                <Text className="text-sm text-card-foreground font-medium">
                  {formatAmount(bill.electricityUsage)} {t('history.unit')}
                </Text>
              </View>
              <View className="flex-row justify-between">
                <Text className="text-sm text-muted-foreground">{t('history.electricityRate')}</Text>
                <Text className="text-sm text-card-foreground font-medium">
                  {formatMoney(bill.electricityRate, currentLanguage)}/{t('history.unit')}
                </Text>
              </View>
              <View className="flex-row justify-between">
                <Text className="text-sm text-muted-foreground">
                  {t('history.electricityCalculation')}
                </Text>
                <Text className="text-sm text-card-foreground font-medium">
                  {formatMoney(bill.electricityCost, currentLanguage)}
                </Text>
              </View>
              <View className="flex-row justify-between">
                <Text className="text-sm text-muted-foreground">{t('history.rent')}</Text>
                <Text className="text-sm text-card-foreground font-medium">
                  {formatMoney(bill.rent, currentLanguage)}
                </Text>
              </View>
              <View className="border-t border-border pt-2 mt-1 flex-row justify-between">
                <Text className="text-base font-semibold text-card-foreground">
                  {t('history.totalAmount')}
                </Text>
                <Text className="text-lg font-bold text-primary">
                  {formatMoney(bill.totalAmount, currentLanguage)}
                </Text>
              </View>
            </View>
            <PreviousElectricityCost previous={previousBill} currentCost={bill.electricityCost} />
            <View className="mt-4">
              <Text className="text-xs text-muted-foreground">
                {t('bill.createdAt')}: {new Date(bill.createdAt).toLocaleString()}
              </Text>
              {bill.paidAt && (
                <Text className="text-xs text-muted-foreground">
                  {t('bill.paidAt')}: {new Date(bill.paidAt).toLocaleString()}
                </Text>
              )}
            </View>
          </View>

          <View className="mb-5 gap-3">
            <Text className="text-base font-semibold text-foreground">{t('billMedia.attachments')}</Text>
            <View className="flex-row items-center justify-between gap-3">
              <Text className="flex-1 text-sm text-foreground">{t('billMedia.includeMeter')}</Text>
              <Switch accessibilityLabel={t('billMedia.includeMeter')} value={includeMeter && Boolean(images.meter || bill.imageUrl)}
                onValueChange={setIncludeMeter} disabled={mediaBusy || !(images.meter || bill.imageUrl)} />
            </View>
            {!(images.meter || bill.imageUrl) && (
              <TouchableOpacity onPress={() => pickAttachment('meter')} disabled={mediaBusy}
                className="flex-row items-center gap-2 py-2">
                <Ionicons name="image-outline" size={20} color={isDarkColorScheme ? '#60A5FA' : '#2563EB'} />
                <Text className="text-primary font-semibold">{t('billMedia.pickMeter')}</Text>
              </TouchableOpacity>
            )}
            {images.receipt && (
              <>
                <Image accessibilityLabel={t('billMedia.receipt')} source={{ uri: images.receipt }}
                  style={{ width: '100%', height: 240 }} resizeMode="contain" />
                <View className="flex-row items-center justify-between gap-3">
                  <Text className="flex-1 text-sm text-foreground">{t('billMedia.includeReceipt')}</Text>
                  <Switch accessibilityLabel={t('billMedia.includeReceipt')} value={includeReceipt}
                    onValueChange={setIncludeReceipt} disabled={mediaBusy} />
                  <TouchableOpacity accessibilityLabel={t('billMedia.removeReceipt')} disabled={mediaBusy}
                    onPress={removeReceipt} className="p-3">
                    <Ionicons name="trash-outline" size={20} color={isDarkColorScheme ? '#F87171' : '#DC2626'} />
                  </TouchableOpacity>
                </View>
              </>
            )}
            <TouchableOpacity onPress={() => pickAttachment('receipt')} disabled={mediaBusy}
              className="flex-row items-center gap-2 py-2">
              <Ionicons name="attach-outline" size={22} color={isDarkColorScheme ? '#60A5FA' : '#2563EB'} />
              <Text className="flex-1 text-primary font-semibold">{t(images.receipt ? 'billMedia.replaceReceipt' : 'billMedia.pickReceipt')}</Text>
            </TouchableOpacity>
            <Text className="text-xs text-muted-foreground">{t('billMedia.receiptLocal')}</Text>
            {mediaBusy && <ActivityIndicator accessibilityLabel={t('common.loading')} />}
          </View>

          {/* Actions */}
          <View className="gap-3">
            <View className="flex-row gap-3">
              <TouchableOpacity onPress={copyMessage} disabled={mediaBusy}
                className="flex-1 flex-row items-center justify-center gap-2 border border-border rounded-lg px-3 py-3">
                <Ionicons name="copy-outline" size={18} color={isDarkColorScheme ? '#60A5FA' : '#2563EB'} />
                <Text className="flex-shrink text-primary font-semibold">{t('bill.copyMessage')}</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => shareMessage()} disabled={mediaBusy}
                className="flex-1 flex-row items-center justify-center gap-2 border border-border rounded-lg px-3 py-3">
                <Ionicons name="chatbox-outline" size={18} color={isDarkColorScheme ? '#60A5FA' : '#2563EB'} />
                <Text className="flex-shrink text-primary font-semibold">{t('billMedia.textOnly')}</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity
              className="flex-row items-center justify-center border-2 border-primary rounded-lg px-3 py-3"
              onPress={() => shareMessage(true)}
              disabled={mediaBusy}
            >
              <Ionicons
                name="share-outline"
                size={18}
                color={isDarkColorScheme ? '#60A5FA' : '#2563EB'}
              />
              <Text className="flex-shrink text-primary font-semibold ml-2">{t('billMedia.withPhotos')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              className="flex-row items-center justify-center bg-primary rounded-lg px-3 py-3"
              onPress={confirmPayment}
              disabled={mediaBusy || readOnly || paymentBusy}
            >
              <Ionicons name={bill.paidAt ? 'refresh' : 'checkmark'} size={18} color="#FFFFFF" />
              <Text className="text-primary-foreground font-semibold ml-2">
                {bill.paidAt ? t('history.markAsUnpaid') : t('history.markAsPaid')}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </ScrollView>
      <AdBanner />
    </SafeAreaView>
  );
}
