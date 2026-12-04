import type { Metadata } from "next";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { auth } from "../../auth";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

function adminAllowlist(): Set<string> {
  return new Set(
    (process.env.ADMIN_ALLOWED_EMAILS ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

export default async function AdminLayout({ children }: { children: ReactNode }) {
  if (process.env.ADMIN_UI_ENABLED !== "true") notFound();
  const session = await auth();
  const email = session?.user?.email?.toLowerCase();
  const allowlist = adminAllowlist();
  if (!email || allowlist.size === 0 || !allowlist.has(email)) notFound();
  return children;
}
