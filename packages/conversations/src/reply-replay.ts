const resultBytes = 64 * 1024;
const totalBytes = 256 * 1024;
const headBytes = 400;

const cut = (text: string, bytes: number) =>
  Buffer.from(text)
    .subarray(0, bytes)
    .toString('utf8')
    .replace(/\uFFFD+$/, '');

export function boundReplay(outputs: readonly (string | null)[]) {
  let left = totalBytes;
  return [...outputs]
    .reverse()
    .map(output => {
      if (output === null) return null;
      const size = Buffer.byteLength(output);
      const allowed = Math.max(headBytes, Math.min(resultBytes, left));
      left -= Math.min(size, allowed);
      return size <= allowed ? { text: output, cut: false } : { text: cut(output, allowed), cut: true };
    })
    .reverse();
}
