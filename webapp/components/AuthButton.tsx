"use client";

import { useState, type FormEvent } from "react";
import { useAuth } from "../lib/AuthContext";

export function AuthButton() {
  const { user, ready, login, logout } = useAuth();
  const [showForm, setShowForm] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  if (!ready) return null;

  if (user) {
    return (
      <div className="auth-widget">
        <span className="auth-username">{user.username}</span>
        <button type="button" className="auth-button" onClick={logout}>
          Log out
        </button>
      </div>
    );
  }

  if (!showForm) {
    return (
      <button type="button" className="auth-button" onClick={() => setShowForm(true)}>
        Log in
      </button>
    );
  }

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError("");
    setPending(true);
    try {
      await login(username, password);
      // AuthButton logs in inline without navigating, so notify the browser's
      // Credential Management API when available alongside unmounting the form.
      const PasswordCredentialCtor = (
        window as unknown as {
          PasswordCredential?: new (data: { id: string; password: string }) => Credential;
        }
      ).PasswordCredential;
      if (PasswordCredentialCtor && navigator.credentials?.store) {
        navigator.credentials
          .store(new PasswordCredentialCtor({ id: username, password }))
          .catch(() => {});
      }
      setShowForm(false);
      setUsername("");
      setPassword("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="auth-widget auth-form" method="post" action="/login" onSubmit={handleSubmit}>
      <input
        id="gt-header-username"
        name="username"
        type="text"
        placeholder="Username"
        aria-label="Username"
        autoComplete="username"
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        required
      />
      <input
        id="gt-header-password"
        name="password"
        type="password"
        placeholder="Password"
        aria-label="Password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        required
      />
      <button type="submit" className="auth-button" disabled={pending}>
        {pending ? "..." : "Log in"}
      </button>
      <button type="button" className="auth-cancel" onClick={() => setShowForm(false)}>
        Cancel
      </button>
      {error && <div className="auth-error">{error}</div>}
    </form>
  );
}
