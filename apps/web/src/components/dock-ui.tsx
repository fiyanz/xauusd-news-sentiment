"use client";

import React, { useEffect, useRef, useState } from "react";
import { HelpCircle } from "lucide-react";

/**
 * dock-ui.tsx — primitif UI minimalis dan konsisten untuk panel analisis.
 * Mengutamakan keterbacaan sentence-case, angka tabular, pemisah tipis,
 * serta penjelasan kontekstual via InfoHint agar istilah teknis mudah dipahami.
 */

export type Tone = "blue" | "red" | "yellow" | "muted" | "text";

export const toneText: Record<Tone, string> = {
  blue: "text-ex-blue",
  red: "text-ex-red",
  yellow: "text-ex-yellow",
  muted: "text-ex-muted",
  text: "text-ex-text",
};

export const toneBadge: Record<Tone, string> = {
  blue: "bg-ex-blue/10 text-ex-blue",
  red: "bg-ex-red/10 text-ex-red",
  yellow: "bg-ex-yellow/10 text-ex-yellow",
  muted: "bg-white/[0.05] text-ex-muted",
  text: "bg-white/[0.06] text-ex-text",
};

/** Label seksi natural (sentence-case, tanpa all-caps tracking berlebihan). */
export function MicroLabel({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span className={`text-xs font-medium text-ex-muted ${className}`}>
      {children}
    </span>
  );
}

/** Pill status lembut tanpa border kaku. */
export function Badge({
  tone = "muted",
  title,
  children,
  className = "",
}: {
  tone?: Tone;
  title?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${toneBadge[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

/** Toolbar tab seragam: tinggi minimal 40px, pemisah tipis, judul jelas. */
export function TabToolbar({
  title,
  meta,
  actions,
}: {
  title: string;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="min-h-10 shrink-0 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 sm:px-5 py-2 border-b border-ex-border bg-ex-surface/60">
      <div className="flex flex-wrap items-center gap-3 min-w-0">
        <span className="text-xs font-semibold text-ex-text whitespace-nowrap">
          {title}
        </span>
        {meta ? <div className="flex flex-wrap items-center gap-2 min-w-0">{meta}</div> : null}
      </div>
      {actions ? (
        <div className="flex items-center gap-2 shrink-0">{actions}</div>
      ) : null}
    </div>
  );
}

/** Body tab dengan ruang napas yang nyaman. */
export function DockBody({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return <div className={`p-3 sm:p-5 ${className}`}>{children}</div>;
}

/** Ikon `?` interaktif (hover / klik) untuk menjelaskan arti istilah atau cara baca angka. */
export function InfoHint({
  title,
  text,
  align = "left",
}: {
  title?: string;
  text: string;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <span ref={wrapRef} className="relative inline-flex items-center align-middle">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        title={text}
        aria-label={title ? `Penjelasan ${title}` : "Penjelasan metrik"}
        aria-expanded={open}
        className="inline-flex items-center justify-center text-ex-muted/80 hover:text-ex-blue focus:outline-none focus:text-ex-blue transition-colors rounded-full"
      >
        <HelpCircle className="w-3.5 h-3.5" />
      </button>
      {open && (
        <span
          role="dialog"
          onClick={(e) => e.stopPropagation()}
          className={`absolute top-full mt-1.5 z-50 w-64 sm:w-72 max-w-[calc(100vw-2rem)] rounded-md border border-ex-border bg-[#0F141C] p-2.5 text-[11px] font-normal leading-relaxed text-ex-text shadow-2xl shadow-black/80 whitespace-normal ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          {title ? <span className="block font-semibold text-ex-blue mb-0.5">{title}</span> : null}
          <span className="block text-ex-muted">{text}</span>
        </span>
      )}
    </span>
  );
}

/** Seksi dengan pemisah garis tipis, subtitle opsional, tanpa kotak kartu bertumpuk. */
export function Section({
  label,
  subtitle,
  hint,
  aside,
  first = false,
  children,
  className = "",
}: {
  label?: string;
  subtitle?: React.ReactNode;
  hint?: string;
  aside?: React.ReactNode;
  first?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`${first ? "" : "border-t border-ex-border mt-4 pt-4"} ${className}`}
    >
      {label ? (
        <div className="mb-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-ex-text inline-flex items-center gap-1.5">
              <span>{label}</span>
              {hint ? <InfoHint title={label} text={hint} /> : null}
            </h3>
            {aside ? <div className="flex items-center gap-2">{aside}</div> : null}
          </div>
          {subtitle ? (
            <p className="text-[11px] text-ex-muted leading-snug mt-0.5">{subtitle}</p>
          ) : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Baris label-nilai rapi dengan angka tabular. */
export function DataRow({
  label,
  tone = "text",
  bold = false,
  children,
}: {
  label: React.ReactNode;
  tone?: Tone;
  bold?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5 text-xs border-b border-ex-border/40 last:border-b-0">
      <span className="text-ex-muted shrink-0">{label}</span>
      <span
        className={`tabular-nums text-right min-w-0 break-words ${toneText[tone]} ${
          bold ? "font-semibold" : "font-normal"
        }`}
      >
        {children}
      </span>
    </div>
  );
}

/** Display metrik utama yang tenang dan jelas hierarkinya. */
export function Stat({
  label,
  value,
  tone = "text",
  sub,
  size = "xl",
}: {
  label: string;
  value: React.ReactNode;
  tone?: Tone;
  sub?: React.ReactNode;
  size?: "lg" | "xl" | "2xl" | "3xl";
}) {
  const sizeClass = {
    lg: "text-lg",
    xl: "text-xl",
    "2xl": "text-2xl",
    "3xl": "text-3xl",
  }[size];
  return (
    <div className="min-w-0">
      <div className="text-xs text-ex-muted">{label}</div>
      <div
        className={`${sizeClass} font-semibold tracking-tight tabular-nums leading-tight mt-1 ${toneText[tone]}`}
      >
        {value}
      </div>
      {sub ? (
        <div className="text-xs text-ex-muted mt-1.5 leading-snug tabular-nums">
          {sub}
        </div>
      ) : null}
    </div>
  );
}

/** Pesan kosong atau fallback jujur. */
export function EmptyNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs text-ex-muted leading-relaxed">{children}</p>
  );
}

/** Catatan kaki ringkas untuk disclaimer atau metodologi. */
export function Footnote({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-[11px] text-ex-muted/85 leading-relaxed mt-2.5">
      {children}
    </p>
  );
}

/** Tombol aksi bersih dengan sudut halus. */
export function ActionButton({
  onClick,
  disabled = false,
  title,
  variant = "ghost",
  children,
}: {
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  variant?: "ghost" | "primary";
  children: React.ReactNode;
}) {
  const base =
    "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed";
  const styles =
    variant === "primary"
      ? "bg-ex-blue text-white hover:bg-blue-500"
      : "bg-ex-panel text-ex-text border border-ex-border hover:bg-[#222A3A]";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`${base} ${styles}`}
    >
      {children}
    </button>
  );
}

/** Tag sumber data ringkas. */
export function ProvenanceTag({
  source,
  isSimulated,
}: {
  source?: string | null;
  isSimulated?: boolean | null;
}) {
  const sim = isSimulated === true || source === "simulated";
  if (sim) {
    return (
      <Badge tone="muted" title="Jadwal rilis mendatang (data aktual belum terbit).">
        Terjadwal
      </Badge>
    );
  }
  if (source === "estimated") {
    return (
      <Badge tone="yellow" title="Diturunkan dari data H1 (estimasi).">
        Estimasi
      </Badge>
    );
  }
  if (source && source.startsWith("fred")) {
    return (
      <Badge tone="muted" title="Sumber resmi FRED.">
        FRED
      </Badge>
    );
  }
  if (source === "deriv-cfd") {
    return (
      <Badge tone="blue" title="Sumber harga Deriv CFD.">
        Deriv
      </Badge>
    );
  }
  if (source === "csv-historical" || source === "real") {
    return (
      <Badge tone="muted" title="Dataset historis terverifikasi.">
        Historis
      </Badge>
    );
  }
  return null;
}
