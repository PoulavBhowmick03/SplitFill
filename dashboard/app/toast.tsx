"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";

export type ToastLink = { label: string; href: string };
export type ToastInput = {
  title: string;
  body?: string;
  tone?: "success" | "error" | "info";
  links?: ToastLink[];
};
type Toast = ToastInput & { id: number };

const ToastContext = createContext<(toast: ToastInput) => void>(() => {});

/** Push a toast from any client component. Safe to call outside a provider. */
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((t) => t.id !== id));
  }, []);

  const push = useCallback(
    (input: ToastInput) => {
      const id = next.current++;
      setToasts((current) => [...current.slice(-3), { ...input, id }]);
      // Errors stay longer: the reader needs time to act on them.
      setTimeout(() => dismiss(id), input.tone === "error" ? 14_000 : 9_000);
    },
    [dismiss],
  );

  const value = useMemo(() => push, [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite" aria-relevant="additions">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast ${toast.tone ?? "info"}`}>
            <div className="toast-main">
              <strong>{toast.title}</strong>
              {toast.body && <p>{toast.body}</p>}
              {toast.links && (
                <p className="toast-links">
                  {toast.links.map((link) => (
                    <a key={link.href} href={link.href} target="_blank" rel="noreferrer">
                      {link.label} ↗
                    </a>
                  ))}
                </p>
              )}
            </div>
            <button type="button" className="toast-close" onClick={() => dismiss(toast.id)} aria-label="Dismiss">
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
