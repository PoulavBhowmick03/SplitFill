"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

const links = [
  { href: "/market", label: "Market" },
  { href: "/agents", label: "Agents" },
  { href: "/claim", label: "Claim" },
  { href: "/publish", label: "Publish" },
  { href: "/pool", label: "Pool" },
  { href: "/docs", label: "Docs" },
];

export function SiteHeader() {
  const pathname = usePathname().replace(/\/$/, "") || "/";
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  useEffect(() => {
    setTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark");
  }, []);

  function toggle() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("splitfill-theme", next);
    } catch {
      // Private mode: the choice just lasts for this visit.
    }
  }

  return (
    <header className="site-header">
      <div className="wrap site-nav">
        <Link className="logo" href="/">
          <span className="logo-mark" aria-hidden="true">
            ≋
          </span>
          SplitFill
        </Link>
        <nav className="site-links" aria-label="Main">
          {links.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              aria-current={pathname === link.href ? "page" : undefined}
            >
              {link.label}
            </Link>
          ))}
        </nav>
        <div className="site-actions">
          <span className="pill net">
            <span className="dot" aria-hidden="true" />
            Testnet
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={toggle}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
          >
            <span aria-hidden="true">{theme === "dark" ? "☀" : "☾"}</span>
          </button>
          <Link className="btn btn-primary" href="/market">
            Launch app
          </Link>
        </div>
      </div>
    </header>
  );
}
