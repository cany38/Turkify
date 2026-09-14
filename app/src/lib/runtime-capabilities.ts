export type AppRuntime = "default" | "pwa";

export function canRuntimeDownload(
  runtime: AppRuntime,
  platformCanDownload: boolean,
): boolean {
  return runtime !== "pwa" && platformCanDownload;
}
