// Released Windows desktop hosts covered by this CEP manifest.
export function supportedPhotoshop(major) {
  return Number.isInteger(major) && major >= 20 && major < 29;
}
