"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "../../lib/auth-client";
import { userFacingError } from "../../lib/error-message";
import { useOnlineStatus } from "../../lib/use-online-status";

export default function ResetPasswordPage() {
  const router = useRouter();
  const isOnline = useOnlineStatus();
  const [token, setToken] = useState("");
  const [tokenReady, setTokenReady] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    setToken(new URLSearchParams(window.location.search).get("token") ?? "");
    setTokenReady(true);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token) {
      setMessage("This reset link is missing or invalid. Request a new one.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const result = await authClient.resetPassword({ newPassword: password, token });
      if (result.error) {
        throw new Error(result.error.message ?? "This reset link could not be used. Request a new one.");
      }
      router.replace("/login");
      router.refresh();
    } catch (error) {
      setMessage(userFacingError(error, "We couldn't update your password. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-screen">
      <a className="brand auth-brand" href="/"><span className="brand-mark">O</span>ORBIT</a>
      {isOnline === false && <p className="offline-banner auth-offline-banner" role="status">Your device reports that it is offline. Connect to the internet to update your password.</p>}
      <section className="auth-card">
        <p className="eyebrow">ACCOUNT RECOVERY</p>
        <h1>Choose a new password.</h1>
        <p className="auth-description">Use at least 12 characters. Your other active sessions will be signed out.</p>
        {!tokenReady ? (
          <p className="form-message" role="status">Checking your password-reset link...</p>
        ) : !token ? (
          <p className="form-message error" role="alert">This password-reset link is missing or invalid. <Link href="/login">Return to sign-in to request another link.</Link></p>
        ) : (
          <form className="auth-form" onSubmit={submit}>
            <label>New password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={12} maxLength={128} required autoComplete="new-password"/></label>
            {message && <p className="form-message error" role="alert">{userFacingError(new Error(message), message)}</p>}
            <button className="primary-button auth-submit" disabled={busy}>{busy ? "Updating..." : "Update password"}</button>
          </form>
        )}
        <div className="auth-links"><Link href="/login">Back to sign in</Link></div>
      </section>
      <p className="auth-footnote"><Link href="/">Back to ORBIT</Link><span>Your digital life. Your context. Your control.</span></p>
    </main>
  );
}
