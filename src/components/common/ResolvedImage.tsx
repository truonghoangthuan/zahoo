import { useEffect, type ImgHTMLAttributes } from "react";
import { isPwaClient } from "../../lib/client";
import { useResolvedMediaUrl } from "../../lib/media-url";

export interface ResolvedImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  src: string | null | undefined;
  mediaKind?: "image" | "video" | "file";
  sizeBytes?: number;
  onResolveError?: () => void;
}

export function ResolvedImage({
  src,
  mediaKind = "image",
  sizeBytes,
  onResolveError,
  onError,
  ...rest
}: ResolvedImageProps) {
  const resolved = useResolvedMediaUrl(src, { kind: mediaKind, sizeBytes });

  useEffect(() => {
    if (isPwaClient && resolved.error) {
      onResolveError?.();
      if (onError) {
        onError({} as React.SyntheticEvent<HTMLImageElement, Event>);
      }
    }
    // Only fire when resolved.error transitions to true for this src.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolved.error, src]);

  if (!src) return null;

  if (!isPwaClient) {
    return <img src={src} onError={onError} {...rest} />;
  }

  if (resolved.error || resolved.loading || !resolved.src) {
    return null;
  }

  return <img src={resolved.src} onError={onError} {...rest} />;
}
