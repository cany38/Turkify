import { forwardRef, type CSSProperties, type ImgHTMLAttributes } from "react";

type DesktopImageProps = ImgHTMLAttributes<HTMLImageElement> & {
  fill?: boolean;
  priority?: boolean;
};

const DesktopImage = forwardRef<HTMLImageElement, DesktopImageProps>(
  function DesktopImage({ fill, priority, style, ...props }, ref) {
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

    return <img ref={ref} {...props} style={fillStyle} loading={priority ? "eager" : props.loading} />;
  },
);

export default DesktopImage;
