const emailDeliveryPaths = [
  "/api/auth/sign-up/email",
  "/api/auth/send-verification-email",
  "/api/auth/request-password-reset",
  "/api/auth/change-email",
] as const;

export function isAuthEmailDeliveryAction(pathname: string): boolean {
  const normalizedPath = pathname.replace(/\/+$/u, "");
  return emailDeliveryPaths.some((path) =>
    normalizedPath === path || normalizedPath.endsWith(path),
  );
}
