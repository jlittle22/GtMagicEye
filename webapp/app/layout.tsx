import "./globals.css";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AuthProvider } from "../lib/AuthContext";
import { AuthButton } from "../components/AuthButton";

export const metadata: Metadata = {
  title: "GT Magic Eye",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AuthProvider>
          <header className="app-header">
            <span className="app-title">GT Magic Eye</span>
            <AuthButton />
          </header>
          {children}
          <footer style={{ textAlign: "center", padding: "24px 16px", fontSize: "12px" }}>
            <a href="/privacy" style={{ color: "#8bc948" }}>
              Privacy policy
            </a>
          </footer>
        </AuthProvider>
      </body>
    </html>
  );
}
