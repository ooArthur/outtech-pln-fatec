import React, { useState, useRef, useMemo, useEffect } from 'react';
import { ImageOff } from 'lucide-react';
import { Skeleton } from '@librechat/client';
import { apiBaseUrl } from 'librechat-data-provider';
import type { RefreshableFile } from '~/hooks/Files/useFreshFileUrl';
import useFreshFileUrl from '~/hooks/Files/useFreshFileUrl';
import { cn, toAbsoluteFilePath } from '~/utils';
import DialogImage from './DialogImage';
import { useLocalize } from '~/hooks';

/** Max display height for chat images (Tailwind JIT class) */
export const IMAGE_MAX_H = 'max-h-[45vh]' as const;
/** Matches the `max-w-lg` Tailwind class on the wrapper button (32rem = 512px at 16px base) */
const IMAGE_MAX_W_PX = 512;

/** Caches image dimensions by src so remounts can reserve space */
const dimensionCache = new Map<string, { width: number; height: number }>();
/** Tracks URLs that have been fully painted — skip skeleton on remount */
const paintedUrls = new Set<string>();

/** Test-only: resets module-level caches */
export function _resetImageCaches(): void {
  dimensionCache.clear();
  paintedUrls.clear();
}

function computeHeightStyle(w: number, h: number): React.CSSProperties {
  return { height: `min(45vh, ${(h / w) * 100}vw, ${(h / w) * IMAGE_MAX_W_PX}px)` };
}

const Image = ({
  imagePath,
  altText,
  className,
  alignRight = false,
  args,
  width,
  height,
  file,
}: {
  imagePath: string;
  altText: string;
  className?: string;
  alignRight?: boolean;
  args?: {
    prompt?: string;
    quality?: 'low' | 'medium' | 'high';
    size?: string;
    style?: string;
    [key: string]: unknown;
  };
  width?: number;
  height?: number;
  /**
   * Identity of the stored file behind `imagePath`. When present, an expired
   * signed URL (S3/CloudFront) is re-issued by the server instead of leaving
   * the image blank.
   */
  file?: RefreshableFile | null;
}) => {
  const localize = useLocalize();
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  /** Root-relative server paths (`/images/...` static, `/api/...` downloads and
   *  share routes) are resolved against the API base so they load under a
   *  subpath deployment. */
  const absoluteImageUrl = useMemo(() => toAbsoluteFilePath(imagePath, apiBaseUrl()), [imagePath]);

  const { src, onError, unavailable, getFreshUrl } = useFreshFileUrl(absoluteImageUrl, file);
  const displayUrl = src ?? '';

  const downloadImage = async () => {
    /* Resolved at click time: the rendered URL may have expired while the dialog
     * was open. */
    const target = (await getFreshUrl()) || displayUrl;
    try {
      const response = await fetch(target);
      if (!response.ok) {
        throw new Error(`Failed to fetch image: ${response.status}`);
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);

      const link = document.createElement('a');
      link.href = url;
      link.download = altText || 'image.png';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      window.URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Download failed:', error);
      const link = document.createElement('a');
      link.href = target;
      link.download = altText || 'image.png';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  useEffect(() => {
    if (width && height && absoluteImageUrl) {
      dimensionCache.set(absoluteImageUrl, { width, height });
    }
  }, [absoluteImageUrl, width, height]);

  const dims = width && height ? { width, height } : dimensionCache.get(absoluteImageUrl);
  const hasDimensions = !!(dims?.width && dims?.height);
  const heightStyle = hasDimensions ? computeHeightStyle(dims.width, dims.height) : undefined;
  const showSkeleton = hasDimensions && !(src != null && paintedUrls.has(src));

  if (unavailable) {
    const unavailableLabel = localize('com_ui_image_unavailable');
    return (
      <div
        role="img"
        aria-label={altText ? `${unavailableLabel}: ${altText}` : unavailableLabel}
        title={altText || undefined}
        className={cn(
          'mt-1 flex w-full max-w-lg items-center justify-center gap-2 rounded-lg border border-border-light bg-surface-secondary px-4 py-6 text-sm text-text-secondary',
          alignRight && 'ml-auto',
          className,
        )}
        style={heightStyle}
      >
        <ImageOff className="size-5 shrink-0" aria-hidden="true" />
        <span>{unavailableLabel}</span>
      </div>
    );
  }

  return (
    <div className={alignRight ? 'ml-auto' : undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`View ${altText} in dialog`}
        aria-haspopup="dialog"
        aria-busy={src == null}
        disabled={src == null}
        onClick={() => setIsOpen(true)}
        className={cn(
          'relative mt-1 w-full max-w-lg cursor-pointer overflow-hidden rounded-lg border border-border-light text-text-secondary-alt shadow-md transition-shadow',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-text-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-primary',
          className,
        )}
        style={heightStyle}
      >
        {showSkeleton && <Skeleton className="absolute inset-0" aria-hidden="true" />}
        {src != null && (
          <img
            alt={altText}
            src={src}
            onLoad={() => paintedUrls.add(src)}
            onError={onError}
            className={cn(
              'relative block text-transparent',
              hasDimensions
                ? 'size-full object-contain'
                : cn('h-auto w-auto max-w-full', IMAGE_MAX_H),
            )}
          />
        )}
      </button>
      <DialogImage
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        src={displayUrl}
        downloadImage={downloadImage}
        args={args}
        triggerRef={triggerRef}
      />
    </div>
  );
};

export default Image;
