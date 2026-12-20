// Keep in sync with is_release_ref in the standalone bootstrap.
export function isReleaseRef(ref: string): boolean {
  return /^v?\d+(?:\.\d+)*(?:[.-][A-Za-z0-9]+)?$/.test(ref);
}
