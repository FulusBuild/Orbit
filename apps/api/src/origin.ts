export function isTrustedOrigin(
  candidateOrigin: string | undefined,
  trustedOrigin: string,
): boolean {
  if (!candidateOrigin) return false;

  try {
    return new URL(candidateOrigin).origin === new URL(trustedOrigin).origin;
  } catch {
    return false;
  }
}
