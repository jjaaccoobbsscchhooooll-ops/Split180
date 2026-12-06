import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Download,
  FolderOpen,
  Play,
  RotateCcw,
  Scissors,
  Share2,
  Upload,
  X,
} from 'lucide-react';
import { PWAInstallButton } from './components/PWAInstallButton';
import { SegmentTimeline } from './components/SegmentTimeline';
import {
  formatBytes,
  formatTimecode,
  pickGalleryFolder,
  saveClipToDevice,
  shareClipsWithDevice,
  supportsDirectoryPicker,
  supportsFileShare,
} from './lib/deviceSave';
import {
  cacheSourceFileLocally,
  clearCachedSourceFile,
  inspectVideoFile,
  recomputeSegments,
  splitVideoClips,
  type PlannedSegment,
  type SplitClipResult,
  type VideoInspection,
} from './lib/videoSplitter';

const CLIP_LIMIT_PRESETS = [
  { seconds: 180, label: '180s Max' },
  { seconds: 90, label: '90s' },
  { seconds: 60, label: '60s' },
] as const;

const PRESET_SECONDS = CLIP_LIMIT_PRESETS.map((p) => p.seconds);

type ProcessingPhase = 'idle' | 'inspecting' | 'splitting' | 'done';

export default function App() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [inspection, setInspection] = useState<VideoInspection | null>(null);
  const [segments, setSegments] = useState<PlannedSegment[]>([]);
  const [maxSeconds, setMaxSeconds] = useState<number>(180);

  const [phase, setPhase] = useState<ProcessingPhase>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [autoSave, setAutoSave] = useState(true);
  const [directoryHandle, setDirectoryHandle] = useState<FileSystemDirectoryHandle | null>(null);

  const [activeClipIndex, setActiveClipIndex] = useState<number | null>(null);
  const [activeClipProgress, setActiveClipProgress] = useState<number>(0);
  const [clips, setClips] = useState<SplitClipResult[]>([]);
  const [savedIndices, setSavedIndices] = useState<Set<number>>(new Set());
  const [previewClipIndex, setPreviewClipIndex] = useState<number | null>(null);

  const canPickDirectory = supportsDirectoryPicker();
  const canShareFiles = supportsFileShare();

  const latestSourceUrlRef = useRef<string | null>(null);
  const latestClipsRef = useRef<SplitClipResult[]>([]);

  latestSourceUrlRef.current = sourceUrl;
  latestClipsRef.current = clips;

  useEffect(() => {
    return () => {
      if (latestSourceUrlRef.current) URL.revokeObjectURL(latestSourceUrlRef.current);
      latestClipsRef.current.forEach((c) => URL.revokeObjectURL(c.url));
    };
  }, []);

  const cleanupResults = () => {
    clips.forEach((c) => URL.revokeObjectURL(c.url));
    setClips([]);
    setSavedIndices(new Set());
    setPreviewClipIndex(null);
    setActiveClipIndex(null);
    setActiveClipProgress(0);
  };

  const handleSelectFile = async (rawFile: File) => {
    abortControllerRef.current?.abort();
    cleanupResults();
    if (sourceUrl) {
      URL.revokeObjectURL(sourceUrl);
    }

    setErrorMessage(null);
    setSourceFile(rawFile);
    setPhase('inspecting');

    try {
      const localFile = await cacheSourceFileLocally(rawFile);
      setSourceFile(localFile);
      const nextUrl = URL.createObjectURL(localFile);
      setSourceUrl(nextUrl);

      const info = await inspectVideoFile(localFile, PRESET_SECONDS);
      setInspection(info);
      setSegments(info.segmentsByPreset[maxSeconds] ?? []);
      setPhase('idle');
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unable to read this video file on your device.';
      setErrorMessage(message);
      setInspection(null);
      setSegments([]);
      setPhase('idle');
    }
  };

  const handleFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      void handleSelectFile(file);
    }
    event.target.value = '';
  };

  const handlePresetChange = async (seconds: number) => {
    setMaxSeconds(seconds);
    if (!sourceFile || !inspection || phase === 'splitting') return;

    cleanupResults();
    setErrorMessage(null);

    const cached = inspection.segmentsByPreset[seconds];
    if (cached) {
      setSegments(cached);
      setPhase('idle');
      return;
    }

    setPhase('inspecting');
    try {
      const nextSegments = await recomputeSegments(sourceFile, inspection.duration, seconds);
      setSegments(nextSegments);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Try re-selecting the video.';
      setErrorMessage(`Could not recalculate split timestamps: ${detail}`);
    } finally {
      setPhase('idle');
    }
  };

  const handlePickFolder = async () => {
    try {
      const handle = await pickGalleryFolder();
      if (handle) {
        setDirectoryHandle(handle);
        setAutoSave(true);
      }
    } catch {
      setErrorMessage('Folder access was denied. Clips will save via browser downloads instead.');
    }
  };

  const handleStartSplit = async () => {
    if (!sourceFile || segments.length === 0 || phase === 'splitting') return;

    cleanupResults();
    setErrorMessage(null);
    setPhase('splitting');

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      await splitVideoClips(sourceFile, segments, {
        signal: controller.signal,
        onClipStart: (index) => {
          setActiveClipIndex(index);
          setActiveClipProgress(0);
        },
        onClipProgress: (index, progress) => {
          setActiveClipIndex(index);
          setActiveClipProgress(progress);
        },
        onClipReady: async (clip) => {
          setClips((prev) => [...prev, clip]);

          if (autoSave) {
            try {
              await saveClipToDevice(clip.blob, clip.filename, directoryHandle, clip.url);
              setSavedIndices((prev) => new Set(prev).add(clip.index));
              if (!directoryHandle) {
                await new Promise((resolve) => window.setTimeout(resolve, 450));
              }
            } catch {
              // Keep clip available in list for manual save/share
            }
          }
        },
      });

      setActiveClipIndex(null);
      setActiveClipProgress(0);
      setPhase('done');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        setPhase('idle');
        setActiveClipIndex(null);
        setActiveClipProgress(0);
        return;
      }
      const message =
        error instanceof Error ? error.message : 'An unexpected error occurred while splitting.';
      setErrorMessage(message);
      setPhase('idle');
      setActiveClipIndex(null);
    } finally {
      abortControllerRef.current = null;
    }
  };

  const handleCancelSplit = () => {
    abortControllerRef.current?.abort();
  };

  const handleSaveSingle = async (clip: SplitClipResult) => {
    try {
      await saveClipToDevice(clip.blob, clip.filename, directoryHandle, clip.url);
      setSavedIndices((prev) => new Set(prev).add(clip.index));
    } catch {
      setErrorMessage(`Could not save ${clip.filename}. Try using Share instead.`);
    }
  };

  const handleSaveAll = async () => {
    for (const clip of clips) {
      try {
        await saveClipToDevice(clip.blob, clip.filename, directoryHandle, clip.url);
        setSavedIndices((prev) => new Set(prev).add(clip.index));
        if (!directoryHandle) {
          await new Promise((resolve) => window.setTimeout(resolve, 450));
        }
      } catch {
        setErrorMessage('One or more clips could not be saved automatically.');
      }
    }
  };

  const handleShareAll = async () => {
    try {
      const shared = await shareClipsWithDevice(
        clips.map((c) => ({ blob: c.blob, filename: c.filename })),
      );
      if (!shared) {
        await handleSaveAll();
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setErrorMessage('Unable to open device share sheet.');
    }
  };

  const handleReset = () => {
    abortControllerRef.current?.abort();
    cleanupResults();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    void clearCachedSourceFile();
    setSourceFile(null);
    setSourceUrl(null);
    setInspection(null);
    setSegments([]);
    setErrorMessage(null);
    setPhase('idle');
  };

  const activePreviewClip =
    previewClipIndex !== null ? clips.find((c) => c.index === previewClipIndex) ?? null : null;
  const activeVideoSrc = activePreviewClip ? activePreviewClip.url : sourceUrl;

  const completedIndices = new Set(clips.map((c) => c.index));
  const alreadyShortEnough = Boolean(inspection && inspection.duration <= maxSeconds + 0.05);

  const renderPrimaryActionLabel = () => {
    if (phase === 'inspecting') return 'Reading video...';
    if (phase === 'splitting') {
      const pct = Math.round(activeClipProgress * 100);
      return `Splitting clip ${activeClipIndex ?? 1} of ${segments.length} (${pct}%)`;
    }
    if (phase === 'done') {
      return autoSave ? 'Split Again' : 'Save All Clips';
    }
    if (alreadyShortEnough) {
      return `Already under ${maxSeconds}s — Export 1 Clip`;
    }
    return `Split into ${segments.length} Clips`;
  };

  const handlePrimaryMobileAction = () => {
    if (phase === 'splitting') {
      handleCancelSplit();
      return;
    }
    if (phase === 'done') {
      if (autoSave) {
        void handleStartSplit();
      } else {
        void handleSaveAll();
      }
      return;
    }
    void handleStartSplit();
  };

  return (
    <div className="min-h-dvh bg-[#F5F7FA] text-slate-900 flex flex-col">
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*"
        onChange={handleFileInputChange}
        className="sr-only"
        aria-label="Choose video from device"
      />

      {/* Top App Bar (non-sticky so fixed mobile footprint stays under 10%) */}
      <header className="w-full border-b border-slate-200/80 bg-white/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-4 px-4 sm:px-6">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              if (sourceFile && phase !== 'splitting') handleReset();
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Split180
          </a>

          <div className="flex items-center gap-2 shrink-0">
            {sourceFile && phase !== 'splitting' && (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                Change Video
              </button>
            )}
            <PWAInstallButton />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6 sm:py-8 pb-28 lg:pb-12">
        {errorMessage && (
          <div
            role="alert"
            className="mb-5 flex items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
          >
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-red-700 hover:bg-red-100"
              aria-label="Dismiss error"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {!sourceFile ? (
          <div className="mx-auto max-w-2xl pt-2 sm:pt-8">
            <div className="mb-6 space-y-2 text-center sm:text-left">
              <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 text-balance">
                Split long videos under 180 seconds
              </h1>
              <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
                Select a video from your gallery to divide it into Instagram-ready clips. Lossless
                remuxing runs locally on your device with zero uploads.
              </p>
            </div>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) void handleSelectFile(dropped);
              }}
              className={`group flex min-h-[260px] w-full flex-col items-center justify-center rounded-3xl border-2 border-dashed p-8 text-center transition-colors duration-150 ${
                isDragging
                  ? 'border-blue-600 bg-blue-50/60'
                  : 'border-slate-300 bg-white hover:border-slate-400 hover:bg-slate-50/60'
              }`}
            >
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-900 text-white transition-transform duration-150 group-hover:scale-105">
                <Scissors className="h-6 w-6" aria-hidden="true" />
              </div>
              <span className="mt-4 font-display text-lg font-semibold text-slate-900">
                Choose video from gallery
              </span>
              <span className="mt-1.5 text-sm text-slate-500">
                MP4, MOV, MKV, or WebM · Processed directly on this device
              </span>
              <span className="mt-5 inline-flex min-h-[44px] items-center rounded-xl bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white">
                Select Video
              </span>
            </button>

            <div className="mt-8 grid grid-cols-1 gap-4 border-t border-slate-200/80 pt-6 sm:grid-cols-3">
              <div>
                <p className="text-sm font-semibold text-slate-900">Under 180s per clip</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">
                  A 6-minute recording splits cleanly into two 180-second parts.
                </p>
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-900">Lossless stream copy</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">
                  Cuts on keyframes without re-encoding so original quality stays intact.
                </p>
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-900">Instant local save</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">
                  No server upload or download wait. Saves straight to your device.
                </p>
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
            {/* Left Column: Preview, Controls & Timeline */}
            <section className="space-y-5 lg:col-span-7">
              <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white">
                <div className="relative bg-slate-950 aspect-video max-h-[380px] w-full flex items-center justify-center">
                  {activeVideoSrc && (
                    <video
                      key={activeVideoSrc}
                      src={activeVideoSrc}
                      controls
                      playsInline
                      preload="metadata"
                      className="h-full w-full object-contain"
                    />
                  )}
                </div>

                <div className="p-4 sm:p-5 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h1 className="truncate font-display text-base font-semibold text-slate-900">
                        {activePreviewClip ? activePreviewClip.filename : sourceFile.name}
                      </h1>
                      {inspection ? (
                        <p className="mt-1 text-xs font-mono tabular-nums text-slate-500">
                          {formatTimecode(
                            activePreviewClip ? activePreviewClip.duration : inspection.duration,
                          )}{' '}
                          · {inspection.width}×{inspection.height} ·{' '}
                          {(inspection.codec ?? 'video').toUpperCase()} ·{' '}
                          {formatBytes(
                            activePreviewClip ? activePreviewClip.size : inspection.fileSize,
                          )}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-slate-500">Preparing local video copy...</p>
                      )}
                    </div>

                    {activePreviewClip ? (
                      <button
                        type="button"
                        onClick={() => setPreviewClipIndex(null)}
                        className="min-h-[40px] shrink-0 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        Back to Original
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleReset}
                        disabled={phase === 'splitting'}
                        className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        Reset
                      </button>
                    )}
                  </div>

                  {/* Duration Limit & Save Preferences */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
                    <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
                      {CLIP_LIMIT_PRESETS.map((preset) => {
                        const active = maxSeconds === preset.seconds;
                        return (
                          <button
                            key={preset.seconds}
                            type="button"
                            disabled={phase === 'splitting'}
                            onClick={() => void handlePresetChange(preset.seconds)}
                            className={`min-h-[36px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                              active
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            } disabled:opacity-50`}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-3">
                      <label className="inline-flex min-h-[40px] cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 select-none">
                        <input
                          type="checkbox"
                          checked={autoSave}
                          onChange={(e) => setAutoSave(e.target.checked)}
                          disabled={phase === 'splitting'}
                          className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                        />
                        Auto-save clips
                      </label>

                      {canPickDirectory && (
                        <button
                          type="button"
                          onClick={() => void handlePickFolder()}
                          disabled={phase === 'splitting'}
                          className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                        >
                          <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                          {directoryHandle ? directoryHandle.name : 'Output Folder'}
                        </button>
                      )}
                    </div>
                  </div>

                  {inspection && (
                    <div className="border-t border-slate-100 pt-4">
                      <SegmentTimeline
                        duration={inspection.duration}
                        segments={segments}
                        activeClipIndex={activeClipIndex}
                        completedIndices={completedIndices}
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* Desktop Primary Action */}
              <div className="hidden lg:flex items-center gap-3">
                {phase === 'splitting' ? (
                  <button
                    type="button"
                    onClick={handleCancelSplit}
                    className="flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-2xl border border-slate-300 bg-white px-6 py-3 text-sm font-semibold text-slate-900 hover:bg-slate-50"
                  >
                    Cancel ({renderPrimaryActionLabel()})
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={phase === 'inspecting' || segments.length === 0}
                    onClick={() => void handleStartSplit()}
                    className="flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-2xl bg-blue-600 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-700 active:scale-[0.99] disabled:opacity-50"
                  >
                    <Scissors className="h-4 w-4" aria-hidden="true" />
                    {phase === 'done' ? 'Split Again' : renderPrimaryActionLabel()}
                  </button>
                )}

                {clips.length > 0 && phase === 'done' && (
                  <>
                    {canShareFiles && (
                      <button
                        type="button"
                        onClick={() => void handleShareAll()}
                        className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-2xl bg-slate-900 px-5 py-3 text-sm font-semibold text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
                      >
                        <Share2 className="h-4 w-4" aria-hidden="true" />
                        Share to Gallery
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleSaveAll()}
                      className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white px-5 py-3 text-sm font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      <Download className="h-4 w-4" aria-hidden="true" />
                      Save All
                    </button>
                  </>
                )}
              </div>
            </section>

            {/* Right Column: Planned & Completed Clips */}
            <aside className="rounded-3xl border border-slate-200/80 bg-white p-4 sm:p-5 lg:col-span-5">
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Output Clips
                </h2>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {clips.length}/{segments.length} ready
                </span>
              </div>

              {segments.length === 0 ? (
                <p className="py-10 text-center text-sm text-slate-500">
                  Analyzing video segments...
                </p>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {segments.map((segment) => {
                    const readyClip = clips.find((c) => c.index === segment.index);
                    const isActive = activeClipIndex === segment.index;
                    const isSaved = savedIndices.has(segment.index);
                    const isPreviewing = previewClipIndex === segment.index;

                    return (
                      <li
                        key={segment.index}
                        className="flex items-center justify-between gap-3 py-3.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-xs font-semibold tabular-nums text-slate-400">
                              {String(segment.index).padStart(2, '0')}
                            </span>
                            <span className="truncate text-sm font-semibold text-slate-900">
                              {readyClip ? readyClip.filename : `Part ${segment.index}`}
                            </span>
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-mono tabular-nums text-slate-500">
                            <span>
                              {formatTimecode(segment.start)}–{formatTimecode(segment.end)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{Math.round(segment.duration)}s</span>
                            {readyClip ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{formatBytes(readyClip.size)}</span>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans text-slate-700">
                                  {readyClip.lossless ? 'Lossless' : 'Transcoded'}
                                </span>
                              </>
                            ) : isActive ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans text-blue-600 font-medium">
                                  Processing {Math.round(activeClipProgress * 100)}%
                                </span>
                              </>
                            ) : (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans">
                                  {segment.keyframeAligned ? 'Lossless copy' : 'Auto trim'}
                                </span>
                              </>
                            )}
                          </div>
                        </div>

                        {readyClip && (
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewClipIndex(isPreviewing ? null : readyClip.index)
                              }
                              aria-label={isPreviewing ? 'Show original video' : `Preview ${readyClip.filename}`}
                              className={`flex h-11 w-11 items-center justify-center rounded-xl border transition-colors ${
                                isPreviewing
                                  ? 'border-blue-600 bg-blue-50 text-blue-600'
                                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <Play className="h-4 w-4" />
                            </button>

                            <button
                              type="button"
                              onClick={() => void handleSaveSingle(readyClip)}
                              aria-label={`Save ${readyClip.filename}`}
                              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap ${
                                isSaved
                                  ? 'border border-emerald-200 bg-emerald-50 text-emerald-700'
                                  : 'bg-slate-900 text-white hover:bg-slate-800'
                              }`}
                            >
                              {isSaved ? (
                                <>
                                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                  Saved
                                </>
                              ) : (
                                <>
                                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                                  Save
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {phase === 'done' && clips.length > 0 && (
                <div className="mt-4 flex flex-col gap-2 border-t border-slate-100 pt-4 lg:hidden">
                  {canShareFiles && (
                    <button
                      type="button"
                      onClick={() => void handleShareAll()}
                      className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white"
                    >
                      <Share2 className="h-4 w-4" aria-hidden="true" />
                      Share All to Gallery / Instagram
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleSaveAll()}
                    className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-semibold text-slate-800"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" />
                    Download All Clips
                  </button>
                </div>
              )}
            </aside>
          </div>
        )}
      </main>

      {/* Mobile Ergonomic Bottom Action Bar (hidden on desktop lg:) */}
      {sourceFile && (
        <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-slate-200/80 bg-white/90 px-4 pt-3 pb-safe backdrop-blur-md lg:hidden">
          <button
            type="button"
            disabled={phase === 'inspecting' || segments.length === 0}
            onClick={handlePrimaryMobileAction}
            className={`flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl px-5 py-3 text-sm font-semibold transition-colors active:scale-[0.99] disabled:opacity-50 ${
              phase === 'splitting'
                ? 'border border-slate-300 bg-white text-slate-900'
                : 'bg-blue-600 text-white hover:bg-blue-700'
            }`}
          >
            {phase !== 'splitting' && <Scissors className="h-4 w-4" aria-hidden="true" />}
            {phase === 'splitting' ? `Cancel · ${renderPrimaryActionLabel()}` : renderPrimaryActionLabel()}
          </button>
        </div>
      )}
    </div>
  );
}
