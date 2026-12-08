"use client";

import React, { useEffect, useRef, useState } from "react";
import { SlidersHorizontal, X, Check } from "lucide-react";
import {
  INDICATORS,
  type IndicatorKey,
  type IndicatorToggles,
} from "../lib/indicators";

interface IndicatorPickerProps {
  value: IndicatorToggles;
  onChange: (next: IndicatorToggles) => void;
}

export function IndicatorPicker({ value, onChange }: IndicatorPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const keys = (Object.keys(INDICATORS) as IndicatorKey[]).filter((k) => k !== "rsi");
  const activeCount = keys.filter((k) => value[k]).length;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const toggle = (key: IndicatorKey) => {
    onChange({ ...value, [key]: !value[key] });
  };

  const clearAll = () => {
    onChange({ ...value, ma: false, bb: false });
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Pilih indikator teknikal (MA20, Bollinger Bands)"
        className={`inline-flex items-center gap-1.5 h-7 px-2 text-xs font-medium rounded-lg border transition-colors ${
          open || activeCount > 0
            ? "bg-ui-elevated text-ui-ink border-ui-border"
            : "bg-ui-canvas/60 text-ui-ink-secondary border-ui-border-subtle hover:text-ui-ink hover:bg-ui-hover"
        }`}
      >
        <SlidersHorizontal className="w-3.5 h-3.5" strokeWidth={1.75} />
        <span className="hidden xl:inline">Indikator</span>
        {activeCount > 0 && (
          <span className="px-1.5 rounded bg-ui-bull-bg border border-ui-bull-border text-ui-bull text-[10px] font-semibold font-mono tabular-nums leading-tight">
            {activeCount}
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Pemilih Indikator Teknikal"
          className="absolute right-0 top-full mt-2 w-72 rounded-xl bg-ui-surface border border-ui-border shadow-2xl shadow-black/50 z-50 overflow-hidden"
        >
          <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-ui-border">
            <span className="text-xs font-semibold text-ui-ink">
              Indikator Teknikal
            </span>
            <div className="flex items-center gap-2.5">
              {activeCount > 0 && (
                <button
                  type="button"
                  onClick={clearAll}
                  className="text-[11px] text-ui-ink-secondary hover:text-ui-ink transition-colors"
                >
                  Nonaktifkan
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Tutup pop-up indikator"
                className="p-0.5 rounded text-ui-ink-secondary hover:text-ui-ink transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="p-2 space-y-1">
            {keys.map((key) => {
              const meta = INDICATORS[key];
              const isOn = value[key];
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => toggle(key)}
                  className={`w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-lg text-left transition-colors ${
                    isOn ? "bg-ui-elevated" : "hover:bg-ui-hover/60"
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0 mt-1"
                      style={{ backgroundColor: meta.color }}
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-ui-ink leading-tight">
                        {meta.label}
                      </div>
                      <div className="text-[11px] text-ui-ink-secondary leading-snug mt-0.5">
                        {meta.desc}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`w-4 h-4 rounded shrink-0 flex items-center justify-center border transition-colors ${
                      isOn
                        ? "bg-ui-accent-bg border-ui-accent-bg text-ui-accent-ink"
                        : "border-ui-border text-transparent"
                    }`}
                  >
                    <Check className="w-3 h-3" strokeWidth={2.5} />
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default IndicatorPicker;
