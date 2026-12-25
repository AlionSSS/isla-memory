export const dimensions = 1024;

export function vector(id, out, magnitude) {
  let bits = id ^ 0x9e3779b9;
  for (let i = 0; i < out.length; i++) {
    if (i % 32 === 0) {
      bits ^= bits << 13;
      bits ^= bits >>> 17;
      bits ^= bits << 5;
    }
    out[i] = ((bits >>> (i % 32)) & 1) ? magnitude : -magnitude;
  }
  return out;
}
