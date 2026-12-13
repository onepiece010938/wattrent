import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { captureRef, releaseCapture } from '@/lib/viewCapture';

export interface BillShareTextHandle {
  capture(message: string): Promise<string>;
}

function webTextImage(message: string): string {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('billMedia.shareFailed');
  context.font = '24px sans-serif';
  const lines: string[] = [];
  for (const paragraph of message.split('\n')) {
    let line = '';
    for (const character of paragraph) {
      if (context.measureText(line + character).width > 640) {
        lines.push(line);
        line = character;
      } else line += character;
    }
    lines.push(line);
  }
  canvas.width = 720;
  canvas.height = Math.max(220, 112 + lines.length * 38);
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#0891b2';
  context.font = 'bold 28px sans-serif';
  context.fillText('WattRent', 40, 50);
  context.font = '24px sans-serif';
  context.fillStyle = '#18181b';
  lines.forEach((line, index) => context.fillText(line, 40, 104 + index * 38));
  return canvas.toDataURL('image/jpeg', 0.95);
}

const BillShareText = forwardRef<BillShareTextHandle>(function BillShareText(_props, ref) {
  const view = useRef<View>(null);
  const sequence = useRef(0);
  const pending = useRef<{ id: number; resolve: (uri: string) => void; reject: (error: Error) => void } | null>(null);
  const capturing = useRef(false);
  const [job, setJob] = useState<{ id: number; message: string } | null>(null);
  useEffect(() => () => {
    pending.current?.reject(new Error('billMedia.shareFailed'));
    pending.current = null;
  }, []);
  useImperativeHandle(ref, () => ({
    async capture(message: string) {
      if (message.length > 4000) throw new Error('billMedia.messageTooLong');
      if (Platform.OS === 'web') return webTextImage(message);
      if (pending.current || capturing.current) throw new Error('billMedia.shareFailed');
      return new Promise<string>((resolve, reject) => {
        const id = ++sequence.current;
        pending.current = { id, resolve, reject };
        setJob({ id, message });
      });
    },
  }), []);

  const captureReady = async () => {
    const request = pending.current;
    if (!request || request.id !== job?.id || capturing.current) return;
    capturing.current = true;
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const uri = await captureRef(view, { format: 'jpg', quality: 0.95, result: 'tmpfile', width: 1080 });
      if (pending.current?.id === request.id) request.resolve(uri); else releaseCapture(uri);
    } catch {
      request.reject(new Error('billMedia.shareFailed'));
    } finally {
      if (pending.current?.id === request.id) pending.current = null;
      capturing.current = false;
      setJob(null);
    }
  };

  if (!job || Platform.OS === 'web') return null;
  return (
    <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
      style={{ position: 'absolute', left: -10000, top: 0, width: 720 }}>
      <View key={job.id} ref={view} collapsable={false} onLayout={captureReady}
        style={{ width: 720, backgroundColor: '#ffffff', padding: 40 }}>
        <Text style={{ color: '#0891b2', fontSize: 28, fontWeight: '700', marginBottom: 24 }}>WattRent</Text>
        <Text style={{ color: '#18181b', fontSize: 24, lineHeight: 38 }}>{job.message}</Text>
      </View>
    </View>
  );
});

export default BillShareText;

export function releaseBillTextImage(uri: string): void {
  if (Platform.OS !== 'web') {
    releaseCapture(uri);
  }
}