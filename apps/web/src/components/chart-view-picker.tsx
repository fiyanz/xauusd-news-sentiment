"use client";

import React, { useEffect, useRef, useState } from "react";
import { Check, Eye, X } from "lucide-react";
import {
  DEFAULT_CHART_VIEW,
  type ChartViewSettings,
} from "../lib/indicators";

interface ChartViewPickerProps {
  value: ChartViewSettings;
  onChange: (next: ChartViewSettings) => void;
}

const VIEW_OPTIONS: Array<{
  key: keyof ChartViewSettings;
  label: string;
  desc: string;
}> = [
  {
    key: "showMacroMarkers",
    label: "Penanda Rilis Makro",
    desc: "Tampilkan pin CPI, NFP, FOMC, dan PCE di bawah candle",
  },
  {
    key: "showTargetLine",
    label: "Garis Target Proyeksi 4H",
    desc: "Garis putus-putus estimasi harga 4 jam dari model",
  },
  {
    key: "showRsi",
    label: "Sub-Chart RSI 14",
    desc: "Panel momentum 0–100 di bawah grafik candle",
  },
  {
    key: "showVolume",
    label: "Histogram Volume",
    desc: "Batang volume transaksi di bagian bawah candle (jika tersedia)",
  },
];

export function ChartViewPicker({ value, onChange }: ChartViewPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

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

  const toggle = (key: keyof ChartViewSettings) => {
    onChange({ ...value, [key]: !value[key] });
  };

  const resetDefault = () => {
    onChange({ ...DEFAULT_CHART_VIEW });
  };

  const extraSubcharts = Number(value.showRsi) + Number(value.showVolume);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Pengaturan tampilan elemen opsional chart"
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
          open || extraSubcharts > 0
            ? "bg-ex-panel text-ex-text border border-ex-border"
            : "text-ex-muted hover:text-ex-text hover:bg-ex-panel/60 border border-transparent"
        }`}
      >
        <Eye className="w-3.5 h-3.5 text-ex-muted" strokeWidth={1.75} />
        <span>Tampilan</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Pengaturan Tampilan Chart"
          className="absolute left-0 top-full mt-2 w-72 rounded-lg bg-ex-surface border border-ex-border shadow-2xl shadow-black/60 z-50 overflow-hidden"
        >
          <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-ex-border">
            <span className="text-xs font-semibold text-ex-text">
              Tampilan Chart
            </span>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={resetDefault}
                className="text-[11px] text-ex-muted hover:text-ex-text transition-colors"
              >
                Standar
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Tutup pengaturan tampilan"
                className="p-0.5 rounded text-ex-muted hover:text-ex-text transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="p-2 space-y-1">
            {VIEW_OPTIONS.map((opt) => {
              const isOn = value[opt.key];
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => toggle(opt.key)}
                  className={`w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-md text-left transition-colors ${
                    isOn ? "bg-ex-panel" : "hover:bg-ex-panel/50"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-ex-text leading-tight">
                      {opt.label}
                    </div>
                    <div className="text-[11px] text-ex-muted leading-snug mt-0.5">
                      {opt.desc}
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

export default ChartViewPicker;
