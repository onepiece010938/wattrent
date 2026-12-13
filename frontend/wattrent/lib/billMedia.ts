import { Platform, Share } from 'react-native';
import * as MediaLibrary from 'expo-media-library';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import * as Clipboard from 'expo-clipboard';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import AsyncStorage from '@react-native-async-storage/async-storage';

export type AlbumSaveResult = 'saved' | 'denied' | 'failed' | 'unsupported';

export async function saveMeterPhotoToAlbum(uri: string): Promise<AlbumSaveResult> {
  if (Platform.OS === 'web') return 'unsupported';
  try {
    if (Platform.OS !== 'android' || Number(Platform.Version) < 29) {
      let permission = await MediaLibrary.getPermissionsAsync(true, ['photo']);
      if (!permission.granted && permission.canAskAgain) {
        permission = await MediaLibrary.requestPermissionsAsync(true, ['photo']);
      }
      if (!permission.granted) return 'denied';
    }
    await MediaLibrary.saveToLibraryAsync(uri);
    return 'saved';
  } catch {
    return 'failed';
  }
}

export type BillImageKind = 'meter' | 'receipt';
export type BillImages = Partial<Record<BillImageKind, string>>;
const kinds: BillImageKind[] = ['meter', 'receipt'];

async function mediaContext(userId: string, billId?: string) {
  if (!userId || !FileSystem.documentDirectory) throw new Error('billMedia.unavailable');
  const owner = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, userId);
  const prefix = `wattrent:bill-media:${owner}:`;
  const userDirectory = `${FileSystem.documentDirectory}bill-media/${owner}/`;
  const cacheDirectory = FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}bill-media/${owner}/` : null;
  const bill = billId ? await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, billId) : '';
  return { prefix, key: `${prefix}${bill}`, directory: bill ? `${userDirectory}${bill}/` : userDirectory,
    cacheDirectory: cacheDirectory && bill ? `${cacheDirectory}${bill}/` : cacheDirectory };
}

async function readIndex(key: string): Promise<BillImages> {
  try {
    const stored = JSON.parse((await AsyncStorage.getItem(key)) ?? '{}');
    const valid: BillImages = {};
    for (const kind of kinds) {
      if (typeof stored?.[kind] === 'string' &&
          new RegExp(`^${kind}-[a-zA-Z0-9-]+\\.jpg$`).test(stored[kind])) valid[kind] = stored[kind];
    }
    return valid;
  } catch {
    return {};
  }
}

export async function getBillImages(userId: string, billId: string): Promise<BillImages> {
  if (Platform.OS === 'web') return {};
  const context = await mediaContext(userId, billId);
  const index = await readIndex(context.key);
  const images: BillImages = {};
  for (const kind of kinds) {
    if (index[kind]) {
      const uri = context.directory + index[kind];
      if ((await FileSystem.getInfoAsync(uri)).exists) images[kind] = uri;
    }
  }
  return images;
}

export async function keepBillImage(
  userId: string, billId: string, kind: BillImageKind, source: string,
): Promise<string> {
  if (Platform.OS === 'web') return source;
  const context = await mediaContext(userId, billId);
  await FileSystem.makeDirectoryAsync(context.directory, { intermediates: true });
  const image = await manipulateAsync(source, [], { compress: 0.95, format: SaveFormat.JPEG });
  const filename = `${kind}-${Crypto.randomUUID()}.jpg`;
  const uri = context.directory + filename;
  await FileSystem.copyAsync({ from: image.uri, to: uri });
  const index = await readIndex(context.key);
  const previous = index[kind];
  try {
    await AsyncStorage.setItem(context.key, JSON.stringify({ ...index, [kind]: filename }));
  } catch {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    throw new Error('billMedia.saveFailed');
  }
  if (previous) await FileSystem.deleteAsync(context.directory + previous, { idempotent: true }).catch(() => undefined);
  return uri;
}

export async function removeBillImage(userId: string, billId: string, kind: BillImageKind): Promise<void> {
  if (Platform.OS === 'web') return;
  const context = await mediaContext(userId, billId);
  const index = await readIndex(context.key);
  const previous = index[kind];
  if (context.cacheDirectory) await FileSystem.deleteAsync(context.cacheDirectory, { idempotent: true });
  if (previous) await FileSystem.deleteAsync(context.directory + previous, { idempotent: true });
  delete index[kind];
  await AsyncStorage.setItem(context.key, JSON.stringify(index));
}

export async function clearBillImages(userId: string, billId?: string): Promise<void> {
  if (Platform.OS === 'web') return;
  const context = await mediaContext(userId, billId);
  await FileSystem.deleteAsync(context.directory, { idempotent: true });
  if (context.cacheDirectory) await FileSystem.deleteAsync(context.cacheDirectory, { idempotent: true });
  const keys = (await AsyncStorage.getAllKeys()).filter(key => billId ? key === context.key : key.startsWith(context.prefix));
  if (keys.length) await AsyncStorage.multiRemove(keys);
}

export async function downloadMeterImage(userId: string, billId: string, url: string): Promise<string> {
  if (!/^https:\/\/(?:[a-z0-9.-]+\.)?storage\.googleapis\.com\//i.test(url)) {
    throw new Error('billMedia.photoUnavailable');
  }
  if (Platform.OS === 'web') return url;
  if (!FileSystem.cacheDirectory) throw new Error('billMedia.unavailable');
  const temporary = `${FileSystem.cacheDirectory}meter-${Crypto.randomUUID()}.jpg`;
  try {
    const result = await FileSystem.downloadAsync(url, temporary, {
      sessionType: FileSystem.FileSystemSessionType.FOREGROUND,
    });
    if (result.status !== 200) throw new Error('billMedia.photoUnavailable');
    return await keepBillImage(userId, billId, 'meter', result.uri);
  } finally {
    await FileSystem.deleteAsync(temporary, { idempotent: true }).catch(() => undefined);
  }
}

export async function copyBillText(message: string): Promise<void> {
  await Clipboard.setStringAsync(message);
}

export async function shareBillImages(
  message: string, images: string[], title: string, identity?: { userId: string; billId: string; textImage?: string },
): Promise<void> {
  if (!images.length) {
    await Share.share({ message, title });
    return;
  }
  await copyBillText(message);
  const sources = identity?.textImage ? [identity.textImage, ...images] : images;
  if (Platform.OS === 'web') {
    if (typeof navigator === 'undefined' || !navigator.share) throw new Error('billMedia.shareUnavailable');
    const files = await Promise.all(sources.map(async (uri, index) => {
      const response = await fetch(uri, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('billMedia.photoUnavailable');
      const blob = await response.blob();
      return new File([blob], `wattrent-${index + 1}.jpg`, { type: blob.type || 'image/jpeg' });
    }));
    if (!navigator.canShare?.({ files })) throw new Error('billMedia.shareUnavailable');
    try {
      await navigator.share({ title, text: message, files });
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'AbortError') throw new Error('billMedia.shareFailed');
    }
    return;
  }
  if (!identity) throw new Error('billMedia.unavailable');
  const context = await mediaContext(identity.userId, identity.billId);
  if (!context.cacheDirectory) throw new Error('billMedia.unavailable');
  const shareDirectory = `${context.cacheDirectory}${Crypto.randomUUID()}/`;
  try {
    await FileSystem.makeDirectoryAsync(shareDirectory, { intermediates: true });
    const urls: string[] = [];
    for (const [index, source] of sources.entries()) {
      const uri = `${shareDirectory}photo-${index + 1}.jpg`;
      await FileSystem.copyAsync({ from: source, to: uri });
      urls.push(uri);
    }
    const nativeShare = require('react-native-share').default as typeof import('react-native-share').default;
    await nativeShare.open({
      title, message, urls, type: 'image/jpeg', failOnCancel: false, useInternalStorage: true,
    });
  } catch {
    await FileSystem.deleteAsync(shareDirectory, { idempotent: true }).catch(() => undefined);
    throw new Error('billMedia.shareFailed');
  }
}