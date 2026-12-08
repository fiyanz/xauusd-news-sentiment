"use client";

import React, { useEffect, useRef, useState } from "react";
import { Check, Palette, X } from "lucide-react";
import { UI_THEMES, type UiTheme } from "../lib/theme";

interface ThemePickerProps {
  value: UiTheme;
  onChange: (next: UiTheme) => void;
}

export function ThemePicker({ value, onChange }: ThemePickerProps) {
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

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Pilih tema tampilan Aurum (Dark, Light, Warm Paper, Slate Navy)"
        className={`inline-flex items-center justify-center w-7 h-7 rounded-lg border transition-colors ${
          open
            ? "bg-ui-elevated text-ui-ink border-ui-border"
            : "bg-ui-canvas/60 text-ui-ink-secondary border-ui-border-subtle hover:text-ui-ink hover:bg-ui-hover"
        }`}
      >
        <Palette className="w-3.5 h-3.5" strokeWidth={1.75} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Pemilih Tema Aurum"
          className="absolute right-0 top-full mt-2 w-60 rounded-xl bg-ui-surface border border-ui-border shadow-2xl shadow-black/40 z-50 overflow-hidden"
        >
          <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-ui-border">
            <span className="text-xs font-semibold text-ui-ink">Tema Tampilan</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Tutup pemilih tema"
              className="p-0.5 rounded text-ui-ink-secondary hover:text-ui-ink transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="p-2 space-y-1">
            {UI_THEMES.map((item) => {
              const isOn = value === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    onChange(item.id);
                    setOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors ${
                    isOn ? "bg-ui-elevated" : "hover:bg-ui-hover/70"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className="w-4 h-4 rounded-md border border-ui-border shrink-0"
                      style={{ backgroundColor: item.swatch }}
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-ui-ink leading-tight">
                        {item.label}
                      </div>
                      <div className="text-[11px] text-ui-ink-secondary leading-snug">
                        {item.desc}
                      </div>
                    </div>
                  </div>
                  {isOn && <Check className="w-3.5 h-3.5 text-ui-bull shrink-0" strokeWidth={2.5} />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default ThemePicker;
