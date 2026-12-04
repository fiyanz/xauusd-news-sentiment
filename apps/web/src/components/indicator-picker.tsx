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
        title="Pilih indikator teknikal"
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
          open || activeCount > 0
            ? "bg-ex-panel text-ex-text border border-ex-border"
            : "text-ex-muted hover:text-ex-text hover:bg-ex-panel/60 border border-transparent"
        }`}
      >
        <SlidersHorizontal className="w-3.5 h-3.5 text-ex-muted" strokeWidth={1.75} />
        <span>Indikator</span>
        {activeCount > 0 && (
          <span className="px-1.5 py-0.2 rounded bg-ex-blue/20 text-ex-blue text-[11px] font-semibold tabular-nums leading-tight">
            {activeCount}
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Pemilih Indikator Teknikal"
          className="absolute left-0 top-full mt-2 w-72 rounded-lg bg-ex-surface border border-ex-border shadow-2xl shadow-black/60 z-50 overflow-hidden"
        >
          <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-ex-border">
            <span className="text-xs font-semibold text-ex-text">
              Indikator Teknikal
            </span>
            <div className="flex items-center gap-2.5">
              {activeCount > 0 && (
                <button
                  type="button"
                  onClick={clearAll}
                  className="text-[11px] text-ex-muted hover:text-ex-text transition-colors"
                >
                  Nonaktifkan
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Tutup pop-up indikator"
                className="p-0.5 rounded text-ex-muted hover:text-ex-text transition-colors"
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
                  className={`w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-md text-left transition-colors ${
                    isOn
                      ? "bg-ex-panel"
                      : "hover:bg-ex-panel/50"
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0 mt-1"
                      style={{ backgroundColor: meta.color }}
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-ex-text leading-tight">
                        {meta.label}
                      </div>
                      <div className="text-[11px] text-ex-muted leading-snug mt-0.5">
                        {meta.desc}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`w-4 h-4 rounded shrink-0 flex items-center justify-center border transition-colors ${
                      isOn
                        ? "bg-ex-blue border-ex-blue text-white"
                        : "border-ex-border text-transparent"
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
