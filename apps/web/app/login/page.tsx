"use client";

import Link from "next/link";
import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "../../lib/auth-client";
import { userFacingError } from "../../lib/error-message";
import { useOnlineStatus } from "../../lib/use-online-status";

type Mode = "signin" | "signup" | "forgot";

export default function LoginPage() {
  const router = useRouter();
  const isOnline = useOnlineStatus();
  const [mode, setMode] = useState<Mode>("signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [isError, setIsError] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    setIsError(false);

    try {
      if (mode === "forgot") {
        const result = await authClient.requestPasswordReset({
          email,
          redirectTo: `${window.location.origin}/reset-password`,
        });
        if (result.error) throw new Error(result.error.message ?? "We couldn't start password recovery.");
        setMessage("If an account uses that email, ORBIT will attempt to send a password-reset link.");
      } else if (mode === "signup") {
        const result = await authClient.signUp.email({
          name,
          email,
          password,
          callbackURL: window.location.origin,
        });
        if (result.error) throw new Error(result.error.message ?? "We couldn't create your account.");
        setMessage("Your account has been created. Check your email for a verification link before signing in.");
        setMode("signin");
      } else {
        const result = await authClient.signIn.email({
          email,
          password,
          callbackURL: window.location.origin,
        });
        if (result.error) throw new Error(result.error.message ?? "We couldn't sign you in.");
        router.replace("/");
        router.refresh();
      }
    } catch (error) {
      setIsError(true);
      setMessage(userFacingError(error, "Something went wrong. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  const heading = mode === "signup" ? "Create your space." : mode === "forgot" ? "Reset your password." : "Welcome back.";
  const description = mode === "signup"
    ? "Start keeping the information that matters to you."
    : mode === "forgot"
      ? "ORBIT will attempt delivery if an account matches that email."
      : "Sign in to return to your information.";

  return (
    <main className="auth-screen">
      <a className="brand auth-brand" href="/"><span className="brand-mark">O</span>ORBIT</a>
      {isOnline === false && <p className="offline-banner auth-offline-banner" role="status">Your device reports that it is offline. Sign-in, account creation and password recovery need an internet connection.</p>}
      <section className="auth-card">
        <p className="eyebrow">YOUR DIGITAL LIFE, IN YOUR CONTROL</p>
        <h1>{heading}</h1>
        <p className="auth-description">{description}</p>
        <form onSubmit={submit} className="auth-form">
          {mode === "signup" && <label>Your name<input autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} required maxLength={80}/></label>}
          <label>Email address<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required/></label>
          {mode !== "forgot" && <label>Password<input type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} required minLength={mode === "signup" ? 12 : 1} maxLength={128}/>{mode === "signup" && <small>Use at least 12 characters.</small>}</label>}
          {message && <p className={isError ? "form-message error" : "form-message"} role={isError ? "alert" : "status"}>{message}</p>}
          <button className="primary-button auth-submit" disabled={busy}>{busy ? "Please wait..." : mode === "signup" ? "Create account" : mode === "forgot" ? "Send reset link" : "Sign in"}</button>
        </form>
        <div className="auth-links">
          {mode === "signin" && <button onClick={() => { setMode("forgot"); setMessage(""); }}>Forgot password?</button>}
          {mode === "forgot" && <button onClick={() => { setMode("signin"); setMessage(""); }}>Back to sign in</button>}
          {mode !== "signup" && mode !== "forgot" && <p>New to ORBIT? <button onClick={() => { setMode("signup"); setMessage(""); }}>Create an account</button></p>}
          {mode === "signup" && <p>Already have an account? <button onClick={() => { setMode("signin"); setMessage(""); }}>Sign in</button></p>}
        </div>
      </section>
      <p className="auth-footnote"><Link href="/">Back to ORBIT</Link><span>Your digital life. Your context. Your control.</span></p>
    </main>
  );
}
