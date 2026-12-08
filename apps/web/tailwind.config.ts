import type { Config } from "tailwindcss";

const withAlpha = (varName: string) => `rgb(var(${varName}) / <alpha-value>)`;

const config: Config = {
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        ui: {
          canvas: withAlpha("--rgb-canvas"),
          surface: withAlpha("--rgb-surface"),
          elevated: withAlpha("--rgb-elevated"),
          hover: withAlpha("--rgb-hover"),
          border: withAlpha("--rgb-border"),
          "border-subtle": withAlpha("--rgb-border-subtle"),
          ink: withAlpha("--rgb-ink-primary"),
          "ink-secondary": withAlpha("--rgb-ink-secondary"),
          "ink-muted": withAlpha("--rgb-ink-muted"),
          "accent-bg": withAlpha("--rgb-accent-bg"),
          "accent-ink": withAlpha("--rgb-accent-ink"),
          bull: withAlpha("--rgb-bull"),
          "bull-bg": withAlpha("--rgb-bull-bg"),
          "bull-border": withAlpha("--rgb-bull-border"),
          "bull-span": withAlpha("--rgb-bull-span"),
          bear: withAlpha("--rgb-bear"),
          "bear-bg": withAlpha("--rgb-bear-bg"),
          "bear-border": withAlpha("--rgb-bear-border"),
          "bear-span": withAlpha("--rgb-bear-span"),
          warn: withAlpha("--rgb-warn"),
          "warn-bg": withAlpha("--rgb-warn-bg"),
          "warn-border": withAlpha("--rgb-warn-border"),
          "range-band": withAlpha("--rgb-range-band"),
          "range-band-border": withAlpha("--rgb-range-band-border"),
          fedwatch: withAlpha("--rgb-fed-watch-bar"),
          "model-muted": withAlpha("--rgb-model-bar-muted"),
        },
        ex: {
          bg: withAlpha("--rgb-canvas"),
          surface: withAlpha("--rgb-surface"),
          panel: withAlpha("--rgb-elevated"),
          border: withAlpha("--rgb-border"),
          blue: withAlpha("--rgb-bull"),
          red: withAlpha("--rgb-bear"),
          yellow: withAlpha("--rgb-warn"),
          text: withAlpha("--rgb-ink-primary"),
          muted: withAlpha("--rgb-ink-secondary"),
        },
        tv: {
          dark: withAlpha("--rgb-canvas"),
          surface: withAlpha("--rgb-surface"),
          panel: withAlpha("--rgb-elevated"),
          border: withAlpha("--rgb-border"),
          gold: withAlpha("--rgb-warn"),
          bullish: withAlpha("--rgb-bull"),
          bearish: withAlpha("--rgb-bear"),
          text: withAlpha("--rgb-ink-primary"),
          muted: withAlpha("--rgb-ink-secondary"),
        },
      },
      fontFamily: {
        sans: [
          "Inter",
          "-apple-system",
          "BlinkMacSystemFont",
          '"Segoe UI"',
          "Roboto",
          "sans-serif",
        ],
        mono: [
          '"JetBrains Mono"',
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "Monaco",
          "Consolas",
          "monospace",
        ],
      },
    },
  },
  plugins: [],
};

export default config;
