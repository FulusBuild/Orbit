"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "../../lib/auth-client";

export default function ResetPasswordPage() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    setToken(new URLSearchParams(window.location.search).get("token") ?? "");
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token) {
      setMessage("This reset link is missing or invalid. Request a new one.");
      return;
    }
    setBusy(true);
    setMessage("");
    const result = await authClient.resetPassword({ newPassword: password, token });
    setBusy(false);
    if (result.error) {
      setMessage(result.error.message ?? "This reset link could not be used. Request a new one.");
      return;
    }
    router.replace("/login");
  }

  return (
    <main className="auth-screen">
      <a className="brand auth-brand" href="/"><span className="brand-mark">O</span>ORBIT</a>
      <section className="auth-card">
        <p className="eyebrow">ACCOUNT RECOVERY</p>
        <h1>Choose a new password.</h1>
        <p className="auth-description">Use at least 12 characters. Your other active sessions will be signed out.</p>
        <form className="auth-form" onSubmit={submit}>
          <label>New password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={12} maxLength={128} required autoComplete="new-password"/></label>
          {message && <p className="form-message error" role="alert">{message}</p>}
          <button className="primary-button auth-submit" disabled={busy || !token}>{busy ? "Updating..." : "Update password"}</button>
        </form>
        <div className="auth-links"><Link href="/login">Back to sign in</Link></div>
      </section>
      <p className="auth-footnote"><Link href="/">Back to ORBIT</Link><span>Your digital life. Your context. Your control.</span></p>
    </main>
  );
}
