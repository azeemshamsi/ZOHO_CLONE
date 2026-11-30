// Read a file for upload. Photos and screenshots over ~700 KB are shrunk in the browser first (longest side
// 2000 px, JPEG) — phone photos drop from 4–8 MB to ~300–600 KB, so uploads are quick and the database stays small.
// Other files (PDF, Excel…) go as they are.
const toDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("Couldn't read the file"));
    r.readAsDataURL(blob);
  });

export async function readForUpload(file, { maxSide = 2000, quality = 0.82, minBytes = 700 * 1024 } = {}) {
  const type = file.type || "";
  if (!/^image\/(jpeg|png|webp)$/.test(type) || file.size < minBytes) return { data: await toDataUrl(file), type: type || "application/octet-stream", name: file.name, size: file.size };
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // transparent PNG areas become white, not black
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", quality));
    if (!blob || blob.size >= file.size) return { data: await toDataUrl(file), type, name: file.name, size: file.size };
    return { data: await toDataUrl(blob), type: "image/jpeg", name: file.name.replace(/\.(png|webp|jpe?g)$/i, "") + ".jpg", size: blob.size };
  } catch {
    return { data: await toDataUrl(file), type, name: file.name, size: file.size };
  }
}
