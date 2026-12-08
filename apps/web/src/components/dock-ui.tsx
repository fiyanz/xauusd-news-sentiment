"use client";

import React, { useEffect, useRef, useState } from "react";
import { HelpCircle } from "lucide-react";

/**
 * dock-ui.tsx — Primitif UI Aurum Terminal yang selaras dengan OpenPencil `UI` design tokens.
 * Mendukung 4 tema (Dark, Light, Warm Paper, Slate Navy), kartu bento minimalis,
 * pill status berborder lembut, dan tipografi monospace tabular untuk data numerik.
 */

export type Tone = "blue" | "red" | "yellow" | "muted" | "text";

export const toneText: Record<Tone, string> = {
  blue: "text-ui-bull",
  red: "text-ui-bear",
  yellow: "text-ui-warn",
  muted: "text-ui-ink-secondary",
  text: "text-ui-ink",
};

export const toneBadge: Record<Tone, string> = {
  blue: "bg-ui-bull-bg border border-ui-bull-border text-ui-bull",
  red: "bg-ui-bear-bg border border-ui-bear-border text-ui-bear",
  yellow: "bg-ui-warn-bg border border-ui-warn-border text-ui-warn",
  muted: "bg-ui-elevated border border-ui-border text-ui-ink-secondary",
  text: "bg-ui-elevated border border-ui-border text-ui-ink",
};

/** Label seksi natural. */
export function MicroLabel({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted ${className}`}
    >
      {children}
    </span>
  );
}

/** Pill status berborder lembut sesuai spesifikasi Aurum. */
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

/** Kartu KPI minimalis (4-card strip). */
export function KpiCard({
  label,
  value,
  sub,
  aside,
  tone = "text",
  className = "",
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  sub?: React.ReactNode;
  aside?: React.ReactNode;
  tone?: Tone;
  className?: string;
}) {
  return (
    <div
      className={`rounded-xl border border-ui-border bg-ui-surface px-4 py-3.5 flex flex-col justify-between gap-1.5 min-w-0 ${className}`}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted truncate">
          {label}
        </span>
        {aside ? <div className="shrink-0">{aside}</div> : null}
      </div>
      <div
        className={`text-[21px] sm:text-[22px] font-semibold tracking-tight font-mono tabular-nums leading-tight truncate ${toneText[tone]}`}
      >
        {value}
      </div>
      {sub ? (
        <div className="text-[11px] text-ui-ink-secondary leading-snug truncate tabular-nums">
          {sub}
        </div>
      ) : null}
    </div>
  );
}

/** Kontainer Bento Card standar Aurum. */
export function BentoCard({
  title,
  subtitle,
  aside,
  children,
  className = "",
}: {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`rounded-xl border border-ui-border bg-ui-surface p-4 flex flex-col min-w-0 ${className}`}
    >
      {(title || aside) && (
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="min-w-0">
            {title ? (
              <div className="text-[13px] font-semibold text-ui-ink leading-snug">
                {title}
              </div>
            ) : null}
            {subtitle ? (
              <div className="text-[11px] text-ui-ink-secondary leading-snug mt-0.5">
                {subtitle}
              </div>
            ) : null}
          </div>
          {aside ? <div className="shrink-0 flex items-center gap-2">{aside}</div> : null}
        </div>
      )}
      {children}
    </div>
  );
}

/** Toolbar tab seragam. */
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
    <div className="min-h-10 shrink-0 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 sm:px-5 py-2 border-b border-ui-border-subtle bg-ui-surface/80">
      <div className="flex flex-wrap items-center gap-3 min-w-0">
        <span className="text-xs font-semibold text-ui-ink whitespace-nowrap">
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

/** Body tab dengan ruang napas nyaman. */
export function DockBody({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return <div className={`p-3 sm:p-4 ${className}`}>{children}</div>;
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
        className="inline-flex items-center justify-center text-ui-ink-muted hover:text-ui-ink focus:outline-none focus:text-ui-ink transition-colors rounded-full"
      >
        <HelpCircle className="w-3.5 h-3.5" />
      </button>
      {open && (
        <span
          role="dialog"
          onClick={(e) => e.stopPropagation()}
          className={`absolute top-full mt-1.5 z-50 w-64 sm:w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-ui-border bg-ui-elevated p-2.5 text-[11px] font-normal leading-relaxed text-ui-ink shadow-2xl shadow-black/50 whitespace-normal ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          {title ? <span className="block font-semibold text-ui-ink mb-0.5">{title}</span> : null}
          <span className="block text-ui-ink-secondary">{text}</span>
        </span>
      )}
    </span>
  );
}

/** Seksi dengan pemisah garis tipis, subtitle opsional. */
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
      className={`${first ? "" : "border-t border-ui-border-subtle mt-4 pt-4"} ${className}`}
    >
      {label ? (
        <div className="mb-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-ui-ink inline-flex items-center gap-1.5">
              <span>{label}</span>
              {hint ? <InfoHint title={label} text={hint} /> : null}
            </h3>
            {aside ? <div className="flex items-center gap-2">{aside}</div> : null}
          </div>
          {subtitle ? (
            <p className="text-[11px] text-ui-ink-secondary leading-snug mt-0.5">{subtitle}</p>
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
    <div className="flex items-baseline justify-between gap-4 py-1.5 text-xs border-b border-ui-border-subtle last:border-b-0">
      <span className="text-ui-ink-secondary shrink-0">{label}</span>
      <span
        className={`font-mono tabular-nums text-right min-w-0 break-words ${toneText[tone]} ${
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
      <div className="text-[11px] font-medium text-ui-ink-muted">{label}</div>
      <div
        className={`${sizeClass} font-semibold tracking-tight font-mono tabular-nums leading-tight mt-1 ${toneText[tone]}`}
      >
        {value}
      </div>
      {sub ? (
        <div className="text-xs text-ui-ink-secondary mt-1.5 leading-snug tabular-nums">
          {sub}
        </div>
      ) : null}
    </div>
  );
}

/** Pesan kosong atau fallback jujur. */
export function EmptyNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs text-ui-ink-secondary leading-relaxed">{children}</p>
  );
}

/** Catatan kaki ringkas untuk disclaimer atau metodologi. */
export function Footnote({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-[11px] text-ui-ink-muted leading-relaxed mt-2.5">
      {children}
    </p>
  );
}

/** Tombol aksi bersih sesuai tema Aurum. */
export function ActionButton({
  onClick,
  disabled = false,
  title,
  variant = "ghost",
  className = "",
  children,
}: {
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  variant?: "ghost" | "primary";
  className?: string;
  children: React.ReactNode;
}) {
  const base =
    "inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap";
  const styles =
    variant === "primary"
      ? "bg-ui-accent-bg text-ui-accent-ink hover:opacity-90 font-semibold"
      : "bg-ui-elevated text-ui-ink border border-ui-border hover:bg-ui-hover";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`${base} ${styles} ${className}`}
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
