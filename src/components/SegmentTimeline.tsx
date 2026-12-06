import React from 'react';
import { formatTimecode } from '../lib/deviceSave';
import type { PlannedSegment } from '../lib/videoSplitter';

interface SegmentTimelineProps {
  duration: number;
  segments: PlannedSegment[];
  activeClipIndex: number | null;
  completedIndices: Set<number>;
}

export const SegmentTimeline: React.FC<SegmentTimelineProps> = ({
  duration,
  segments,
  activeClipIndex,
  completedIndices,
}) => {
  if (segments.length === 0 || duration <= 0) {
    return null;
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between text-xs text-slate-500">
        <span>Timeline split</span>
        <span className="font-mono tabular-nums text-slate-700">
          {segments.length} {segments.length === 1 ? 'clip' : 'clips'} · {formatTimecode(duration)} total
        </span>
      </div>

      <div
        className="flex h-10 w-full gap-1 overflow-hidden rounded-xl bg-slate-100 p-1"
        role="list"
        aria-label="Planned video segments"
      >
        {segments.map((segment) => {
          const widthPercent = Math.max(4, (segment.duration / duration) * 100);
          const isCompleted = completedIndices.has(segment.index);
          const isActive = activeClipIndex === segment.index;

          let barClass = 'bg-white text-slate-700 border border-slate-200/80';
          if (isCompleted) {
            barClass = 'bg-blue-600 text-white border border-blue-600';
          } else if (isActive) {
            barClass = 'bg-slate-900 text-white border border-slate-900';
          }

          return (
            <div
              key={segment.index}
              role="listitem"
              style={{ width: `${widthPercent}%` }}
              title={`Part ${segment.index}: ${formatTimecode(segment.start)} – ${formatTimecode(segment.end)}`}
              className={`flex items-center justify-center rounded-lg px-1.5 text-[11px] font-mono tabular-nums font-medium transition-colors duration-150 ${barClass}`}
            >
              <span className="truncate">
                {segments.length <= 6 ? `${Math.round(segment.duration)}s` : `${segment.index}`}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
