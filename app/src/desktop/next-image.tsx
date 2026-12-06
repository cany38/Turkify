import { forwardRef, type CSSProperties, type ImgHTMLAttributes } from "react";

type NextOnlyImageProps = {
  unoptimized?: boolean;
  loader?: unknown;
  quality?: unknown;
  placeholder?: unknown;
  blurDataURL?: unknown;
  onLoadingComplete?: unknown;
};

type DesktopImageProps = ImgHTMLAttributes<HTMLImageElement> & NextOnlyImageProps & {
  fill?: boolean;
  priority?: boolean;
};

const DesktopImage = forwardRef<HTMLImageElement, DesktopImageProps>(
  function DesktopImage(
    {
      fill,
      priority,
      unoptimized: _unoptimized,
      loader: _loader,
      quality: _quality,
      placeholder: _placeholder,
      blurDataURL: _blurDataURL,
      onLoadingComplete: _onLoadingComplete,
      loading,
      style,
      ...props
    },
    ref,
  ) {
    const fillStyle: CSSProperties | undefined = fill
      ? {
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          objectFit: "cover",
          ...style,
        }
      : style;

    return (
      <img
        ref={ref}
        {...props}
        style={fillStyle}
        loading={priority ? "eager" : loading ?? "lazy"}
      />
    );
  },
);

export default DesktopImage;