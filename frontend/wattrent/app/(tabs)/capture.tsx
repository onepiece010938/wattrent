import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  Image,
  TextInput,
  Alert,
  ScrollView,
  ActivityIndicator,
  Switch,
  Linking,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CameraView, CameraType, useCameraPermissions } from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useFocusEffect } from '@react-navigation/native';
import apiService from '@/services/api';
import settingsService from '@/services/settings';
import { useColorScheme } from '~/lib/useColorScheme';
import { useTranslation } from '@/hooks/useTranslation';
import { currentPeriod } from '~/lib/period';
import { getDevMode, isDevModeAvailable } from '@/lib/devMode';
import { compressForOcr, base64ToBytes } from '@/lib/imageCompression';
import { useToast } from '@/components/Toast';
import telemetry from '@/lib/telemetry';
import { maybeShowInterstitialAd, prefetchInterstitial } from '@/lib/ads';
import { assessMeterReading } from '@/lib/meterReading';
import { Bill } from '@/types';
import PreviousElectricityCost from '@/components/PreviousElectricityCost';
import { AlbumSaveResult, keepBillImage, saveMeterPhotoToAlbum } from '@/lib/billMedia';
import { useAuth } from '@/lib/auth';
import { useRentals } from '@/lib/rentals';
import RentalSelector from '@/components/RentalSelector';

// Keep numeric text fields to a valid decimal: digits plus at most one dot.
// Prevents invalid input like "5.5.5" or stray characters that parseFloat would
// silently truncate.
const sanitizeDecimal = (text: string): string => {
  const cleaned = text.replace(/[^0-9.]/g, '');
  const firstDot = cleaned.indexOf('.');
  if (firstDot === -1) return cleaned;
  return cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, '');
};

export default function CaptureScreen() {
  const router = useRouter();
  const cameraRef = useRef<CameraView>(null);
  const { isDarkColorScheme } = useColorScheme();
  const { t, currentLanguage } = useTranslation();
  const { showToast } = useToast();
  const { user } = useAuth();
  const { selection, readOnly } = useRentals();
  const scopeRef = useRef(selection);
  scopeRef.current = selection;
  const loadedScope = useRef<string | null>(null);
  const settingsSequence = useRef(0);
  // currentLanguage is only used for display; period is always sent to backend as YYYY-MM
  void currentLanguage;
  
  const [permission, requestPermission] = useCameraPermissions();
  const [facing, setFacing] = useState<CameraType>('back');
  const [capturedImage, setCapturedImage] = useState<string | null>(null);
  const [capturedBase64, setCapturedBase64] = useState<string | null>(null);
  const [cameraPhoto, setCameraPhoto] = useState(false);
  const [albumStatus, setAlbumStatus] = useState<AlbumSaveResult | 'saving' | null>(null);
  const [takingPicture, setTakingPicture] = useState(false);
  const [meterReading, setMeterReading] = useState('');
  const [electricityRate, setElectricityRate] = useState('4.5');
  const [rent, setRent] = useState('8000');
  const [previousReading, setPreviousReading] = useState('0');
  const [processing, setProcessing] = useState(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [lowConfidence, setLowConfidence] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingStage, setSavingStage] = useState<'upload' | 'create' | null>(null);
  const [lastBill, setLastBill] = useState<Bill | null | undefined>(undefined);
  const [baselineLoaded, setBaselineLoaded] = useState(false);
  const [meterReplaced, setMeterReplaced] = useState(false);
  const [replacementInitialReading, setReplacementInitialReading] = useState('');
  const [readingVerified, setReadingVerified] = useState(false);
  const ocrSequence = useRef(0);
  const lastUsage = lastBill?.electricityUsage ?? null;
  const activePreviousReading = meterReplaced ? Number(replacementInitialReading) : Number(previousReading);
  const [setupCompleted, setSetupCompleted] = useState<boolean | null>(null);
  const [isCameraReady, setIsCameraReady] = useState(false);
  const [isScreenFocused, setIsScreenFocused] = useState(false);

  useEffect(() => {
    // Preload the post-bill interstitial so it can show instantly when the
    // user finishes saving. ~3-5s typical download time; by the time the
    // user has taken a photo + OCR'd + confirmed, the ad is ready.
    prefetchInterstitial();
  }, []);

  // Handle screen-focus changes
  useFocusEffect(
    React.useCallback(() => {
      if (loadedScope.current !== selection) {
        retake();
        setShowConfirm(false);
        setLastBill(undefined);
        setSetupCompleted(null);
      }
      setIsScreenFocused(true);
      setIsCameraReady(false);
      // Refresh settings on focus so newly-saved defaults (setupCompleted, rate,
      // rent, previous reading) are picked up without remounting the tab.
      loadSettings();

      // Small delay so the camera can re-initialise
      const timer = setTimeout(() => {
        setIsCameraReady(true);
      }, 100);

      return () => {
        settingsSequence.current += 1;
        ocrSequence.current += 1;
        setIsScreenFocused(false);
        setIsCameraReady(false);
        clearTimeout(timer);
      };
    }, [selection, readOnly])
  );

  const loadSettings = async () => {
    const sequence = ++settingsSequence.current;
    const target = selection;
    setBaselineLoaded(false);
    if (target === 'all' || readOnly) { setBaselineLoaded(true); return; }
    try {
      const settings = await settingsService.getSettings(target);
      if (sequence !== settingsSequence.current || scopeRef.current !== target) return;
      setElectricityRate(settings.defaultElectricityRate.toString());
      setRent(settings.defaultRent.toString());
      setPreviousReading(settings.previousMeterReading.toString());
      setSetupCompleted(settings.setupCompleted ?? false);
    } catch (error) {
      if (sequence !== settingsSequence.current || scopeRef.current !== target) return;
      setSetupCompleted(false);
      console.error(t('capture.loadSettingsFailed'), error);
      telemetry.captureException(error, { scope: 'capture.loadSettings' });
    }

    // Best-effort: fetch the most recent bill so we can warn the user about
    // sudden usage spikes (anomaly detection). Failure here is silent.
    try {
      const latest = await apiService.getLatestBill(target);
      if (sequence !== settingsSequence.current || scopeRef.current !== target) return;
      setLastBill(latest);
    } catch {
      if (sequence === settingsSequence.current && scopeRef.current === target) setLastBill(undefined);
    } finally {
      if (sequence === settingsSequence.current && scopeRef.current === target) {
        loadedScope.current = target;
        setBaselineLoaded(true);
      }
    }
  };

  const invalidateRecognition = () => {
    ocrSequence.current += 1;
    setProcessing(false);
    setMeterReading('');
    setOcrError(null);
    setLowConfidence(false);
    setReadingVerified(false);
  };

  const takePicture = async () => {
    if (cameraRef.current && isCameraReady && !takingPicture) {
      setTakingPicture(true);
      try {
        // Capture at full quality, compression handled separately to control cost
        const photo = await cameraRef.current.takePictureAsync({
          quality: 1,
          base64: false,
        });
        if (photo) {
          await prepareAndProcess(photo.uri, true);
        }
      } catch (error) {
        console.error(t('capture.takePictureFailed'), error);
        Alert.alert(t('common.error'), t('capture.takePictureFailed'));
      } finally {
        setTakingPicture(false);
      }
    }
  };

  const pickImage = async () => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [4, 3],
        quality: 1,
        base64: false,
      });

      if (!result.canceled && result.assets && result.assets.length > 0) {
        const asset = result.assets[0];
        await prepareAndProcess(asset.uri);
      }
    } catch (error) {
      console.error(t('capture.selectImageFailed'), error);
      Alert.alert(t('common.error'), t('capture.selectImageFailed'));
    }
  };

  // Compress -> show preview -> kick off OCR. Centralises the camera & gallery flow.
  const persistCameraPhoto = async (uri: string) => {
    setAlbumStatus('saving');
    setAlbumStatus(await saveMeterPhotoToAlbum(uri));
  };

  const prepareAndProcess = async (uri: string, fromCamera = false) => {
    invalidateRecognition();
    const preparationSequence = ocrSequence.current;
    setCapturedImage(uri);
    setCapturedBase64(null);
    setCameraPhoto(fromCamera);
    setAlbumStatus(null);
    if (fromCamera) await persistCameraPhoto(uri);
    if (preparationSequence !== ocrSequence.current) return;
    try {
      const compressed = await compressForOcr(uri);
      if (preparationSequence !== ocrSequence.current) return;
      setCapturedBase64(compressed.base64);
      await processImage(compressed.base64);
    } catch (error) {
      if (preparationSequence !== ocrSequence.current) return;
      console.error('image compression failed', error);
      setOcrError(t('errors.ocr.compressionFailed'));
    }
  };

  const processImage = async (imageBase64: string | null) => {
    if (!imageBase64) {
      return;
    }
    if (!baselineLoaded || loadedScope.current !== selection || (meterReplaced && replacementInitialReading.trim() === '')) {
      setOcrError(t('meterSafety.startingRequired'));
      return;
    }
    const requestSequence = ++ocrSequence.current;
    setReadingVerified(false);

    // Dev mode: skip Gemini call entirely to save cost while testing UI
    if (isDevModeAvailable() && getDevMode().skipOcr) {
      const prev = activePreviousReading;
      const fake = String(Math.round(prev + 50 + Math.random() * 150));
      setMeterReading(fake);
      showToast({ kind: 'info', message: t('capture.ocrSkipped') });
      return;
    }

    setProcessing(true);
    setOcrError(null);
    setLowConfidence(false);
    try {
      const result = await apiService.processImage({
        imageBase64,
        previousReading: activePreviousReading,
        previousUsage: meterReplaced ? undefined : lastUsage ?? undefined,
      }, selection);
      if (requestSequence !== ocrSequence.current) return;
      if (result?.reading != null && Number.isFinite(result.reading)) {
        setMeterReading(String(result.reading));
        const issue = assessMeterReading(result.reading, activePreviousReading, meterReplaced ? null : lastUsage);
        if (issue && issue !== 'unusualUsage') {
          setLowConfidence(true);
          setOcrError(t(`meterSafety.${issue}`, { previous: activePreviousReading }));
          return;
        }
        if (result.requiresReview || !Number.isFinite(result.confidence) || result.confidence < 0.85 || issue === 'unusualUsage') {
          setLowConfidence(true);
          showToast({
            kind: 'info',
            message: result.fallbackUsed
              ? t('capture.ocrFallbackReview', { model: result.model ?? 'Gemini' })
              : t('capture.verifyReadingHint'),
          });
        } else {
          showToast({
            kind: 'success',
            message: result.fallbackUsed
              ? t('capture.ocrFallbackSucceeded', { model: result.model ?? 'Gemini', reading: result.reading })
              : t('capture.ocrSucceeded', { reading: result.reading }),
          });
        }
      } else {
        setOcrError(t('errors.ocr.failed'));
      }
    } catch (error) {
      if (requestSequence !== ocrSequence.current) return;
      console.error('OCR failed', error);
      telemetry.captureException(error, { scope: 'capture.ocr' });
      const message = error instanceof Error ? error.message : String(error);
      // Backend failures arrive as i18n keys (e.g. "errors.ocr.upstream_failed").
      // Translate them so the user sees a friendly message and can enter the
      // reading manually; fall back to a generic OCR error for anything else.
      if (message.startsWith('errors.')) {
        const translated = t(message);
        setOcrError(translated === message ? t('errors.ocr.failed') : translated);
      } else {
        setOcrError(message || t('errors.ocr.failed'));
      }
    } finally {
      if (requestSequence === ocrSequence.current) setProcessing(false);
    }
  };

  const retryOcr = () => {
    if (capturedBase64) {
      processImage(capturedBase64);
    }
  };

  const validationError = (): string | null => {
    if (readOnly || selection === 'all') return 'rentals.chooseForCapture';
    if (!baselineLoaded || loadedScope.current !== selection) return 'rentals.waitForSpace';
    if (!meterReading.trim()) return 'capture.pleaseEnterMeterReading';
    if (meterReplaced && !replacementInitialReading.trim()) return 'meterSafety.startingRequired';
    const issue = assessMeterReading(Number(meterReading), activePreviousReading, meterReplaced ? null : lastUsage);
    if (issue && issue !== 'unusualUsage') return `meterSafety.${issue}`;
    if (!Number.isFinite(Number(electricityRate)) || Number(electricityRate) <= 0 ||
        !rent.trim() || !Number.isFinite(Number(rent)) || Number(rent) < 0) return 'meterSafety.invalidBill';
    if ((lowConfidence || issue === 'unusualUsage') && !readingVerified) return 'meterSafety.reviewRequired';
    return null;
  };

  const calculateBill = () => {
    const error = validationError();
    if (error) {
      Alert.alert(t('common.error'), t(error, { previous: activePreviousReading }));
      return;
    }
    setShowConfirm(true);
  };

  // Generate a stable client-side ID used as the GCS object name (orphan photos
  // are cleaned by bucket lifecycle). Bill.ID is a separate Firestore-generated ID.
  const newUploadId = (): string =>
    `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  const confirmAndSave = async () => {
    const error = validationError();
    if (error) {
      setShowConfirm(false);
      Alert.alert(t('common.error'), t(error, { previous: activePreviousReading }));
      return;
    }
    const currentReading = parseFloat(meterReading);
    const rate = parseFloat(electricityRate);
    const rentAmount = parseFloat(rent);
    const period = currentPeriod();

    setSaving(true);
    try {
      let imageUrl: string | undefined;

      // Upload the compressed image first (if present) so the bill record can reference it.
      if (capturedBase64) {
        try {
          setSavingStage('upload');
          const uploadId = newUploadId();
          const signed = await apiService.signUpload(uploadId, 'image/jpeg', selection);
          const bytes = base64ToBytes(capturedBase64);
          await apiService.putBinaryToSignedUrl(signed.uploadUrl, bytes, 'image/jpeg');
          imageUrl = signed.gcsPath;
        } catch (uploadErr) {
          // Photo upload is best-effort; the bill still saves without it.
          console.warn('photo upload failed; saving bill without imageUrl', uploadErr);
        }
      }

      setSavingStage('create');
      if (scopeRef.current !== selection) return;
      const bill = await apiService.createBill({
        meterReading: currentReading,
        previousReading: activePreviousReading,
        electricityRate: rate,
        rent: rentAmount,
        period,
        imageUrl,
        meterReplaced,
      }, selection);
      if (user?.uid && capturedImage) {
        try {
          await keepBillImage(user.uid, selection === 'personal' ? bill.id : `${selection}:${bill.id}`, 'meter', capturedImage);
        } catch {
          showToast({ kind: 'info', message: t('billMedia.localPhotoFailed') });
        }
      }

      if (scopeRef.current !== selection) return;

      setShowConfirm(false);
      setPreviousReading(String(bill.meterReading));
      setLastBill(bill);
      setIsScreenFocused(false);
      setIsCameraReady(false);
      retake();
      showToast({ kind: 'success', message: t('capture.billCalculatedAndSaved') });
      // Bridge the "bill saved" → "history" transition with an interstitial
      // ad. No-op when no ad is ready, on cooldown, or on Web/Jest. Awaiting
      // ensures navigation only happens after the user dismisses the ad,
      // which is the natural UX pattern Google recommends.
      await maybeShowInterstitialAd();
      router.push('/(tabs)/history');
    } catch (error) {
      console.error(t('capture.createBillFailedConsole'), error);
      const key = error instanceof Error && error.message.startsWith('errors.') ? error.message : 'capture.createBillFailed';
      Alert.alert(t('common.error'), t(key));
      if (key === 'errors.bill.stale_reading' && scopeRef.current === selection) {
        setShowConfirm(false);
        await loadSettings();
      }
    } finally {
      setSaving(false);
      setSavingStage(null);
    }
  };

  const retake = () => {
    setCapturedImage(null);
    setCapturedBase64(null);
    setCameraPhoto(false);
    setAlbumStatus(null);
    invalidateRecognition();
    setMeterReplaced(false);
    setReplacementInitialReading('');
  };

  const handleCameraFlip = () => {
    setIsCameraReady(false);
    setFacing(facing === 'back' ? 'front' : 'back');
    
    // Small delay so the camera can re-initialise
    setTimeout(() => {
      setIsCameraReady(true);
    }, 100);
  };

  // Gate the capture flow behind onboarding: until the user has saved their
  // defaults (rate / rent / previous reading), send them to Settings first so
  // bills aren't created with placeholder defaults.
  if (readOnly) {
    return <SafeAreaView className="flex-1 bg-background" edges={['top', 'bottom']}>
      <View className="px-5"><RentalSelector allowAll={false} /></View>
      <View className="flex-1 items-center justify-center px-6 gap-4">
        <Ionicons name="lock-closed-outline" size={44} color={isDarkColorScheme ? '#67e8f9' : '#0e7490'} />
        <Text className="text-lg font-semibold text-foreground">{t('rentals.readOnly')}</Text>
        <Text className="text-sm text-muted-foreground text-center">{t('rentals.chooseForCapture')}</Text>
      </View>
    </SafeAreaView>;
  }

  if (setupCompleted === false) {
    return (
      <SafeAreaView className="flex-1 bg-background" edges={['top', 'bottom']}>
        <View className="px-5"><RentalSelector allowAll={false} /></View>
        <View className="flex-1 justify-center items-center px-6">
          <Ionicons
            name="settings-outline"
            size={64}
            color={isDarkColorScheme ? '#9CA3AF' : '#6B7280'}
          />
          <Text className="text-lg font-semibold text-foreground text-center mt-4">
            {t('capture.setupRequiredTitle')}
          </Text>
          <Text className="text-sm text-muted-foreground text-center mt-2">
            {t('capture.setupRequiredHint')}
          </Text>
          <TouchableOpacity
            className="bg-primary rounded-lg px-6 py-3 mt-6"
            onPress={() => router.push('/(tabs)/settings')}
          >
            <Text className="text-primary-foreground font-semibold">{t('capture.goToSettings')}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (!permission) {
    return <View />;
  }

  if (!permission.granted) {
    return (
      <SafeAreaView className="flex-1 bg-background" edges={['top', 'bottom']}>
        <View className="px-5"><RentalSelector allowAll={false} /></View>
        <View className="flex-1 justify-center items-center px-6">
          <Ionicons 
            name="camera-outline" 
            size={64} 
            color={isDarkColorScheme ? '#9CA3AF' : '#6B7280'} 
          />
          <Text className="text-lg text-foreground text-center mt-4">
            {t('capture.cameraPermissionTitle')}
          </Text>
          <TouchableOpacity
            className="bg-primary dark:bg-primary rounded-lg px-6 py-3 mt-6"
            onPress={requestPermission}
          >
            <Text className="text-primary-foreground font-semibold">{t('capture.grantPermission')}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (capturedImage) {
    const currentReadingNum = parseFloat(meterReading) || 0;
    const prevReadingNum = activePreviousReading || 0;
    const rateNum = parseFloat(electricityRate) || 0;
    const rentNum = parseFloat(rent) || 0;
    const usageNum = Math.max(0, currentReadingNum - prevReadingNum);
    const electricityCostNum = usageNum * rateNum;
    const totalNum = electricityCostNum + rentNum;
    const fmt = (n: number) => (Number.isInteger(n) ? n.toString() : n.toFixed(2));
    const readingIssue = assessMeterReading(Number(meterReading), activePreviousReading, meterReplaced ? null : lastUsage);

    return (
      <SafeAreaView className="flex-1 bg-background" edges={['top']}>
        <ScrollView 
          className="flex-1" 
          showsVerticalScrollIndicator={false} 
          contentContainerStyle={{ paddingBottom: 20 }}
        >
          <View className="p-5">
            <RentalSelector allowAll={false} disabled={saving || processing || takingPicture} />
            <View className="relative mb-6">
              <Image 
                source={{ uri: capturedImage }} 
                className="w-full h-80 rounded-2xl"
                resizeMode="cover"
              />
              {processing && (
                <View className="absolute inset-0 bg-black/70 rounded-2xl justify-center items-center">
                  <ActivityIndicator size="large" color="#FFFFFF" />
                  <Text className="text-white mt-3 text-base">{t('capture.processingImage')}</Text>
                </View>
              )}
            </View>

            {cameraPhoto && albumStatus && (
              <View className="mb-4 gap-2">
                <Text accessibilityLiveRegion="polite" className="text-sm text-muted-foreground">
                  {t(`billMedia.album.${albumStatus}`)}
                </Text>
                {(albumStatus === 'denied' || albumStatus === 'failed') && (
                  <View className="flex-row gap-4">
                    <TouchableOpacity onPress={() => persistCameraPhoto(capturedImage)}>
                      <Text className="text-primary font-semibold">{t('billMedia.retrySave')}</Text>
                    </TouchableOpacity>
                    {albumStatus === 'denied' && (
                      <TouchableOpacity onPress={() => Linking.openSettings().catch(() => undefined)}>
                        <Text className="text-primary font-semibold">{t('billMedia.openSettings')}</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                )}
              </View>
            )}

            {ocrError && (
              <View className="bg-red-50 dark:bg-red-900/40 border border-red-300 dark:border-red-700 rounded-lg p-3 mb-4">
                <View className="flex-row items-start">
                  <Ionicons name="alert-circle" size={18} color={isDarkColorScheme ? '#FCA5A5' : '#DC2626'} />
                  <Text className="flex-1 ml-2 text-sm text-red-700 dark:text-red-200">{ocrError}</Text>
                </View>
                {capturedBase64 && (
                  <TouchableOpacity
                    className="self-start mt-2 flex-row items-center"
                    onPress={retryOcr}
                    disabled={processing}
                  >
                    <Ionicons name="refresh" size={16} color={isDarkColorScheme ? '#FCA5A5' : '#DC2626'} />
                    <Text className="ml-1 text-sm font-semibold text-red-700 dark:text-red-200">
                      {t('capture.ocrRetry')}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            )}

            {lowConfidence && !ocrError && (
              <View className="bg-amber-50 dark:bg-amber-900/40 border border-amber-300 dark:border-amber-700 rounded-lg p-3 mb-4 flex-row items-start">
                <Ionicons name="warning" size={18} color={isDarkColorScheme ? '#FBBF24' : '#D97706'} />
                <Text className="flex-1 ml-2 text-sm text-amber-800 dark:text-amber-200">
                  {t('capture.verifyReadingHint')}
                </Text>
              </View>
            )}

            <View className="space-y-4">
              <PreviousElectricityCost previous={lastBill}
                currentCost={meterReading && (readingIssue === null || readingIssue === 'unusualUsage') ? electricityCostNum : undefined} />
              <View className="flex-row items-center justify-between gap-3 py-3">
                <Text className="flex-1 text-sm font-medium text-foreground">{t('meterSafety.replaced')}</Text>
                <Switch
                  accessibilityLabel={t('meterSafety.replaced')}
                  value={meterReplaced}
                  onValueChange={(value) => {
                    setMeterReplaced(value);
                    setReplacementInitialReading('');
                    invalidateRecognition();
                  }}
                />
              </View>
              {meterReplaced && (
                <View className="mb-3 gap-2">
                  <Text className="text-sm text-muted-foreground">{t('meterSafety.startingLabel')}</Text>
                  <TextInput
                    accessibilityLabel={t('meterSafety.startingLabel')}
                    className="border border-border rounded-lg px-4 py-3 text-foreground bg-card text-base"
                    value={replacementInitialReading}
                    keyboardType="decimal-pad"
                    onChangeText={(text) => {
                      setReplacementInitialReading(sanitizeDecimal(text));
                      invalidateRecognition();
                    }}
                  />
                  <Text className="text-sm text-muted-foreground">{t('meterSafety.replacementScope')}</Text>
                  <TouchableOpacity onPress={retryOcr} disabled={processing || !replacementInitialReading.trim()}>
                    <Text className="text-primary font-semibold">{t('capture.ocrRetry')}</Text>
                  </TouchableOpacity>
                </View>
              )}
              <View>
                <Text className="text-sm font-medium text-muted-foreground mb-2">
                  {t('capture.meterReading')}
                </Text>
                <TextInput
                  className="border border-border rounded-lg px-4 py-3 text-foreground bg-card text-base"
                  value={meterReading}
                  onChangeText={(text) => {
                    ocrSequence.current += 1;
                    setProcessing(false);
                    setMeterReading(sanitizeDecimal(text));
                    setOcrError(null);
                    setReadingVerified(false);
                  }}
                  keyboardType="numeric"
                  placeholder={t('capture.enterMeterReading')}
                  placeholderTextColor={isDarkColorScheme ? '#9CA3AF' : '#6B7280'}
                />
              </View>

              <View>
                <Text className="text-sm font-medium text-muted-foreground mb-2">
                  {t('capture.previousMeterReading')}
                </Text>
                <TextInput
                  className="border border-border rounded-lg px-4 py-3 text-foreground bg-card text-base"
                  value={previousReading}
                  editable={false}
                  keyboardType="numeric"
                  placeholder={t('capture.enterPreviousMeterReading')}
                  placeholderTextColor={isDarkColorScheme ? '#9CA3AF' : '#6B7280'}
                />
              </View>

              {(lowConfidence || readingIssue === 'unusualUsage') && (
                <View className="flex-row items-center justify-between gap-3 py-3">
                  <Text className="flex-1 text-sm text-foreground">{t('meterSafety.reviewLabel')}</Text>
                  <Switch accessibilityLabel={t('meterSafety.reviewLabel')} value={readingVerified} onValueChange={setReadingVerified} />
                </View>
              )}

              <View>
                <Text className="text-sm font-medium text-muted-foreground mb-2">
                  {t('capture.electricityRate')}
                </Text>
                <TextInput
                  className="border border-border rounded-lg px-4 py-3 text-foreground bg-card text-base"
                  value={electricityRate}
                  onChangeText={(text) => setElectricityRate(sanitizeDecimal(text))}
                  keyboardType="decimal-pad"
                  placeholder={t('capture.enterElectricityRate')}
                  placeholderTextColor={isDarkColorScheme ? '#9CA3AF' : '#6B7280'}
                />
              </View>

              <View>
                <Text className="text-sm font-medium text-muted-foreground mb-2">
                  {t('capture.rent')}
                </Text>
                <TextInput
                  className="border border-border rounded-lg px-4 py-3 text-foreground bg-card text-base"
                  value={rent}
                  onChangeText={(text) => setRent(sanitizeDecimal(text))}
                  keyboardType="numeric"
                  placeholder={t('capture.enterRent')}
                  placeholderTextColor={isDarkColorScheme ? '#9CA3AF' : '#6B7280'}
                />
              </View>
            </View>

            <View className="flex-row gap-3 mt-8">
              <TouchableOpacity
                className="flex-1 flex-row items-center justify-center border-2 border-primary rounded-lg py-3"
                onPress={retake}
              >
                <Ionicons 
                  name="camera-reverse" 
                  size={20} 
                  color={isDarkColorScheme ? '#60A5FA' : '#2563EB'} 
                />
                <Text className="text-primary font-semibold ml-2">
                  {t('capture.retake')}
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                className="flex-1 flex-row items-center justify-center bg-primary dark:bg-primary rounded-lg py-3"
                onPress={calculateBill}
                disabled={processing}
              >
                <Ionicons name="calculator" size={20} color="#FFFFFF" />
                <Text className="text-primary-foreground font-semibold ml-2">{t('capture.calculateBill')}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>

        {/* Step 3: Confirm overlay */}
        {showConfirm && (
          <View
            className="absolute inset-0 justify-end bg-black/60"
            style={{ zIndex: 50 }}
          >
            <View className="bg-card rounded-t-3xl p-6 border-t border-border">
              <View className="flex-row items-center justify-between mb-4">
                <Text className="text-xl font-bold text-card-foreground">
                  {t('capturePreview.title')}
                </Text>
                <TouchableOpacity onPress={() => !saving && setShowConfirm(false)} disabled={saving}>
                  <Ionicons
                    name="close"
                    size={24}
                    color={isDarkColorScheme ? '#D1D5DB' : '#374151'}
                  />
                </TouchableOpacity>
              </View>

              <View className="space-y-2 mb-5">
                <Text className="text-sm text-muted-foreground">
                  {t('capturePreview.period', { period: currentPeriod() })}
                </Text>
                <Text className="text-sm text-card-foreground">
                  {t('capturePreview.usage', {
                    usage: fmt(usageNum),
                    current: fmt(currentReadingNum),
                    previous: fmt(prevReadingNum),
                  })}
                </Text>
                <Text className="text-sm text-card-foreground">
                  {t('capturePreview.electricityLine', {
                    usage: fmt(usageNum),
                    rate: fmt(rateNum),
                    cost: fmt(electricityCostNum),
                  })}
                </Text>
                <Text className="text-sm text-card-foreground">
                  {t('capturePreview.rentLine', { rent: fmt(rentNum) })}
                </Text>
                <PreviousElectricityCost previous={lastBill} currentCost={electricityCostNum} />
                {meterReplaced && <Text className="text-sm text-muted-foreground">{t('meterSafety.replacementScope')}</Text>}
                <View className="border-t border-border pt-2 mt-1">
                  <Text className="text-lg font-bold text-primary">
                    {t('capturePreview.totalLine', { total: fmt(totalNum) })}
                  </Text>
                </View>
              </View>

              {/* Anomaly: usage > 2x previous month is almost certainly a typo. */}
              {lastUsage != null && lastUsage > 0 && usageNum > lastUsage * 2 && (
                <View className="bg-amber-50 dark:bg-amber-900/40 border border-amber-300 dark:border-amber-700 rounded-lg p-3 mb-3 flex-row items-start">
                  <Ionicons
                    name="warning"
                    size={18}
                    color={isDarkColorScheme ? '#FBBF24' : '#D97706'}
                  />
                  <Text className="flex-1 ml-2 text-sm text-amber-800 dark:text-amber-200">
                    {t('capturePreview.anomalyWarning', {
                      usage: fmt(usageNum),
                      prev: fmt(lastUsage),
                    })}
                  </Text>
                </View>
              )}

              {saving && (
                <View className="flex-row items-center mb-3">
                  <ActivityIndicator size="small" color={isDarkColorScheme ? '#60A5FA' : '#2563EB'} />
                  <Text className="ml-2 text-sm text-muted-foreground">
                    {savingStage === 'upload'
                      ? t('capturePreview.uploadingPhoto')
                      : t('capturePreview.savingBill')}
                  </Text>
                </View>
              )}

              <View className="flex-row gap-3">
                <TouchableOpacity
                  className="flex-1 border-2 border-primary rounded-lg py-3 items-center"
                  onPress={() => setShowConfirm(false)}
                  disabled={saving}
                >
                  <Text className="text-primary font-semibold">{t('capturePreview.back')}</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  className={`flex-1 rounded-lg py-3 items-center ${
                    saving ? 'bg-primary/60' : 'bg-primary'
                  }`}
                  onPress={confirmAndSave}
                  disabled={saving}
                >
                  <Text className="text-primary-foreground font-semibold">
                    {t('capturePreview.confirm')}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        )}
      </SafeAreaView>
    );
  }

  // Only render the camera when the screen is focused and the camera is ready
  if (!isScreenFocused || !isCameraReady || !baselineLoaded) {
    return (
      <SafeAreaView className="flex-1 bg-black" edges={['top', 'bottom']}>
        <View className="flex-1 justify-center items-center">
          <ActivityIndicator size="large" color="#FFFFFF" />
          <Text className="text-white mt-3 text-base">{t('capture.startingCamera')}</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-black" edges={['top', 'bottom']}>
      <View className="bg-background px-5"><RentalSelector allowAll={false} disabled={takingPicture} /></View>
      <View className="flex-1 relative">
        <CameraView 
          style={{ flex: 1 }} 
          facing={facing} 
          ref={cameraRef}
          mode="picture"
          onCameraReady={() => setIsCameraReady(true)}
        />
        
        {/* Camera controls - absolutely positioned */}
        <View className="absolute top-0 right-0 p-5 pt-12">
          <TouchableOpacity
            className="bg-black/30 rounded-full p-3"
            onPress={handleCameraFlip}
            accessibilityLabel={t('capture.flipCamera')}
          >
            <Ionicons name="camera-reverse" size={30} color="#FFFFFF" />
          </TouchableOpacity>
        </View>

        <View className="absolute bottom-0 left-0 right-0 pb-8">
          <View className="flex-row justify-around items-center px-8">
            <TouchableOpacity 
              className="bg-black/30 rounded-full p-3"
              onPress={pickImage}
              accessibilityLabel={t('capture.choosePhoto')}
            >
              <Ionicons name="images" size={30} color="#FFFFFF" />
            </TouchableOpacity>

            <TouchableOpacity 
              className="bg-white rounded-full p-5"
              onPress={takePicture}
              disabled={!isCameraReady || takingPicture}
              accessibilityLabel={t('capture.takePhoto')}
            >
              <View className="bg-white rounded-full w-16 h-16 border-4 border-black" />
            </TouchableOpacity>

            <View className="p-3 w-12" />
          </View>
        </View>
      </View>
    </SafeAreaView>
  );
} 