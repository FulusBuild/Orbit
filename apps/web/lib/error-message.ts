export function userFacingError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  if (
    error instanceof TypeError ||
    /failed to fetch|networkerror|network request failed|load failed/iu.test(message)
  ) {
    return "We couldn't reach ORBIT. Check your internet connection and try again.";
  }
  return message.trim() ? message : fallback;
}
