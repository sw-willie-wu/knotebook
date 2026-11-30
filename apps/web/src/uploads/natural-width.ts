/** `undefined` when the browser can't decode the file in time, or at all. */
export async function measureNaturalWidth(file: Blob, timeoutMs = 1000): Promise<number | undefined> {
  if (typeof createImageBitmap !== "function") return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decoded = createImageBitmap(file).then(
      (bitmap) => {
        const width = bitmap.width;
        // Also when the timeout already won: the decoded pixels stay in memory until closed.
        bitmap.close();
        return width > 0 ? width : undefined;
      },
      () => undefined,
    );
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    return await Promise.race([decoded, late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
