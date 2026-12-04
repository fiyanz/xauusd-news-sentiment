import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        ex: {
          bg: "#0B0E13",
          surface: "#12161F",
          panel: "#191F2C",
          border: "#1E2533",
          blue: "#3B82F6",
          red: "#E5484D",
          yellow: "#E5A93B",
          text: "#EDF0F5",
          muted: "#8A94A6",
        },
        tv: {
          dark: "#0B0E13",
          surface: "#12161F",
          panel: "#191F2C",
          border: "#1E2533",
          gold: "#E5A93B",
          bullish: "#3B82F6",
          bearish: "#E5484D",
          text: "#EDF0F5",
          muted: "#8A94A6",
        },
      },
      fontFamily: {
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          '"Segoe UI"',
          "Roboto",
          "sans-serif",
        ],
        mono: [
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
