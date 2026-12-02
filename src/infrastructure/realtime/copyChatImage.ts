import { isTauri } from "@tauri-apps/api/core";
import { Image } from "@tauri-apps/api/image";
import { writeImage } from "@tauri-apps/plugin-clipboard-manager";

export async function copyChatImage(image: HTMLImageElement): Promise<void> {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || !canvas.width || !canvas.height) throw new Error("Image not ready");
  ctx.drawImage(image, 0, 0);

  if (isTauri()) {
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const nativeImage = await Image.new(new Uint8Array(pixels), canvas.width, canvas.height);
    try {
      await writeImage(nativeImage);
    } finally {
      await nativeImage.close().catch(() => undefined);
    }
    return;
  }

  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
    throw new Error("Image clipboard not available");
  }
  const png = new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG conversion failed")), "image/png");
  });
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
