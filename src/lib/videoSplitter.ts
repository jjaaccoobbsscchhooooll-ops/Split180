import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  EncodedPacketSink,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';

export interface PlannedSegment {
  index: number;
  start: number;
  end: number;
  duration: number;
  keyframeAligned: boolean;
}

export interface VideoInspection {
  fileName: string;
  fileSize: number;
  duration: number;
  width: number;
  height: number;
  codec: string | null;
  hasAudio: boolean;
  audioCodec: string | null;
  segmentsByPreset: Record<number, PlannedSegment[]>;
}

export interface SplitClipResult {
  index: number;
  filename: string;
  start: number;
  end: number;
  duration: number;
  size: number;
  blob: Blob;
  url: string;
  lossless: boolean;
  processingMs: number;
}

const OPFS_CACHE_FILENAME = 'split180-active-source.bin';

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Copies an Android/browser File into the Origin Private File System (OPFS) in 4MB slices
 * so transient Android content:// picker permissions never expire between splits.
 * Falls back cleanly to the original File if OPFS is unavailable.
 */
export async function cacheSourceFileLocally(file: File): Promise<File> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return file;
  }

  try {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(OPFS_CACHE_FILENAME, { create: true });
    if (typeof handle.createWritable !== 'function') {
      return file;
    }

    const writable = await handle.createWritable();
    const chunkSize = 4 * 1024 * 1024;
    try {
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        const end = Math.min(file.size, offset + chunkSize);
        const chunk = await file.slice(offset, end).arrayBuffer();
        await writable.write(chunk);
      }
      await writable.close();
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }

    const cached = await handle.getFile();
    return new File([cached], file.name, {
      type: file.type || 'video/mp4',
      lastModified: file.lastModified,
    });
  } catch {
    return file;
  }
}

export async function clearCachedSourceFile(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return;
  }
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OPFS_CACHE_FILENAME);
  } catch {
    // Ignore if entry doesn't exist
  }
}

export async function inspectVideoFile(
  file: File,
  presetSeconds: readonly number[],
): Promise<VideoInspection> {
  const input = new Input({
    source: new BlobSource(file, { useStreamReader: false }),
    formats: ALL_FORMATS,
  });

  try {
    const duration = await input.computeDuration();
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();

    if (!videoTrack) {
      throw new Error('No video track found in this file.');
    }

    const [codec, codedWidth, codedHeight, rotation, audioCodec] = await Promise.all([
      videoTrack.getCodec(),
      videoTrack.getCodedWidth(),
      videoTrack.getCodedHeight(),
      videoTrack.getRotation(),
      audioTrack ? audioTrack.getCodec() : Promise.resolve(null),
    ]);

    const swapped = rotation === 90 || rotation === 270;
    const width = swapped ? codedHeight : codedWidth;
    const height = swapped ? codedWidth : codedHeight;

    const segmentsByPreset: Record<number, PlannedSegment[]> = {};
    for (const seconds of presetSeconds) {
      segmentsByPreset[seconds] = await computeSegments(videoTrack, duration, seconds);
    }

    return {
      fileName: file.name,
      fileSize: file.size,
      duration,
      width,
      height,
      codec,
      hasAudio: Boolean(audioTrack),
      audioCodec,
      segmentsByPreset,
    };
  } finally {
    input.dispose();
  }
}

export async function recomputeSegments(
  file: File,
  duration: number,
  maxClipSeconds: number,
): Promise<PlannedSegment[]> {
  const input = new Input({
    source: new BlobSource(file, { useStreamReader: false }),
    formats: ALL_FORMATS,
  });

  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      return fallbackSegments(duration, maxClipSeconds);
    }
    return await computeSegments(videoTrack, duration, maxClipSeconds);
  } catch {
    return fallbackSegments(duration, maxClipSeconds);
  } finally {
    input.dispose();
  }
}

async function computeSegments(
  videoTrack: Awaited<ReturnType<Input['getPrimaryVideoTrack']>>,
  duration: number,
  maxClipSeconds: number,
): Promise<PlannedSegment[]> {
  if (!videoTrack || duration <= 0) {
    return [];
  }

  if (duration <= maxClipSeconds + 0.05) {
    return [
      {
        index: 1,
        start: 0,
        end: duration,
        duration,
        keyframeAligned: true,
      },
    ];
  }

  const sink = new EncodedPacketSink(videoTrack);
  const segments: PlannedSegment[] = [];
  let cursor = 0;
  let index = 1;

  while (cursor < duration - 0.1) {
    const remaining = duration - cursor;
    if (remaining <= maxClipSeconds + 0.05) {
      segments.push({
        index,
        start: cursor,
        end: duration,
        duration: duration - cursor,
        keyframeAligned: true,
      });
      break;
    }

    const targetEnd = cursor + maxClipSeconds;
    const keyPacket = await sink.getKeyPacket(targetEnd);

    if (keyPacket && keyPacket.timestamp > cursor + 1.0 && keyPacket.timestamp <= targetEnd + 0.05) {
      const cutPoint = keyPacket.timestamp;
      segments.push({
        index,
        start: cursor,
        end: cutPoint,
        duration: cutPoint - cursor,
        keyframeAligned: true,
      });
      cursor = cutPoint;
    } else {
      segments.push({
        index,
        start: cursor,
        end: targetEnd,
        duration: targetEnd - cursor,
        keyframeAligned: false,
      });
      cursor = targetEnd;
    }

    index += 1;
    if (index > 200) {
      break;
    }
  }

  return segments;
}

function fallbackSegments(duration: number, maxClipSeconds: number): PlannedSegment[] {
  const segments: PlannedSegment[] = [];
  let cursor = 0;
  let index = 1;
  while (cursor < duration - 0.1) {
    const end = Math.min(duration, cursor + maxClipSeconds);
    segments.push({
      index,
      start: cursor,
      end,
      duration: end - cursor,
      keyframeAligned: false,
    });
    cursor = end;
    index += 1;
  }
  return segments;
}

export async function splitVideoClips(
  file: File,
  segments: PlannedSegment[],
  callbacks: {
    signal?: AbortSignal;
    onClipStart?: (index: number) => void;
    onClipProgress?: (index: number, progress: number) => void;
    onClipReady?: (clip: SplitClipResult) => Promise<void> | void;
  },
): Promise<SplitClipResult[]> {
  const baseName = stripExtension(file.name).replace(/[^\w\-]+/g, '_');
  const totalDigits = String(segments.length).length;
  const results: SplitClipResult[] = [];

  for (const segment of segments) {
    if (callbacks.signal?.aborted) {
      throw new DOMException('Split canceled', 'AbortError');
    }

    callbacks.onClipStart?.(segment.index);
    const startedAt = performance.now();

    const input = new Input({
      source: new BlobSource(file, { useStreamReader: false }),
      formats: ALL_FORMATS,
    });

    try {
      const target = new BufferTarget();
      const output = new Output({
        format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
        target,
      });

      const conversion = await Conversion.init({
        input,
        output,
        tracks: 'primary',
        trim: {
          start: segment.start,
          end: segment.end,
        },
        copy: {
          mode: 'preferred',
          shiftTolerance: Infinity,
          boundaryPolicy: 'shrink',
        },
        showWarnings: false,
      });

      if (!conversion.isValid) {
        throw new Error('This video codec cannot be exported to MP4 on this device.');
      }

      const utilizedVideo = conversion.utilizedTracks.find((t) => t.isVideoTrack());
      const isLossless = segment.keyframeAligned && Boolean(utilizedVideo);

      let abortHandler: (() => void) | undefined;
      if (callbacks.signal) {
        abortHandler = () => {
          void conversion.cancel();
        };
        callbacks.signal.addEventListener('abort', abortHandler, { once: true });
      }

      conversion.onProgress = (progress) => {
        callbacks.onClipProgress?.(segment.index, Math.min(1, Math.max(0, progress)));
      };

      try {
        await conversion.execute();
      } finally {
        if (callbacks.signal && abortHandler) {
          callbacks.signal.removeEventListener('abort', abortHandler);
        }
      }

      const buffer = target.buffer;
      if (!buffer) {
        throw new Error('Failed to generate output buffer for clip.');
      }

      const blob = new Blob([buffer], { type: 'video/mp4' });
      const paddedIndex = String(segment.index).padStart(Math.max(2, totalDigits), '0');
      const filename = `${baseName}_part${paddedIndex}.mp4`;
      const url = URL.createObjectURL(blob);

      const clip: SplitClipResult = {
        index: segment.index,
        filename,
        start: segment.start,
        end: segment.end,
        duration: segment.duration,
        size: blob.size,
        blob,
        url,
        lossless: isLossless,
        processingMs: Math.round(performance.now() - startedAt),
      };

      results.push(clip);
      await callbacks.onClipReady?.(clip);
    } finally {
      input.dispose();
    }
  }

  return results;
}
