export const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const MAX_RAW_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_COMPRESSED_WEBP_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION_PX = 2048;

export interface CompressedWebpImage {
  bytesBase64: string;
  mimeType: "image/webp";
  width: number;
  height: number;
  sizeBytes: number;
  previewUrl: string;
}

export function validateImageFileForCompression(
  file: Pick<File, "type" | "size" | "name">,
): void {
  const normalizedType = file.type.trim().toLowerCase();
  const normalizedName = file.name.trim().toLowerCase();
  if (normalizedType === "image/svg+xml" || normalizedName.endsWith(".svg")) {
    throw new Error("보안상 SVG 이미지는 전송할 수 없습니다. PNG/JPG/WebP/GIF 이미지를 사용해 주세요.");
  }
  if (!ALLOWED_IMAGE_MIME_TYPES.has(normalizedType)) {
    throw new Error("PNG, JPEG, WebP, GIF 이미지만 전송할 수 있습니다.");
  }
  if (file.size <= 0 || file.size > MAX_RAW_IMAGE_BYTES) {
    throw new Error("20MB 이하의 이미지 파일만 첨부할 수 있습니다.");
  }
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxDimension = MAX_IMAGE_DIMENSION_PX,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const longest = Math.max(safeW, safeH);
  if (longest <= maxDimension) {
    return { width: safeW, height: safeH };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function loadBitmapFromFile(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width || 1,
        height: img.naturalHeight || img.height || 1,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("이미지를 디코딩할 수 없습니다."));
    };
    img.src = objectUrl;
  });
}

function canvasToWebpBlob(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("WebP 변환에 실패했습니다."));
          return;
        }
        resolve(blob);
      },
      "image/webp",
      quality,
    );
  });
}

export async function compressImageToWebp(
  file: File,
  quality = 0.9,
): Promise<CompressedWebpImage> {
  validateImageFileForCompression(file);
  const loaded = await loadBitmapFromFile(file);
  try {
    const { width, height } = computeScaledDimensions(
      loaded.width,
      loaded.height,
    );
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("브라우저 캔버스 컨텍스트를 초기화할 수 없습니다.");
    }
    ctx.drawImage(loaded.source, 0, 0, width, height);

    let blob = await canvasToWebpBlob(canvas, quality);
    if (blob.size > MAX_COMPRESSED_WEBP_BYTES) {
      blob = await canvasToWebpBlob(canvas, 0.8);
    }
    if (blob.size > MAX_COMPRESSED_WEBP_BYTES) {
      throw new Error("압축 후에도 이미지 크기가 5MB를 초과합니다.");
    }

    const buffer = await blob.arrayBuffer();
    const bytesBase64 = arrayBufferToBase64(buffer);
    return {
      bytesBase64,
      mimeType: "image/webp",
      width,
      height,
      sizeBytes: blob.size,
      previewUrl: `data:image/webp;base64,${bytesBase64}`,
    };
  } finally {
    loaded.cleanup();
  }
}
