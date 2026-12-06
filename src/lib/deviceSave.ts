export function supportsDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

export function supportsFileShare(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
}

export async function pickGalleryFolder(): Promise<FileSystemDirectoryHandle | null> {
  if (!supportsDirectoryPicker()) {
    return null;
  }
  const picker = (window as unknown as {
    showDirectoryPicker: (options?: { mode?: 'read' | 'readwrite'; id?: string }) => Promise<FileSystemDirectoryHandle>;
  }).showDirectoryPicker;

  try {
    return await picker({ mode: 'readwrite', id: 'split180-output' });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return null;
    }
    throw error;
  }
}

export async function saveClipToDevice(
  blob: Blob,
  filename: string,
  directoryHandle?: FileSystemDirectoryHandle | null,
  existingObjectUrl?: string,
): Promise<'folder' | 'download'> {
  if (directoryHandle) {
    const fileHandle = await directoryHandle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return 'folder';
  }

  const url = existingObjectUrl ?? URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // Android Chrome DownloadManager reads blob: URLs asynchronously; revoking too early
  // causes a "Network error" download failure on mobile devices.
  if (!existingObjectUrl) {
    window.setTimeout(() => URL.revokeObjectURL(url), 180_000);
  }
  return 'download';
}

export async function shareClipsWithDevice(
  clips: Array<{ blob: Blob; filename: string }>,
): Promise<boolean> {
  if (!supportsFileShare() || clips.length === 0) {
    return false;
  }

  const files = clips.map((clip) => new File([clip.blob], clip.filename, { type: 'video/mp4' }));
  if (!navigator.canShare({ files })) {
    return false;
  }

  await navigator.share({
    files,
    title: clips.length === 1 ? clips[0].filename : `${clips.length} Split Clips`,
  });
  return true;
}

export function formatTimecode(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
