const emailDeliveryPaths = [
  "/api/auth/sign-up/email",
  "/api/auth/send-verification-email",
  "/api/auth/request-password-reset",
  "/api/auth/change-email",
] as const;

export type AuthEmailDeliveryOptions = {
  /**
   * The owner-operated profile may create its first account without SMTP.
   * The Better Auth database hook still requires a valid one-time setup token.
   */
  allowOwnerBootstrapSignup?: boolean;
};

export function isAuthEmailDeliveryAction(
  pathname: string,
  options: AuthEmailDeliveryOptions = {},
): boolean {
  const normalizedPath = pathname.replace(/\/+$/u, "");
  return emailDeliveryPaths.some((path) => {
    if (path === "/api/auth/sign-up/email" && options.allowOwnerBootstrapSignup) {
      return false;
    }
    return normalizedPath === path || normalizedPath.endsWith(path);
  });
}
