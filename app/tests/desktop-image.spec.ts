import { expect, test } from "@playwright/test";
import type { ReactElement } from "react";

import DesktopImage from "../src/desktop/next-image";

type RenderableImage = {
  render: (props: Record<string, unknown>, ref: null) => ReactElement;
};

function renderImage(props: Record<string, unknown>): Record<string, unknown> {
  const element = (DesktopImage as unknown as RenderableImage).render(props, null);
  expect(element.type).toBe("img");
  return element.props as Record<string, unknown>;
}

test("desktop image filters Next-only props and defaults to lazy loading", () => {
  const props = renderImage({
    src: "/cover.png",
    alt: "cover",
    width: 48,
    height: 48,
    unoptimized: true,
    loader: () => "/ignored.png",
    quality: 80,
    placeholder: "blur",
    blurDataURL: "data:image/png;base64,xx",
    onLoadingComplete: () => undefined,
  });

  expect(props.loading).toBe("lazy");
  for (const key of [
    "unoptimized",
    "loader",
    "quality",
    "placeholder",
    "blurDataURL",
    "onLoadingComplete",
  ]) {
    expect(props).not.toHaveProperty(key);
  }
});

test("desktop image keeps explicit loading and lets priority force eager", () => {
  expect(renderImage({ src: "/a.png", loading: "eager" }).loading).toBe("eager");
  expect(renderImage({ src: "/a.png", loading: "lazy" }).loading).toBe("lazy");
  expect(renderImage({ src: "/a.png", priority: true }).loading).toBe("eager");
  expect(
    renderImage({ src: "/a.png", priority: true, loading: "lazy" }).loading,
  ).toBe("eager");
});

test("desktop image fill keeps the shim positioning styles", () => {
  const props = renderImage({
    src: "/a.png",
    alt: "",
    fill: true,
    style: { objectFit: "contain" },
  });

  expect(props.style).toMatchObject({
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    objectFit: "contain",
  });
});