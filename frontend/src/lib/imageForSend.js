/**
 * Make an image sendable on WhatsApp / Messenger / Instagram: they take only JPG or PNG images up to 5 MB.
 * JPG / PNG under 5 MB go as they are. Anything else the browser can open (AVIF, WebP, GIF, BMP, HEIC on Safari…)
 * or any image over 5 MB is redrawn as a JPG, shrinking quality and then size until it fits.
 * Non-images are returned unchanged.
 */
export const MAX_IMAGE = 5 * 1024 * 1024;
const OK_TYPES = ["image/jpeg", "image/png"];

export const needsConvert = (f) => !!f && String(f.type || "").startsWith("image/") && (!OK_TYPES.includes(f.type) || f.size > MAX_IMAGE);

async function decode(file) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      /* fall back to <img> */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("decode"));
      img.src = url;
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

const toBlob = (canvas, q) => new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", q));

export async function imageForSend(file) {
  if (!needsConvert(file)) return file;
  let img;
  try {
    img = await decode(file);
  } catch {
    throw new Error("This image couldn't be opened here. Save it again as a JPG or PNG and attach that.");
  }
  const w0 = img.width || img.naturalWidth;
  const h0 = img.height || img.naturalHeight;
  if (!w0 || !h0) throw new Error("This image couldn't be read. Save it as JPG or PNG and attach it again.");
  let scale = Math.min(1, 3000 / Math.max(w0, h0));
  for (let round = 0; round < 6; round++) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // transparent areas become white, not black
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of [0.9, 0.8, 0.7]) {
      const blob = await toBlob(canvas, q);
      if (blob && blob.size <= MAX_IMAGE) {
        img.close?.();
        const name = `${String(file.name || "image").replace(/\.[^.]+$/, "") || "image"}.jpg`;
        return new File([blob], name, { type: "image/jpeg" });
      }
    }
    scale *= 0.75;
  }
  img.close?.();
  throw new Error("This image is too large to send even after shrinking it. Try a smaller image.");
}
